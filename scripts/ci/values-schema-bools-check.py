#!/usr/bin/env python3
"""Check that values.schema.json types every boolean leaf of values.yaml.

Why
---
Helm's `not`, `and`, `or` and `ternary` are strict about booleans: a knob
set to 0 or to the string "true" aborts the render with

    wrong type for value; expected bool; got int64

which names a template, not the value the operator actually got wrong. The
schema types every boolean leaf so the failure happens up front, with the
offending path:

    at '/observability/traces/enabled': got number, want boolean

That only works if the schema stays in step with values.yaml. A new boolean
knob that nobody typed in the schema silently loses that protection, and
nothing else notices: the chart still lints, still installs, still passes
kubeconform. This script is the guard — it fails the build when the two
lists drift apart in either direction.

The string half
---------------
The `boolEnvValue` helper maps a values entry onto the STRING a service
reads ("true" / "false"), so a knob it serves accepts both spellings: the
YAML boolean and the quoted string compose spells it with. The schema
types the boolean half; a schema typed `"boolean"` ALONE refuses the string
half at render time, and the operator's `"true"` is rejected with

    at '/data/keycloak/verifyEmail': got string, want boolean

which is the symptom the widened `["boolean", "string"]` types exist to
prevent (#2433). The invariant is a CLASS contract — every knob the helper
serves — so it is enforced here: the served knobs are discovered from the
templates, not from a hand-written list that would drift. A root the
resolver cannot name is a loud failure: a knob the gate cannot check is a
knob the gate does not protect.

Usage:
  values-schema-bools-check.py VALUES.yaml VALUES.schema.json

The chart's templates are read from the values file's sibling directory
(`<chart>/templates`), which is where the helper's call sites live. A
LOCAL dependency (`file://` in the chart's own `Chart.yaml` — the
library chart) has its templates scanned too, one level deep, and a
REGISTRY dependency from its BUILT side in `<chart>/charts/` (the
tarball `helm dependency build` leaves, or an unpacked tree when one
sits there): Helm compiles a chart and its dependencies into ONE
template namespace, so the helper is callable from a dependency's side
whatever the dependency's `repository` spells, and a library helper
reads the PARENT's values — the ones this schema types. A registry
dependency that was never built is named in the output instead.
"""

import gzip
import json
import re
import sys
import tarfile
from pathlib import Path

import yaml

TEMPLATE_SUFFIXES = (".yaml", ".yml", ".tpl")

# The helper's call sites: `include "genieai-umbrella.boolEnvValue" (dict
# "value" $root.leaf "default" true)`.
#
# The MENTION is matched loosely — the helper name followed by EITHER Go
# string delimiter — so a spelling the scan cannot read is still SEEN. A
# call site the scan silently does not recognise is a knob the gate does
# not check, and a knob the gate does not check is a knob the gate does
# not protect. The mention is then read for the knob: the "value"
# argument of the dict call that follows it, whatever the dict's other
# arguments are and in whatever order they come.
#
# The lowercase `boolEnvValue` is deliberate: `strictBoolEnvValue` — the
# helper that REJECTS a non-boolean — must not match.
BOOL_ENV_MENTION = re.compile(r'boolEnvValue["`]')
# The dict call's arguments: the scan is parenthesis-aware, so an
# argument that is ITSELF a call — `(index $x "y")` — is read whole. A
# scan that stopped at the first closing parenthesis read a truncated
# expression and refused a spelling Helm renders fine.
# The dict call the helper's arguments live in. Its ARGS are read by a
# scanner, not by a pattern: an argument may itself be a call —
# `(index $x "y")` — and a quoted string may hold a closing parenthesis
# — `"a) b"`. A pattern that stopped at the first closing parenthesis
# read a truncated expression and refused a spelling Helm renders fine.
DICT_CALL = re.compile(r"\s*\(\s*dict\b")

# The three binding forms the chart's templates use to name a values path:
# an absolute `.Values` chain, a chain of another variable, and an `index`
# call over a variable (`index $opea "retriever"` is `$opea.retriever`).
BIND_VALUES = re.compile(r"^\.Values((?:\.[A-Za-z][A-Za-z0-9_-]*)*)")
BIND_VAR = re.compile(r"^\$(\w+)((?:\.[A-Za-z][A-Za-z0-9_-]*)*)")
BIND_INDEX = re.compile(
    r'^index\s+\(?\s*\$(\w+)(?:\s*\|\s*default\s+dict\s*)?\)?\s*"([^"]+)"'
)

