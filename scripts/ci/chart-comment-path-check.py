#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The chart comment path-pointer gate (#3363): a comment that names a repo
path must name a path that still exists.

A recurring failure class with no guard: a chart comment names a repo path,
and the path is renamed or deleted later - the comment dangles silently and
nothing says so. #3361 was already the second instance (the "chatqna note"
pointer died with the #3143 legacy-family removal and dangled for months).
The path FORM is greppable, so it can be gated: extract the path-shaped
tokens out of the chart's comment lines and resolve each one against the
repo.

WHAT IS SCANNED: the trees in SCOPED_TREES plus the files in SCOPED_FILES,
every file among them that can carry a comment naming a repo path, in the
comment form each kind uses:

  - YAML/TPL - the ``#`` comment lines (quote-aware: a ``#`` inside a
    quoted scalar is content, not a comment) and the Helm template
    comments (``{{/* ... */}}``, the multi-line form included);
  - JSON - the ``$comment`` fields (JSON's own comment convention, and
    what values.schema.json uses);
  - markdown - its prose, which is the comment in a document (a path
    named in charts/README.md dangles exactly like one named in a YAML
    comment). In the chart tree every line is prose (#3363's own
    semantics, kept); in the prose trees a FENCED code block is an
    example, not a claim - the sibling link checker's doctrine
    (site/scripts/check-links.mjs) - and its lines are not read (#3370).

The scope is a LIST (#3370, widened to the repo's prose by #3410):
charts/ is the original tree; .claude/rules/ is the agent-facing rules
prose; docs/ and site/content/ are the two full prose trees; the
agent-facing pairs (CLAUDE.md / AGENTS.md / README.md) of components/,
mobile/ and genie-ai-overlay/ join by FILE NAME (SCOPED_FILENAMES under
SCOPED_NAME_TREES), so a new component's pair is scanned from birth; and
the remaining named files (the root CLAUDE.md / README.md / AGENTS.md,
api-gateway-solution's two READMEs, deploy/ansible/README.md and
scripts/okf-testing-lab/README.md - the measured stragglers of the same
class) are SCOPED_FILES.

Deliberately OUT, each a decision recorded here, never an oversight:

  - the CHANGELOG.md - an archive: its paths describe the tree of a past
    release;
  - the DATED RECORDS (EXEMPTED_PATHS): docs/adr/, docs/baselines/,
    docs/audits/, docs/superpowers/, docs/specs/, docs/bugs/,
    docs/.archive/, docs/charts/helm-charts-design.md (the historical
    design of record - it names its never-written sibling docs ON
    PURPOSE, "so the gap stays visible instead of hiding behind a
    dangling link") and docs/security/cve-triage-2026q3.md (a dated
    triage report whose evidence paths were true when written). A dated
    record's pointer was true when it was written; repairing it would
    falsify the record. The LIVE runbooks and reference pages around
    them stay in scope and their pointers are repaired;
  - the vendored/generated trees under mobile/ (EXEMPTED_PATHS): the
    flutter_appauth plugin, the generated openapi_client and the Xcode
    asset-catalog README - upstream READMEs name THEIR project's paths,
    not this repo's.

A path in a VALUE (a container command, a mounted file) is not a pointer
to the repo and is not this gate's business: those paths are resolved
inside the image, not on this checkout.

WHAT COUNTS AS A POINTER: a path-shaped token (segments separated by
``/``, at least one segment boundary) in one of two shapes.

  - A REPO pointer: the FIRST segment is a top-level entry of the repo -
    that is what makes it a claim about THIS repo rather than about a
    path inside a container, an image, or another project's
    documentation. A pointer names a FILE: either a path with an
    extension, or a path the repo tracks without one
    (``charts/ci/kube-version``).
  - A CHART-INTERNAL pointer (#3366): the first segment is a directory
    name that exists somewhere under charts/ (``templates``,
    ``_lib``, ``services``, ... - and the sibling chart names), so the
    token is a claim about the chart tree itself
    (``templates/services/backend.yaml``). The discriminator is
    REQUIRED: without it the prose pairs ("AI/ML", "OTLP/HTTP",
    "100m/128Mi") flood the census - none of their first segments is a
    directory under charts/. A chart-internal token resolves against a
    SET of bases, because the comments name paths from several places
    and a single base mis-resolves live pointers: the owning chart's
    root, the owning chart's ``templates/`` root, the carrying file's
    own directory, every chart root, and the ``charts/`` root - first
    hit wins. A token that resolves nowhere and carries no extension is
    not a pointer (the prose pair ``hooks/test`` - "the hooks/test
    pods" - and the assets-chart shorthand ``dashboards/observability``
    both drop here); one that resolves nowhere WITH an extension is a
    dangling pointer and fails the run, exactly like a repo pointer.

THE REPO IS READ FROM GIT, NOT FROM THE FILESYSTEM: the paths that exist
are the TRACKED ones - the ones the checkout's INDEX holds, which is the
state the next commit will carry. A developer box carries build artifacts
(``node_modules``, the vendored chart dependencies, a coverage directory)
that a CI checkout does not, and a filesystem read would make the same
commit pass on one and fail on the other. On a CLEAN checkout the tracked
set is the same everywhere, so the verdict is the same everywhere; a box
with staged work carries the state it is about to commit, which is what
the index holds. The PATHS come from the index; the COMMENT TEXT comes
from the working tree. A tree that is not a git checkout (the self-test's
fixtures) falls back to a filesystem walk.

THE CENSUS IS PINNED (the ansible-flags / check-smoke-routes.sh doctrine):
the pointer counts and the pointer-bearing file count of the SHIPPED tree
are pinned below, so a silent NARROWING of the extraction - a comment form
the scanner stops reading, a file it stops walking - fails the run instead
of passing vacuously. A vacuous run (no pointer found at all) is a failed
run, never a pass. Adding or removing a pointer changes the numbers and
fails the run until the pins are updated consciously. The census describes
the shipped tree, so it is checked against the shipped tree: a run over
another tree (the self-test's fixtures) is judged on the RESOLUTION only,
and says so. Two branches that each add a pointer pin the same next
number, so the second merge leaves the line one pointer OVER its pin:
loud, and the pin moves in the merge commit.

KNOWN BLIND SPOTS: a YAML block scalar (a description block) is literal
content, not a comment, and is not read - a Helm comment inside one is
not read either. A path inside a URL is another host's path and is not
read. An absolute path is a path inside the image or the container, not a
repo-relative one, and is not read. A token carrying an explicit ``...``
segment is a prose ABBREVIATION of a path
(``mobile/.../InsecureConnectionBuilder.java``), not a full-path claim,
and is not read. A path whose first segment is neither
a top-level entry of the repo nor a directory name under charts/ is not
read: a path inside a container or a package is not a claim about this
repo, and a fenced code block in a prose-tree markdown file is an
example, not a claim (both above).

Usage:
    python3 scripts/ci/chart-comment-path-check.py [--root DIR]

Exit 0 when every pointer resolves (or is a declared external reference)
and the census matches the pins, 1 otherwise, 2 on a usage error.
"""

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

# The repo root: this script lives at <root>/scripts/ci/.
REPO_ROOT = Path(__file__).resolve().parent.parent.parent

# The chart tree the gate walks. Every file under it that can carry a
# comment is read.
CHART_DIR = "charts"

# The SCOPED trees (#3370, widened to the repo's prose by #3410): the
# gate's walk is a LIST, so a new tree is admitted consciously. charts/
# is the original; .claude/rules/ is the agent-facing rules prose; docs/
# and site/content/ are the two full prose trees. A tree or file left out
# is a decision recorded in the docstring, never an oversight (the
# CHANGELOG and the exempted records below - see the docstring).
SCOPED_TREES = ("charts", ".claude/rules", "docs", "site/content")

# The agent-facing pairs (#3410): a file NAMED in SCOPED_FILENAMES under
# one of these trees is read. The CLAUDE.md / AGENTS.md spellings
# duplicate each other's references by convention (the pair is the same
# document twice), so both join together, and a new component's pair is
# scanned from birth. Vendored/generated trees under these trees stay out
# through EXEMPTED_PATHS below.
SCOPED_NAME_TREES = ("components", "mobile", "genie-ai-overlay")
SCOPED_FILENAMES = ("CLAUDE.md", "AGENTS.md", "README.md")

# The named files outside the trees above: the root trio (CLAUDE.md /
# README.md were #3370's originals, AGENTS.md is the pair's third
# spelling) plus the measured stragglers of the same class (#3410).
SCOPED_FILES = (
    "CLAUDE.md",
    "README.md",
    "AGENTS.md",
    "api-gateway-solution/README.md",
    "api-gateway-solution/nginx/conf/README.md",
    "deploy/ansible/README.md",
    "scripts/okf-testing-lab/README.md",
)

# Paths exempted INSIDE the scope above (#3410), exact file or tree
# prefix - each a decision recorded here:
#   - the dated records under docs/: an ADR, a baseline, a dated audit, a
#     dated plan/spec, a dated bug report - their pointers were true when
#     written, and repairing them would falsify the record. The archive
#     sub-tree and the two self-declared records
#     (docs/charts/helm-charts-design.md keeps its never-written sibling
#     docs visible as dangling names on purpose;
#     docs/security/cve-triage-2026q3.md names Q3 evidence paths) are
#     dated records the same way;
#   - the vendored/generated trees under mobile/: upstream READMEs name
#     THEIR project's paths, never this repo's.
EXEMPTED_PATHS = (
    "docs/.archive",
    "docs/adr",
    "docs/audits",
    "docs/baselines",
    "docs/bugs",
    "docs/specs",
    "docs/superpowers",
    "docs/charts/helm-charts-design.md",
    "docs/security/cve-triage-2026q3.md",
    "mobile/genie_ai_mobile/flutter_appauth",
    "mobile/genie_ai_mobile/openapi_client",
    "mobile/genie_ai_mobile/ios/Runner/Assets.xcassets",
)

# --- pinned census (the SHIPPED tree) ----------------------------------------
# The pointer census of the shipped tree: the pointers themselves, not
# only how many there are. A COUNT cannot see WHICH pointer moved: an
# extraction that stops reading one comment and starts reading another
# keeps the count and the narrowing passes unnoticed. The set names the
# pointer that went and the one that came, so the pin moves consciously.
# Adding or removing a pointer changes the numbers and fails the run
# until the pins are updated consciously. The census describes the
# shipped tree, so it is checked against the shipped tree: a run over
# another tree (the self-test's fixtures) is judged on the RESOLUTION
# only, and says so. Two branches that each add a pointer pin the same
# next number, so the second merge leaves the line one pointer OVER its
# pin: loud, and the pin moves in the merge commit.
#
# The SET is pinned in the SIDECAR file next to this script
# (chart-comment-path-census.txt: one pointer per line, sorted, `#`
# comments allowed) - the #3410 widening grew it past what a script can
# carry readably. The file is read once, at import; the twin's tests
# read this module's set, never a second copy of the numbers.

def _load_expected_pointers():
    path = Path(__file__).with_name("chart-comment-path-census.txt")
    return frozenset(
        line.strip()
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    )


EXPECTED_POINTERS = _load_expected_pointers()
EXPECTED_POINTER_OCCURRENCES = 1209
EXPECTED_POINTER_FILES = 190

# The pointer this gate exists for: the dataprep bools gate, named by
# charts/genieai-umbrella/values.yaml since #3361. Its presence is a
# PRESENCE pin: if the extraction stops reading that line, the gate must
# fail even if the census somehow still balanced.
REQUIRED_POINTERS = ("scripts/ci/values-schema-bools-check.py",)

# Deliberate references to paths that are NOT in this repo, named exactly.
# A row that matches nothing on this run FAILS the run: a stale row is
# either a reference to re-point or a row to delete.
EXTERNAL_REFERENCES = {
    "docs/tls.html": (
        "the kube-arangodb operator's own TLS documentation, named by its "
        "upstream path - not a path in this repo"
    ),
    # The TLS material lives on the DEPLOYED HOST, not in this checkout:
    # the tracked secrets/ tree carries only its README and .gitignore,
    # and the deploy docs instruct an operator to create these files
    # there (#3410).
    "secrets/ssl/server.crt": (
        "the deployed host's TLS certificate, created on the host by the "
        "deploy procedure - the tracked secrets/ tree carries no keys or "
        "certs"
    ),
    "secrets/ssl/server.key": (
        "the deployed host's TLS key, created on the host by the deploy "
        "procedure - the tracked secrets/ tree carries no keys or certs"
    ),
    "secrets/dev-nginx.crt": (
        "the dev self-signed certificate generated on the host by the "
        "local dev procedure - not a tracked file"
    ),
    "mobile/genie_ai_mobile/android/key.properties": (
        "the release-signing configuration of the signing machine, never "
        "committed - the mobile deploy doc tells the maintainer to create "
        "it on the signing host"
    ),
    # Branch- and repo-external paths the prose names as instructions or
    # provenance (#3410 review): they exist OUTSIDE this checkout's main
    # tree, and the prose says so.
    "deploy/ansible/group_vars/itu_rtx_el_salvador/vars.yml": (
        "the el-salvador overlay's Ansible vars - the overlay is "
        "deliberately untracked on main and lives on the "
        "release/el-salvador branch and in the deploy repo"
    ),
    "scripts/sops-install-cluster-secret.sh": (
        "the SealedSecret recovery script - it exists only in the "
        "genie-ai-deploy deploy repo, not in this repo"
    ),
}

# A Helm template comment: {{- /* ... */ -}} (the multi-line form included).
# The body is a capture group: the delimiters are spelled ONCE, and the
# comment's own text is the group's content.
HELM_COMMENT_RE = re.compile(r"\{\{-?\s*/\*(.*?)\*/\s*-?\}\}", re.DOTALL)

# A markdown fence line (``` or ~~~, 0-3 spaces of indentation, the
# sibling link checker's bound). The prose scope's fence tracking is the
# SIMPLE shape: a fence opens on the first fence line and closes on the
# next bare fence line of the same character at least as long. The
# blockquote/indent subtleties check-links.mjs documents are accepted as
# over-scan here for the same reason it accepts its own divergences: no
# prose tree carries them, and a fence over-opened by an odd line only
# widens what is read as example.
FENCE_LINE_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})")

# A URL: its path-shaped tail is another host's path, never this repo's.
URL_RE = re.compile(r"[a-zA-Z][a-zA-Z0-9+.-]*://\S+")

# An ABSOLUTE path ("/scripts/provision/x.js"): a path inside the image or
# the container, never a repo-relative one. It is removed before the token
# scan: reading its tail as a repo pointer would report a live container
# path as a dangling repo path.
ABSOLUTE_PATH_RE = re.compile(r"(?<![\w.])/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+")

# A "./"-prefixed path: repo-relative, so the prefix is dropped and the
# rest is read as a pointer. The look-behind keeps "../x" (a path that
# climbs out of the file's own directory) from being read as "./x".
RELATIVE_PREFIX_RE = re.compile(r"(?<![\w./])\./([A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+)")

# A path-shaped token: segments of [A-Za-z0-9_.-] separated by "/". The
# look-behind keeps the scan from starting mid-token (the tail of a path
# whose head was already consumed).
PATH_TOKEN_RE = re.compile(r"(?<![\w./-])[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+")

# A file extension: the last segment of a pointer names a FILE.
EXTENSION_RE = re.compile(r"\.[A-Za-z0-9]+$")

# A YAML block scalar header: `key: |` / `key: >-` / `- |` - the lines that
# follow (more indented) are literal content, where a "#" is a character,
# not a comment. A COMMENT line is never a header ("# note: |" is a
# comment, and reading it as a header would swallow the comment lines
# below it).
BLOCK_SCALAR_RE = re.compile(
    r"^(\s*)(?![#\s])(?:-[ \t]+)?(?:[^:]*:[ \t]*)?[|>][-+]?\d*(?:[ \t]+#.*)?[ \t]*$"
)

# The characters a quoted scalar can start right after: a mapping colon, a
# sequence dash, a flow separator or a flow mapping colon. Anywhere else a
# quote is a character of a PLAIN scalar - the apostrophe of "the
# operator's own file" - and a scanner that opened a scalar there would
# swallow the rest of the line, the comment with it.
NODE_START_CHARS = (":", "-", ",", "[", "{")


def _git_tracked_files(root):
    """The repo-relative paths of every tracked file, or None when the root
    is not a git checkout.

    The tracked set is the same on a developer box and in CI, which is
    what makes the verdict the same on both."""
    try:
        toplevel = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "--show-toplevel"],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        if toplevel.returncode != 0:
            return None
        if Path(toplevel.stdout.strip()).resolve() != Path(root).resolve():
            # Not the checkout's own root: the paths would not be
            # repo-relative, and a subtree is not the repo this gate
            # judges.
            return None
        listed = subprocess.run(
            ["git", "-C", str(root), "ls-files", "-z"],
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if listed.returncode != 0:
        return None
    return {entry for entry in listed.stdout.split("\0") if entry}


def _walked_files(root):
    """The repo-relative paths of every file under the root.

    The fallback for a tree that is not a git checkout (the self-test's
    fixtures)."""
    found = set()
    for directory, subdirectories, names in os.walk(root):
        subdirectories[:] = [name for name in subdirectories if name != ".git"]
        base = Path(directory)
        for name in names:
            found.add(str((base / name).relative_to(root)))
    return found


def _repo_files(root):
    """The repo-relative paths of every tracked file under `root`."""
    files = _git_tracked_files(root)
    return _walked_files(root) if files is None else files


def _directories(files):
    """Every directory the tracked files live in.

    A directory is tracked when a tracked file lives under it."""
    directories = set()
    for path in files:
        parts = path.split("/")
        for index in range(1, len(parts)):
            directories.add("/".join(parts[:index]))
    return directories


def _top_level_entries(files):
    """The top-level entries of the repo (directories only).

    A pointer's first segment must be one of them: that is what separates
    "scripts/ci/foo.py" (a claim about this repo) from "app/dist/x.js" (a
    path inside an image) or "src/server.js" (a path inside a package)."""
    return {path.split("/")[0] for path in files if "/" in path}


def _helm_comment_matches(text):
    """Every Helm template comment in the text, in order.

    The list is computed once and read twice - by the mask and by the
    comment scan - so the file is scanned for comments once, not twice."""
    return list(HELM_COMMENT_RE.finditer(text))


def _mask_helm_comments(text, matches):
    """Replace every Helm template comment with spaces, keeping the
    newlines so the line numbers of the rest of the file stay exact.

    The masked text is what the YAML-level scan reads: a Helm comment is a
    comment, not content, and its own text is scanned separately (below)."""
    pieces = []
    position = 0
    for match in matches:
        pieces.append(text[position:match.start()])
        pieces.append("".join(ch if ch == "\n" else " " for ch in match.group(0)))
        position = match.end()
    pieces.append(text[position:])
    return "".join(pieces)


def _helm_comment_lines(text, matches, content_lines):
    """(line number, comment text) for every Helm template comment.

    The line number is the line the comment STARTS on: a reader chasing a
    dangling pointer goes to the comment, not to the line the token
    happens to sit on. It is counted forward from the previous comment, so
    the file is not rescanned per comment.

    A Helm comment that sits INSIDE a block scalar is skipped: that text
    is literal content of the YAML, not a comment of the chart."""
    found = []
    counted = 0
    position = 0
    for match in matches:
        counted += text.count("\n", position, match.start())
        position = match.start()
        start = counted + 1
        if start in content_lines:
            continue
        for offset, line in enumerate(match.group(1).split("\n")):
            found.append((start + offset, line))
    return found


def _block_scalar_lines(lines):
    """The line numbers that are literal block-scalar CONTENT.

    Inside a block scalar a "#" is a character, not a comment: a YAML
    description block quoting a config file's path is content the gate
    must not read as a pointer. A blank line inside a block is content
    too (the block does not end on it)."""
    inside = set()
    indent = None
    for number, line in enumerate(lines, 1):
        if indent is None:
            match = BLOCK_SCALAR_RE.match(line)
            if match:
                indent = len(match.group(1))
            continue
        stripped = line.strip()
        current = len(line) - len(line.lstrip())
        if not stripped or current > indent:
            inside.add(number)
            continue
        # The block ends on this line: the line is not content, and it may
        # open the NEXT block (two block scalars in a row), so it is tested
        # as a header before the scan moves on.
        indent = None
        match = BLOCK_SCALAR_RE.match(line)
        if match:
            indent = len(match.group(1))
    return inside


def _yaml_comment_line(line):
    """The comment text of a YAML line, or None when the line carries no
    comment.

    Quote-aware: a "#" inside a quoted scalar is content. YAML starts a
    comment at a "#" that opens the line or follows whitespace.

    The quote tracking knows both YAML escapes: a backslash escapes the
    next character inside a double-quoted scalar ("\\"" is not the end of
    the scalar) and a doubled single quote is a literal quote inside a
    single-quoted one (''). A tracker that missed them would read a
    value's tail as a comment.

    A quote only OPENS a scalar where a node can start. Elsewhere it is a
    character of a plain scalar - the apostrophe of "the operator's own
    file" - and a scanner that opened a scalar there would swallow the
    rest of the line, and the comment on it with it."""
    if "#" not in line:
        return None
    quote = None
    index = 0
    length = len(line)
    previous = ""
    while index < length:
        char = line[index]
        if quote == '"':
            if char == "\\":
                index += 2
                continue
            if char == '"':
                quote = None
            index += 1
            continue
        if quote == "'":
            if char == "'":
                if index + 1 < length and line[index + 1] == "'":
                    index += 2
                    continue
                quote = None
            index += 1
            continue
        if char in "\"'":
            if previous == "" or previous in NODE_START_CHARS:
                quote = char
            index += 1
            continue
        if char == "#" and (index == 0 or line[index - 1] in " \t"):
            return line[index + 1:]
        if not char.isspace():
            previous = char
        index += 1
    return None


def _resolve_upward(token, base_dir):
    """A "../"-prefixed token resolved against the directory of the file
    that carries it, or None when it climbs out of the repo.

    A markdown link is relative to the document that holds it: a link
    "../docs/charts/migration-status.md" in charts/README.md names
    docs/charts/migration-status.md, and that file moving away dangles
    the link exactly like a repo-root path would."""
    parts = token.split("/")
    levels = 0
    while parts and parts[0] == "..":
        levels += 1
        parts.pop(0)
    if not parts:
        return None
    base = base_dir.split("/") if base_dir else []
    if levels > len(base):
        return None
    return "/".join(base[: len(base) - levels] + parts)


def _pointers_in(text, base_dir):
    """The path-shaped tokens of a comment text, as repo-relative paths.

    Three shapes are not repo pointers and are removed first: a URL (its
    tail is another host's path), an ABSOLUTE path (a path inside the image
    or the container), and a "./"-prefixed path, whose prefix is dropped so
    the rest is read as the repo-relative pointer it is. A "../"-prefixed
    path is resolved against the directory of the file that carries it."""
    if "/" not in text:
        return []
    text = URL_RE.sub(" ", text)
    text = ABSOLUTE_PATH_RE.sub(" ", text)
    text = RELATIVE_PREFIX_RE.sub(r" \1 ", text)
    pointers = []
    for match in PATH_TOKEN_RE.finditer(text):
        token = match.group(0)
        if "..." in token.split("/"):
            # An explicit ellipsis segment is a prose ABBREVIATION of a
            # path ("mobile/.../Insecure.java" - the writer left segments
            # out on purpose), not a full-path claim: not a pointer
            # (#3410).
            continue
        if token.startswith("../"):
            token = _resolve_upward(token, base_dir)
            if token is None:
                continue
        pointers.append(token)
    return pointers


def _yaml_comments(text, relative):
    """(line number, comment text) for the YAML/Helm comments of a file."""
    matches = _helm_comment_matches(text)
    masked_lines = _mask_helm_comments(text, matches).split("\n")
    content_lines = _block_scalar_lines(masked_lines)
    comments = []
    for number, line in enumerate(masked_lines, 1):
        if number in content_lines:
            continue
        comment = _yaml_comment_line(line)
        if comment is not None:
            comments.append((number, comment))
    comments.extend(_helm_comment_lines(text, matches, content_lines))
    return comments


def _markdown_comments(text, relative):
    """(line number, prose) for a markdown file.

    Markdown has no comment syntax: its prose IS the comment, and a path
    named in the chart's README dangles exactly like one named in a YAML
    comment."""
    return [(number, line) for number, line in enumerate(text.split("\n"), 1)]


def _fenced_markdown_comments(text, relative):
    """(line number, prose) for a PROSE-tree markdown file (#3370).

    The chart tree's markdown reads every line (#3363's own semantics,
    kept - its census was pinned that way). The prose trees carry the
    sibling link checker's distinction instead: prose and inline code are
    claims, a FENCED code block is an example - a snippet that names a
    repo path demonstrates a shape, it does not swear the path is where
    the snippet says, and the fenced examples of a rule file go stale by
    design. The fenced lines (delimiters and info strings included) are
    dropped in the same walk; the rest is prose."""
    prose = []
    fence = None
    for number, line in enumerate(text.split("\n"), 1):
        match = FENCE_LINE_RE.match(line)
        if match:
            token = match.group(1)
            if fence is None:
                fence = (token[0], len(token))
            elif token[0] == fence[0] and len(token) >= fence[1] and line.strip() == token:
                fence = None
            continue
        if fence is None:
            prose.append((number, line))
    return prose


def _chart_dir_names(tracked):
    """Every directory name that exists at any depth under charts/ - the
    chart-internal pointer's discriminator.

    A token whose first segment names one of these is a claim about the
    chart tree (``templates/services/backend.yaml``, ``_lib/_urls.tpl``),
    not about a repo-root path; ``templates`` exists under
    charts/genieai-umbrella/templates, ``_lib`` one level below that."""
    names = set()
    for path in tracked:
        parts = path.split("/")
        if parts[0] != CHART_DIR or len(parts) < 3:
            continue
        names.update(parts[1:-1])
    return names


def _chart_roots(tracked):
    """The root path of every chart under charts/, sorted (a directory
    that holds tracked files is a chart root; charts/README.md's second
    segment names a FILE and yields no root)."""
    return sorted(
        {
            "/".join(path.split("/")[:2])
            for path in tracked
            if path.startswith(CHART_DIR + "/") and len(path.split("/")) > 2
        }
    )


def _chart_internal_bases(relative, chart_roots):
    """The base set a chart-internal token resolves against, first hit
    winning: the owning chart's root, the owning chart's templates/ root,
    the carrying file's own directory, every chart root, charts/ itself.

    The set is what makes a single-base rule mis-resolve live pointers:
    ``files/genie-realm.yaml`` named from the umbrella means the ASSETS
    chart's file, ``genieai-assets/files`` named from the identity chart
    means the charts/-level path, ``_lib/_env-rows.tpl`` named from a
    template means the owning chart's templates/_lib."""
    bases = []
    parts = relative.split("/")
    if relative.startswith(CHART_DIR + "/") and len(parts) > 2:
        owning = "/".join(parts[:2])
        bases.append(owning)
        bases.append(owning + "/templates")
    base_dir = str(Path(relative).parent)
    if base_dir != ".":
        bases.append(base_dir)
    bases.extend(chart_roots)
    bases.append(CHART_DIR)
    return bases


def _resolve_chart_internal(token, bases, tracked, directories):
    """The repo-relative path a chart-internal token names, or None.

    A token resolves to a TRACKED FILE or a TRACKED DIRECTORY under one
    of the bases (first hit wins); the resolved path is returned so the
    failure message can name where the pointer was understood to land."""
    for base in bases:
        resolved = f"{base}/{token}"
        if resolved in tracked or resolved in directories:
            return resolved
    return None


def _json_comments(text, relative):
    """(label, comment text) for the "$comment" fields of a JSON file.

    JSON's own comment mechanism is the "$comment" key (RFC 6901's
    convention, and what values.schema.json uses). A file that does not
    parse FAILS LOUDLY: an unreadable input must not read as "no
    pointers"."""
    try:
        document = json.loads(text)
    except ValueError as exc:
        raise ValueError(f"{relative}: unreadable JSON ({exc})") from exc
    found = []

    def walk(node, pointer):
        if isinstance(node, dict):
            for key, value in node.items():
                if key == "$comment" and isinstance(value, str):
                    found.append((pointer + "/$comment", value))
                else:
                    walk(value, pointer + "/" + key)
        elif isinstance(node, list):
            for index, value in enumerate(node):
                walk(value, f"{pointer}[{index}]")

    walk(document, "")
    return found


# The file kinds whose comments the gate reads, and the reader for each:
# one list, so a new kind is added in one place. The PROSE trees share the
# readers except markdown, where a fenced block is an example (#3370).
COMMENT_READERS = {
    ".yaml": _yaml_comments,
    ".yml": _yaml_comments,
    ".tpl": _yaml_comments,
    ".md": _markdown_comments,
    ".json": _json_comments,
}
PROSE_COMMENT_READERS = {**COMMENT_READERS, ".md": _fenced_markdown_comments}


def _reader_for(relative):
    """The comment reader of a file: the chart tree's reader, or the prose
    tree's (markdown fenced blocks are examples there, #3370)."""
    suffix = Path(relative).suffix
    if relative.startswith(CHART_DIR + "/"):
        return COMMENT_READERS[suffix]
    return PROSE_COMMENT_READERS[suffix]


def _scoped_relatives(tracked):
    """The tracked files the gate reads: the SCOPED trees (full prose
    trees), the SCOPED_FILES by exact path, and the agent-facing pairs by
    file name under SCOPED_NAME_TREES - minus the EXEMPTED_PATHS records
    (#3410), and only where a readable comment form exists."""
    return sorted(
        path
        for path in tracked
        if path not in EXEMPTED_PATHS
        and not any(
            path.startswith(exempt + "/") for exempt in EXEMPTED_PATHS
        )
        and (
            any(path.startswith(tree + "/") for tree in SCOPED_TREES)
            or path in SCOPED_FILES
            or (
                any(
                    path.startswith(tree + "/")
                    for tree in SCOPED_NAME_TREES
                )
                and Path(path).name in SCOPED_FILENAMES
            )
        )
        and Path(path).suffix in COMMENT_READERS
    )


def _judge_context(tracked):
    """The derived sets both passes judge from - ONE derivation of the
    repo-pointer/chart-internal rule, so collection and resolution cannot
    drift apart: each consumes the same context, never its own walk."""
    return {
        "top_level": _top_level_entries(tracked),
        "chart_dir_names": _chart_dir_names(tracked),
        "chart_roots": _chart_roots(tracked),
        "directories": _directories(tracked),
    }


def _pointer_shape(pointer, context):
    """"repo" when the pointer's first segment is a top-level entry of the
    repo, "internal" when it is a directory name under charts/, None when
    it is neither (a path inside a container or a package)."""
    first = pointer.split("/")[0]
    if first in context["top_level"]:
        return "repo"
    if first in context["chart_dir_names"]:
        return "internal"
    return None


def collect_pointers(root, tracked):
    """The pointers of the scoped trees under `root`.

    Returns the occurrences: (pointer, relative file, line label) for every
    pointer the comments name. The files carrying a pointer are
    derived from them, not carried beside them - one source of truth.

    `tracked` is the repo's tracked paths: the same set the resolution
    judges against, so the two cannot see the repo differently.

    Only the TRACKED files are read: an untracked file in the chart tree
    is a local artifact, and reading it would make the census depend on
    the machine the gate runs on."""
    chart_dir = Path(root) / CHART_DIR
    if not chart_dir.is_dir():
        raise FileNotFoundError(f"no {CHART_DIR}/ tree under {root}")
    context = _judge_context(tracked)
    tracked_directories = context["directories"]
    occurrences = []
    for relative in _scoped_relatives(tracked):
        path = Path(root) / relative
        text = path.read_text(encoding="utf-8", errors="replace")
        comments = _reader_for(relative)(text, relative)
        base_dir = str(Path(relative).parent)
        if base_dir == ".":
            base_dir = ""
        # The bases depend on the FILE alone: built once per file, not per
        # token per comment.
        bases = _chart_internal_bases(relative, context["chart_roots"])
        for label, comment in comments:
            for token in _pointers_in(comment, base_dir):
                pointer = token.rstrip(".,;:/")
                shape = _pointer_shape(pointer, context)
                if shape is None:
                    continue
                if shape == "repo":
                    if pointer not in tracked and not EXTENSION_RE.search(pointer):
                        # No extension and not a tracked file: a directory, a
                        # Kubernetes resource, a glob - not a file pointer.
                        continue
                else:
                    # A chart-internal token: kept when it carries an
                    # extension (a file claim, judged at resolution) or
                    # resolves to a tracked file/directory (a directory
                    # pointer). One that resolves nowhere and carries no
                    # extension is a prose pair or a glob, not a pointer.
                    if (
                        not EXTENSION_RE.search(pointer)
                        and _resolve_chart_internal(
                            pointer, bases, tracked, tracked_directories
                        )
                        is None
                    ):
                        continue
                occurrences.append((pointer, relative, label))
    return occurrences


def resolution_failures(occurrences, tracked):
    """The pointers that name a path this repo does not have.

    `tracked` is the set the collection saw: the same one, so the two
    cannot judge the repo differently."""
    failures = []
    context = _judge_context(tracked)
    tracked_directories = context["directories"]
    bases_by_file = {}
    for pointer, relative, label in occurrences:
        if pointer in EXTERNAL_REFERENCES:
            continue
        shape = _pointer_shape(pointer, context)
        if shape == "repo":
            if pointer not in tracked and pointer not in tracked_directories:
                failures.append(
                    f"FAIL: {relative}:{label}: comment names {pointer}, which "
                    f"does not exist in this repo, and is not a tracked path"
                )
        elif shape == "internal":
            # .get-then-store, not setdefault: setdefault evaluates its
            # default eagerly on every call, and the memo would rebuild
            # the bases per occurrence exactly like no memo at all.
            bases = bases_by_file.get(relative)
            if bases is None:
                bases = bases_by_file[relative] = _chart_internal_bases(
                    relative, context["chart_roots"]
                )
            if (
                _resolve_chart_internal(
                    pointer, bases, tracked, tracked_directories
                )
                is None
            ):
                failures.append(
                    f"FAIL: {relative}:{label}: comment names {pointer}, which "
                    f"resolves under no chart (the owning chart's root, its "
                    f"templates/ root, the file's own directory, a chart root, "
                    f"or charts/) and is not a tracked path"
                )
    return failures


def census_failures(occurrences):
    """The census pins of the shipped tree.

    The census is what makes a silent NARROWING of the extraction loud: a
    scanner that stops reading a comment form, or stops walking a file,
    moves the pointer set and the counts. The vacuity guard belongs here: a
    run that finds no pointer at all has judged nothing, and on the tree
    this gate actually runs against that is a failed run, never a pass."""
    failures = []
    seen = {pointer for pointer, _, _ in occurrences}
    files = {relative for _, relative, _ in occurrences}
    if not occurrences:
        failures.append(
            "FAIL: no pointer found in the chart comments - the extraction "
            "is broken or the tree moved; a vacuous pass is a false pass"
        )
        return failures
    for pointer, reason in EXTERNAL_REFERENCES.items():
        if pointer not in seen:
            failures.append(
                f"FAIL: external reference {pointer} ({reason}): the row "
                f"matched nothing on this run - delete it or re-point it"
            )
    for pointer in REQUIRED_POINTERS:
        if pointer not in seen:
            failures.append(
                f"FAIL: the pointer {pointer} is not in the census - the "
                f"extraction stopped reading the comment that names it"
            )
    if seen != set(EXPECTED_POINTERS):
        gone = sorted(set(EXPECTED_POINTERS) - seen)
        new = sorted(seen - set(EXPECTED_POINTERS))
        failures.append(
            "FAIL: the pointer census moved - "
            + (f"gone: {', '.join(gone)}; " if gone else "")
            + (f"new: {', '.join(new)}; " if new else "")
            + "update EXPECTED_POINTERS consciously"
        )
    if len(occurrences) != EXPECTED_POINTER_OCCURRENCES:
        failures.append(
            f"FAIL: {len(occurrences)} pointer occurrences extracted "
            f"(pinned: {EXPECTED_POINTER_OCCURRENCES}) - the census moved; "
            f"update EXPECTED_POINTER_OCCURRENCES consciously"
        )
    if len(files) != EXPECTED_POINTER_FILES:
        failures.append(
            f"FAIL: {len(files)} files carry a pointer (pinned: "
            f"{EXPECTED_POINTER_FILES}) - the census moved; update "
            f"EXPECTED_POINTER_FILES consciously"
        )
    return failures


def main(argv):
    parser = argparse.ArgumentParser(
        description="Check that every repo path named in a chart comment resolves."
    )
    parser.add_argument(
        "--root",
        default=str(REPO_ROOT),
        help="the repo root to scan (default: this checkout)",
    )
    args = parser.parse_args(argv[1:])
    root = Path(args.root).resolve()
    if not root.is_dir():
        print(f"FAIL: {root} is not a directory", file=sys.stderr)
        return 2
    try:
        tracked = _repo_files(root)
        occurrences = collect_pointers(root, tracked)
    except (FileNotFoundError, ValueError) as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        return 1
    failures = resolution_failures(occurrences, tracked)
    # The census describes the SHIPPED tree: a run over another tree (the
    # self-test's fixtures) is judged on the resolution only.
    shipped = root == REPO_ROOT.resolve()
    if shipped:
        failures.extend(census_failures(occurrences))
    for failure in failures:
        print(failure, file=sys.stderr)
    if failures:
        return 1
    pointers = sorted({pointer for pointer, _, _ in occurrences})
    files = {relative for _, relative, _ in occurrences}
    print(
        f"OK: {len(pointers)} pointers across {len(files)} scanned files resolve "
        f"in the repo ({len(occurrences)} occurrences)"
        + ("" if shipped else " [census pins not applied: not the shipped tree]")
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