BINDING = re.compile(r"\$(\w+)\s*:=\s*")

# The blocks a template variable is scoped to. A variable declared inside
# an `{{if}}` (or `{{range}}`, `{{with}}`, `{{define}}`) is out of scope
# once that block ends — Go resolves the OUTER binding there, and a gate
# that resolved the inner one would check a values path the template
# does not read.
BLOCK_OPEN = re.compile(r"\{\{-?\s*(?:if|range|with|define|block)\b")
BLOCK_END = re.compile(r"\{\{-?\s*end\b")

# Go template comments are documentation, not reads — the same rule
# scripts/ci/values-surface-check.py applies.
GO_COMMENT = re.compile(r"\{\{-?\s*/\*.*?\*/\s*-?\}\}", re.S)

# A dependency version the gate can pin a tarball against: an exact
# semver, optionally `v`-prefixed (the envoy proxy tags its releases
# `v1.9.2` and the manifest pins the same spelling). A RANGE (^1.2,
# ~2.0, 1.x, *) names no single package, so there is nothing to match
# exactly and the gate says so rather than guessing.
EXACT_VERSION = re.compile(r"^v?\d+(\.\d+){0,3}([-+].*)?$")

# The manifest member a packaged chart carries: one top-level directory
# holding `Chart.yaml` — the member path the tarball reader matches.
PACKAGED_MANIFEST = re.compile(r"^[^/]+/Chart\.yaml$")


def strip_go_comments(text):
    return GO_COMMENT.sub("", text)


def _block_ends(text):
    """(start, end) of every block in a template: the actions that open
    one and the `{{end}}` that closes it."""
    stack = []
    blocks = []
    for match in re.finditer(r"\{\{-?.*?-?\}\}", text, re.S):
        action = match.group(0)
        if BLOCK_OPEN.match(action):
            stack.append(match.start())
        elif BLOCK_END.match(action) and stack:
            blocks.append((stack.pop(), match.start()))
    for start in stack:  # an unclosed block runs to the end of the file
        blocks.append((start, len(text)))
    return blocks


def _scope_end(blocks, position):
    """Where the block a binding sits in ends (None = the file's end).

    The scope of a declaration is the block it was DECLARED in — the
    innermost enclosing one, whose `{{end}}` comes first. A rebinding
    inside a nested block goes out of scope at THAT block's end, not
    at the outer one's: Go resolves the outer binding after the inner
    block closes, and a gate that resolved the shadowed one would check
    a values path the template does not read.
    """
    ends = [end for start, end in blocks if start < position < end]
    return min(ends) if ends else None


def _bindings(text, blocks):
    """Every `{{- $x := <expr>` in a file.

    Each entry carries the position, the end of the scope it lives in,
    and the expression. The scope matters: Go templates rebind, and the
    binding in scope at a read is the last one before it that is still
    in scope.
    """
    found = {}
    for match in BINDING.finditer(text):
        stop = text.find("}}", match.end())
        newline = text.find("\n", match.end())
        if stop == -1 or (newline != -1 and newline < stop):
            stop = newline
        expression = text[match.end() : stop if stop != -1 else len(text)].strip()
        found.setdefault(match.group(1), []).append(
            (match.start(), _scope_end(blocks, match.start()), expression)
        )
    return found


def _skip_quoted(text, start):
    """The index just after the quoted string that starts at `start`.

    Both Go string forms: an interpreted `"..."` (with escapes) and a
    raw backtick string (no escapes).
    """
    delimiter = text[start]
    index = start + 1
    while index < len(text):
        if delimiter == '"' and text[index] == "\\":
            index += 2
            continue
        if text[index] == delimiter:
            return index + 1
        index += 1
    return len(text)


def _match_paren(text, opening):
    """The index of the parenthesis that closes the one at `opening`.

    Parenthesis- and quote-aware: a quoted string may hold a closing
    parenthesis and a nested call adds its own, so the match is the
    first `)` at depth zero outside a string. None when it never closes.
    """
    depth = 0
    index = opening
    while index < len(text):
        char = text[index]
        if char in '"`':
            index = _skip_quoted(text, index)
            continue
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                return index
        index += 1
    return None


def _dict_call_args(text, start):
    """The argument text of the `(dict ...)` call that follows `start`.

    None when there is no such call. The arguments are what the call's
    own parentheses hold after the `dict` keyword.
    """
    match = DICT_CALL.match(text, start)
    if match is None:
        return None
    opening = text.rindex("(", start, match.end())
    closing = _match_paren(text, opening)
    return None if closing is None else text[match.end() : closing]


def _split_arguments(args):
    """The elements of a call's argument text.

    An element is a quoted string (without its quotes), a parenthesised
    expression (with its parentheses) or a bare word.
    """
    elements = []
    index = 0
    length = len(args)
    while index < length:
        char = args[index]
        if char.isspace() or char == ",":
            index += 1
            continue
        if char in '\"`':
            end = _skip_quoted(args, index)
            elements.append(args[index + 1 : end - 1])
            index = end
            continue
        if char == "(":
            end = _match_paren(args, index)
            if end is None:
                end = length - 1
            elements.append(args[index : end + 1])
            index = end + 1
            continue
        end = index
        while end < length and not args[end].isspace() and args[end] not in ",()":
            end += 1
        elements.append(args[index:end])
        index = end
    return elements


def _dict_value(args):
    """The text of a dict call's "value" argument, or None.

    The arguments are `"key" value` pairs, and a value may be a quoted
    string, a parenthesised expression or a bare word.
    """
    elements = _split_arguments(args)
    for index in range(0, len(elements) - 1, 2):
        if elements[index] == "value":
            return elements[index + 1]
    return None


def _values_path(expression, resolve):
    """The values path a binding's right-hand side names, or None.

    `resolve` maps a variable name to its own values path; it returns
    None when that path cannot be resolved, and this call then cannot be
    resolved either. An EMPTY path is the whole values tree — a root
    bound to `.Values` itself — and the leaf chain carries the rest.
    """
    text = expression.strip()
    if text.startswith("(") and text.endswith(")"):
        # A parenthesised expression: how a value argument spells a call
        # (`(index $x "y")`) or a pipeline (`($x | default true)`). The
        # parentheses are the expression's, not a different expression.
        text = text[1:-1].strip()
    index = BIND_INDEX.match(text)
    if index:
        base = resolve(index.group(1))
        return None if base is None else f"{base}.{index.group(2)}"
    absolute = BIND_VALUES.match(text)
    if absolute:
        return absolute.group(1).lstrip(".")
    chain = BIND_VAR.match(text)
    if chain:
        base = resolve(chain.group(1))
        return None if base is None else f"{base}{chain.group(2)}"
    return None


def _resolve(name, before, bindings, memo):
    """The values path a variable names at a point in the file.

    Go templates rebind: the binding in scope at a read is the last one
    before it that is still in scope — a rebinding inside a closed block
    does not count, and the outer binding is the one Go would use.
    """
    key = (name, before)
    if key in memo:
        return memo[key]
    memo[key] = None
    entries = [
        entry
        for entry in bindings.get(name, [])
        if entry[0] < before and (entry[1] is None or before < entry[1])
    ]
    if not entries:
        return None
    position, _, expression = entries[-1]
    path = _values_path(
        expression, lambda other: _resolve(other, position, bindings, memo)
    )
    memo[key] = path
    return path


def _is_definition(text, position):
    """True when the mention is the helper's own `define` name.

    The whole ACTION is read, not the line: a `define` whose name sits
    on the next line is still a definition, and reading it as a call
    site would fail the gate on a legal spelling.
    """
    start = text.rfind("{{", 0, position)
    action = text[start:position] if start != -1 else text[:position]
    return "define" in action


def is_template_file(name):
    """Whether a relative name names a template file the scan reads."""
    return Path(name).suffix in TEMPLATE_SUFFIXES


def template_texts_from_chart_dir(chart_root):
    """(relative name, text) for every template file under a chart's
    `templates/` directory — the CHART ROOT is the argument, so every
    source type carries the layout convention the same way. Empty for a
    chart without templates (the cargo shape)."""
    templates = chart_root / "templates"
    if not templates.is_dir():
        return
    for path in sorted(templates.rglob("*")):
        if not path.is_file() or not is_template_file(path.name):
            continue
        yield path.relative_to(templates).as_posix(), path.read_text(
            encoding="utf-8", errors="replace"
        )


def _verify_archive_stream(tar_path):
    """Read a tarball's decompressed stream to its end, so the archive's
    own trailer is validated.

    The gzip CRC and length trailer are checked only when a read
    REACHES the stream's end, and the member reads stop at the last
    template: a corruption past them (or inside member data the scan
    reads without reaching the end) would flow into the template scan
    unchecked. One bounded pass drains the stream and lets the
    decompressor raise on a bad trailer — the same corrupt-package
    taxonomy a partial download already takes.
    """
    try:
        with gzip.open(tar_path, "rb") as handle:
            while handle.read(1 << 20):
                pass
    except (tarfile.TarError, EOFError, OSError) as error:
        raise ValueError(f"the gate cannot read {tar_path}: {error}") from error


def _packaged_chart_identity(tar_path):
    """(name, version) the tarball's own Chart.yaml declares, or None
    when the tarball cannot be read as a chart package.

    The identity is read from the package's manifest — the same source
    Helm compiles — not from the filename: a renamed or hand-dropped
    file still declares what it packages."""
    try:
        with tarfile.open(tar_path, "r:*") as tar:
            for member in sorted(tar.getmembers(), key=lambda m: m.name):
                name = member.name.removeprefix("./")
                if not member.isfile() or not PACKAGED_MANIFEST.match(name):
                    continue
                handle = tar.extractfile(member)
                if handle is None:
                    continue
                manifest = yaml.safe_load(handle.read().decode("utf-8", errors="replace"))
                if isinstance(manifest, dict) and manifest.get("name"):
                    return manifest.get("name"), str(manifest.get("version") or "")
                # A manifest without a usable name identifies nothing;
                # the caller falls back to the filename, and the scan
                # itself still matches the manifest MEMBER path.
                return None
    except (tarfile.TarError, EOFError, OSError):
        return None
    return None


def template_texts_from_tarball(tar_path, chart_name):
    """(relative name, text) for the templates a dependency tarball
    carries, or None when the tarball is not a package of `chart_name`.

    `helm dependency build` leaves the dependency as a tarball and
    unpacks NOTHING — the tarball is exactly what Helm compiles into
    the namespace. Its members sit under the name the chart was
    PACKAGED with, which is how the tarball is matched to the
    dependency: by content, not by filename. A `./` top-level entry
    (the tar -czf layout) is stripped the way Go's archive reader
    strips it when Helm compiles the same tarball. Read-only: the
    tarball is never extracted to disk, and the whole decompressed
    stream is validated first (_verify_archive_stream) so a corrupt
    archive is a loud failure instead of junk in the scan. A tarball
    that cannot be read at all (a partial download) raises the gate's
    own ValueError — this reader owns the archive's exception taxonomy,
    not its caller.
    """
    _verify_archive_stream(tar_path)
    chart_manifest = f"{chart_name}/Chart.yaml"
    prefix = f"{chart_name}/templates/"
    try:
        with tarfile.open(tar_path, "r:*") as tar:
            found = []
            matched = False
            for member in sorted(tar.getmembers(), key=lambda m: m.name):
                name = member.name.removeprefix("./")
                if name == chart_manifest:
                    matched = True
                if (
                    not member.isfile()
                    or not name.startswith(prefix)
                    or not is_template_file(name)
                ):
                    continue
                handle = tar.extractfile(member)
                if handle is None:
                    continue
                text = handle.read().decode("utf-8", errors="replace")
                found.append((name[len(prefix) :], text))
        return found if matched else None
    except (tarfile.TarError, EOFError, OSError) as error:
        raise ValueError(f"the gate cannot read {tar_path}: {error}") from error


def served_bool_knobs(template_texts, label=""):
    """(paths, unresolved) — the values paths the boolEnvValue helper serves.

    `template_texts` is an iterable of (relative name, text) — the
    templates of one side: the umbrella's directory, a local
    dependency's source, or a built dependency tarball's members.

    `unresolved` carries the call sites the scan could not read: a
    spelling it does not know, or a root it cannot resolve to a values
    path. The caller fails on them rather than skipping them: a knob the
    gate cannot name is a knob the gate cannot check. `label` names the
    chart the templates belong to in those messages — the umbrella's
    own call sites keep the bare relative path; a dependency's carry the
    dependency's name, so the report points at the right chart.
    """
    paths = set()
    unresolved = []
    for relative, raw in template_texts:
        site = f"{label}/{relative}" if label else str(relative)
        text = strip_go_comments(raw)
        blocks = _block_ends(text)
        bindings = _bindings(text, blocks)
        memo = {}
        for mention in BOOL_ENV_MENTION.finditer(text):
            if _is_definition(text, mention.start()):
                continue
            args = _dict_call_args(text, mention.end())
            expression = _dict_value(args) if args is not None else None
            if expression is None:
                unresolved.append(f"{site}: a boolEnvValue call the scan cannot read")
                continue
            path = _values_path(
                expression,
                lambda other: _resolve(other, mention.start(), bindings, memo),
            )
            if path is None:
                unresolved.append(
                    f"{site}: a boolEnvValue call whose value the scan cannot name"
                )
                continue
            paths.add(path.lstrip("."))
    return paths, unresolved


def _resolved_versions(chart_dir):
    """The version Chart.lock resolved for each (name, repository).

    The lock is the checkout's own record of what `helm dependency
    build` packages — the manifest may declare a range, but the lock
    names the one version the built tarball carries. Unreadable, it is
    a checkout defect and a loud one; absent, the manifest's own pin is
    all the gate has."""
    lock = chart_dir / "Chart.lock"
    if not lock.is_file():
        return {}
    try:
        parsed = yaml.safe_load(lock.read_text(encoding="utf-8")) or {}
    except yaml.YAMLError as error:
        raise ValueError(f"the gate cannot read {lock}: {error}") from error
    resolved = {}
    for dep in parsed.get("dependencies") or []:
        if isinstance(dep, dict):
            resolved[(dep.get("name") or "", dep.get("repository") or "")] = (
                dep.get("version") or ""
            )
    return resolved


def _tarball_scan_target(pinned, same_name, unreadable):
    """(scan target, skip reason, stale siblings) for one registry
    dependency's built side.

    `same_name` holds (path, packaged version) for every tarball whose
    OWN Chart.yaml names the dependency; `unreadable` holds the tarballs
    whose manifest cannot be read but whose filename carries `<name>-` —
    a corrupt package of this chart is still this chart's side, and it
    fails loudly at the scan rather than passing over. When an exact
    `pinned` version is known, only a tarball packaged at that version
    is scanned: a stale sibling deciding the verdict would judge
    templates the pinned install does not compile, and every same-name
    sibling OUTSIDE the pin comes back as `stale` for the caller to
    name. Without an exact pin (no lock, a range) the content match
    alone decides, first in filename order, as it always has."""
    if pinned:
        # The stale set is the WHOLE inventory outside the pin, wherever
        # it sorts: the pinned tarball may come first, and stopping at
        # the first version match would silently drop every sibling
        # after it.
        stale = [
            (tarball, packaged)
            for tarball, packaged in same_name
            if packaged != pinned
        ]
        for tarball, packaged in same_name:
            if packaged == pinned:
                return tarball, "", stale
        if unreadable:
            return unreadable[0], "", stale
        return None, f" — no tarball packages the pinned {pinned}", stale
    if same_name:
        return same_name[0][0], "", []
    if unreadable:
        return unreadable[0], "", []
    return None, "", []


def dependency_scan_targets(chart_dir):
    """(scan sources, skipped) for the chart's dependencies.

    Helm compiles a chart's templates and ALL its dependencies' — local
    and registry — into ONE template namespace, so the umbrella's helper
    is callable from a dependency's templates whatever the dependency's
    `repository` spells, and a library helper reads the PARENT's values
    — the ones this gate's schema types.

    A `file://` dependency is scanned from the SOURCE this repository
    owns, ONE level deep (a nested library's own dependencies are out of
    reach today). A DECLARED `file://` dependency whose directory is
    missing is a loud failure: a side the manifest names and the disk
    does not carry is a side the gate would silently not check.

    A registry dependency is scanned from its BUILT side in
    `<chart>/charts/` — the unpacked tree when one sits there, and
    otherwise the tarball `helm dependency build` leaves (which is what
    the chart:lint job builds before this gate runs, and what Helm
    itself compiles). Which tarball is the dependency's is read from
    each package's own Chart.yaml (name AND version): when the
    dependency resolves to an exact version (Chart.lock's record, else
    the manifest's own pin), only a tarball packaged at that version is
    scanned, and same-name tarballs outside the pin are named in the
    report instead of silently deciding the verdict by filename sort.
    A built package without templates (a cargo chart pulled from a
    registry) contributes nothing and is not a skipped side. On a
    checkout that has not built the dependency at all the side cannot
    be read, and it is reported as skipped so the caller NAMES it — the
    bound is a printed fact, not a silence.
    """
    manifest = chart_dir / "Chart.yaml"
    if not manifest.is_file():
        return [], []
    try:
        declared = yaml.safe_load(manifest.read_text(encoding="utf-8")) or {}
    except yaml.YAMLError as error:
        raise ValueError(f"the gate cannot read {manifest}: {error}") from error
    if not isinstance(declared, dict):
        raise ValueError(f"the gate cannot read {manifest}: not a mapping")
    found = []
    skipped = []
    resolved_versions = _resolved_versions(chart_dir)
    tarball_identities = None  # one identity pass per tarball, on first need
    for dep in declared.get("dependencies") or []:
        if not isinstance(dep, dict):
            raise ValueError(f"malformed dependency entry in {manifest}: {dep!r}")
        repository = dep.get("repository") or ""
        name = dep.get("name") or "?"
        if repository.startswith("file://"):
            dep_dir = (chart_dir / repository[len("file://") :]).resolve()
            if not dep_dir.is_dir():
                raise ValueError(
                    f"the manifest declares dependency {name} at {repository}, "
                    f"but {dep_dir} is missing — the gate would silently not "
                    f"check that side"
                )
            # A nameless local dependency is labelled by its directory,
            # so an unresolved-site message still points at a file a
            # human can find.
            found.append(
                (template_texts_from_chart_dir(dep_dir), dep.get("name") or dep_dir.name)
            )
            continue
        vendored = chart_dir / "charts" / name
        if vendored.is_dir():
            # An unpacked registry dependency: whatever it carries is
            # the side Helm compiles — with templates, scanned; without
            # (a cargo shape), found and empty. Never named as unread.
            found.append((template_texts_from_chart_dir(vendored), name))
            continue
        if tarball_identities is None:
            tarball_identities = {
                tarball: _packaged_chart_identity(tarball)
                for tarball in sorted((chart_dir / "charts").glob("*.tgz"))
            }
        resolved = resolved_versions.get((name, repository)) or dep.get("version") or ""
        pinned = resolved if EXACT_VERSION.match(resolved) else None
        same_name = []
        unreadable = []
        for tarball, identity in tarball_identities.items():
            if identity is None:
                # An unreadable manifest: still this chart's side when
                # the filename says so, and the scan fails loudly on it.
                if tarball.name.startswith(f"{name}-"):
                    unreadable.append(tarball)
                continue
            if identity[0] == name:
                same_name.append((tarball, identity[1]))
        target, reason, stale = _tarball_scan_target(pinned, same_name, unreadable)
        for tarball, packaged in stale:
            # Every same-name tarball outside the pin is a printed fact
            # even when the pinned one WAS found and scanned: the side
            # the pin selects is scanned; the others are named out.
            skipped.append(
                (
                    name,
                    repository,
                    f" — {tarball.relative_to(chart_dir)} packages {packaged},"
                    f" the manifest pins {pinned}",
                )
            )
        if target is None:
            skipped.append((name, repository, reason))
        else:
            texts = template_texts_from_tarball(target, name)
            if texts is None:
                # The scan found no readable `{name}/Chart.yaml` member
                # in it — a side the gate cannot read, named — never a
                # None handed to the template scan.
                skipped.append(
                    (
                        name,
                        repository,
                        f" — {target.relative_to(chart_dir)} carries no readable"
                        f" {name}/Chart.yaml",
                    )
                )
            else:
                found.append((texts, name))
    return found, skipped


def schema_node(schema, path):
    """(node, refused) for a dotted values path.

    `node` is the schema node the path names, or None when the schema
    says nothing about it. `refused` is True when the schema REFUSES
    the value outright: the path is absent and an ancestor forbids
    additional properties. The two are different things — Helm accepts
    any spelling where the schema says nothing, and refuses every
    spelling where the schema forbids extra properties — so a gate that
    called both "untyped" certified a knob Helm would not even render.
    """
    node = schema
    for part in path.split("."):
        if not isinstance(node, dict):
            return None, False
        properties = node.get("properties") or {}
        if part in properties:
            node = properties[part]
            continue
        extra = node.get("additionalProperties")
        if isinstance(extra, dict):
            node = extra
            continue
        if extra is False:
            return None, True
        return None, False
    return node, False


def resolve_ref(schema, node, depth=0):
    """The node a schema node really is, with its `$ref` resolved.

    Helm resolves a reference before it validates, so a knob typed
    through a `$ref` to a boolean-only definition refuses the quoted
    spelling exactly as a directly typed one does. A reference the
    schema does not resolve is returned unchanged: the gate then judges
    the node it can see.
    """
    while isinstance(node, dict) and isinstance(node.get("$ref"), str) and depth < 10:
        ref = node["$ref"]
        depth += 1
        if not ref.startswith("#/"):
            return node
        target = schema
        for part in ref[2:].split("/"):
            part = part.replace("~1", "/").replace("~0", "~")
            if not isinstance(target, dict):
                return node
            if not isinstance(target.get(part), dict):
                return node
            target = target[part]
        node = target
    return node


def declares_type(node):
    """Whether a schema node declares a type.

    A node that carries only a description says nothing about the value
    it holds: Helm accepts any spelling there, and calling that "typed
    by the schema" would claim a check the schema never did.
    """
    return isinstance(node, dict) and node.get("type") is not None


def admits_string(node):
    """Whether a schema node accepts the string half ("true" / "false").

    An untyped node accepts it (nothing refuses it). A typed node accepts
    it only when "string" is one of its types. An enum is the tighter
    constraint of the two: a node typed "string" whose enum holds other
    strings still refuses the quoted "true" / "false" the helper
    produces, so the enum has to hold that spelling.
    """
    if not isinstance(node, dict):
        return True
    declared = node.get("type")
    if declared is not None:
        types = declared if isinstance(declared, list) else [declared]
        if "string" not in types:
            return False
    enum = node.get("enum")
    if isinstance(enum, list):
        if not any(
            isinstance(item, str) and item in ("true", "false") for item in enum
        ):
            return False
    return True


def boolean_leaves(values, prefix=""):
    """Every dotted path in `values` whose value is a YAML boolean.

    Lists are walked too, and a boolean inside one yields an indexed
    path (`foo.bar[0].enabled`). Such a path can never match the schema
    side — JSON Schema types an array's ITEMS, not each index — so
    `main` reports those separately instead of failing on them: they are
    a real coverage gap, but demanding a dotted constraint for them
    would be asking for something the schema cannot express.
    """
    found = set()
    if isinstance(values, dict):
        for key, value in values.items():
            path = f"{prefix}.{key}" if prefix else str(key)
            if isinstance(value, bool):
                found.add(path)
            else:
                found |= boolean_leaves(value, path)
    elif isinstance(values, list):
        for index, value in enumerate(values):
            path = f"{prefix}[{index}]"
            if isinstance(value, bool):
                found.add(path)
            else:
                found |= boolean_leaves(value, path)
    return found


def schema_boolean_leaves(schema, prefix=""):
    """Every dotted path the schema constrains to a boolean."""
    found = set()
    if not isinstance(schema, dict):
        return found
    for key, value in (schema.get("properties") or {}).items():
        path = f"{prefix}.{key}" if prefix else str(key)
        if not isinstance(value, dict):
            continue
        t = value.get("type")
        if t == "boolean" or (isinstance(t, list) and "boolean" in t):
            # A type LIST containing boolean counts: the widened knobs
            # (["boolean", "string"] — the compose-parity spellings the
            # boolEnvValue helper maps) stay inside this gate's
            # coverage; a list WITHOUT boolean (e.g. string-only) does
            # not constrain the leaf and must not.
            found.add(path)
        else:
            found |= schema_boolean_leaves(value, path)
    return found


def no_duplicate_keys(pairs):
    """A JSON object with the same key twice.

    `json.load` keeps the LAST occurrence and says nothing: a schema
    that types a knob twice — once correctly, once wrongly — silently
    loses the first constraint, and the render that was supposed to
    fail with "at '/x/y': got number, want boolean" installs instead.
    """
    seen = set()
    for key, value in pairs:
        if key in seen:
            raise ValueError(f"duplicate key {key!r} in the schema")
        seen.add(key)
    return dict(pairs)


def main(argv):
    if len(argv) != 3:
        print(__doc__)
        return 2
    values_path, schema_path = argv[1], argv[2]
    with open(values_path) as handle:
        values = yaml.safe_load(handle)
    with open(schema_path) as handle:
        try:
            schema = json.load(handle, object_pairs_hook=no_duplicate_keys)
        except ValueError as error:
            print(f"values.schema.json: {error}")
            return 1

    in_values = boolean_leaves(values)
    in_schema = schema_boolean_leaves(schema)

    # Indexed paths live inside an array: the schema types the array's
    # items, not each index, so there is no dotted constraint that could
    # ever match. Reported, never failed on — but no longer invisible.
    indexed = sorted(p for p in in_values if "[" in p)
    dotted = in_values - set(indexed)

    missing = sorted(dotted - in_schema)
    extra = sorted(in_schema - in_values)

    if missing:
        print("values.yaml booleans with no schema type constraint:")
        for path in missing:
            print(f"  - {path}")
    if extra:
        print("schema boolean constraints with no matching values.yaml leaf:")
        for path in extra:
            print(f"  - {path}")
    if indexed:
        print(
            "booleans inside a list — OUTSIDE this gate's reach (JSON Schema types"
        )
        print(
            "  an array's items, not each index), so a wrong type there is not caught:"
        )
        for path in indexed:
            print(f"  - {path}")

    # The string half: every knob the boolEnvValue helper serves must
    # admit the quoted "true" / "false" spelling the compose parity
    # uses. A knob typed `"boolean"` alone refuses it at render time.
    templates_dir = Path(values_path).resolve().parent / "templates"
    if not templates_dir.is_dir():
        print(f"{templates_dir} is missing — the served-knob check cannot run")
        return 1
    chart_dir = templates_dir.parent
    served, unresolved = served_bool_knobs(template_texts_from_chart_dir(chart_dir))
    try:
        dependencies, skipped = dependency_scan_targets(chart_dir)
    except ValueError as error:
        print(error)
        return 1
    for dep_templates, label in dependencies:
        dep_served, dep_unresolved = served_bool_knobs(dep_templates, label)
        served |= dep_served
        unresolved += dep_unresolved
    for name, repository, reason in skipped:
        # The bound, named — why a side goes unscanned is
        # dependency_scan_targets' to explain; the line derives the
        # reason from what discovery classified.
        print(f"not scanned ({repository}): {name}{reason}")
    narrowed = []
    refused = []
    untyped = []
    for knob in sorted(served):
        node, forbidden = schema_node(schema, knob)
        if node is not None:
            node = resolve_ref(schema, node)
        if forbidden:
            # The schema forbids additional properties somewhere above
            # this knob: Helm refuses the value outright, so the knob
            # admits NEITHER spelling — the contract is broken, and no
            # string half would help.
            refused.append(knob)
            continue
        if not admits_string(node):
            narrowed.append((knob, node.get("type") if isinstance(node, dict) else None))
            continue
        if not declares_type(node):
            # The schema says nothing about this knob — it does not type
            # it, or it types it through a reference that declares no
            # type: Helm accepts any spelling there, so the string half
            # is admitted — but the schema did not VERIFY it, and the
            # count says so.
            untyped.append(knob)

    if unresolved:
        print("boolEnvValue call sites whose values path could not be resolved:")
        for site in unresolved:
            print(f"  - {site}")
    if narrowed:
        print("boolEnvValue-served knobs whose schema type refuses the string half:")
        for knob, declared in narrowed:
            print(f"  - {knob} (type: {declared})")
    if refused:
        print("boolEnvValue-served knobs the schema refuses outright:")
        for knob in refused:
            print(f"  - {knob} (an ancestor forbids additional properties)")

    if missing or extra or unresolved or narrowed or refused:
        print(
            f"\n{len(missing)} missing, {len(extra)} stale, {len(unresolved)} unresolved, "
            f"{len(narrowed)} narrowed, {len(refused)} refused — Helm aborts the render\non a wrongly-typed "
            "boolean with a message naming a template instead of\nthe value. Add the "
            "constraint (or drop it) so the error points at the\noperator's actual "
            "mistake."
        )
        return 1

    print(
        f"values.schema.json types all {len(dotted)} boolean leaves of values.yaml"
    )
    print(
        f"every boolEnvValue-served knob admits the string half "
        f"({len(served)} knobs: {len(served) - len(untyped)} typed by the schema, "
        f"{len(untyped)} not typed — a schema that says nothing admits any "
        f"spelling there)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
