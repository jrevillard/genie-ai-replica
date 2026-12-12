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
(`<chart>/templates`), which is where the helper's call sites live.
"""

import json
import re
import sys
from pathlib import Path

import yaml

TEMPLATE_SUFFIXES = (".yaml", ".yml", ".tpl")

# `include "genieai-umbrella.boolEnvValue" (dict "value" $root.leaf ...)`
#
# The lowercase `boolEnvValue` is deliberate: `strictBoolEnvValue` — the
# helper that REJECTS a non-boolean — must not match.
BOOL_ENV_CALL = re.compile(
    r'boolEnvValue"\s*\(dict\s+"value"\s+\$(\w+)((?:\.[A-Za-z][A-Za-z0-9_-]*)*)'
)

# The three binding forms the chart's templates use to name a values path:
# an absolute `.Values` chain, a chain of another variable, and an `index`
# call over a variable (`index $opea "retriever"` is `$opea.retriever`).
BIND_VALUES = re.compile(r"^\.Values((?:\.[A-Za-z][A-Za-z0-9_-]*)*)")
BIND_VAR = re.compile(r"^\$(\w+)((?:\.[A-Za-z][A-Za-z0-9_-]*)*)")
BIND_INDEX = re.compile(
    r'^index\s+\(?\s*\$(\w+)(?:\s*\|\s*default\s+dict\s*)?\)?\s*"([^"]+)"'
)
BINDING = re.compile(r"\$(\w+)\s*:=\s*")

# Go template comments are documentation, not reads — the same rule
# scripts/ci/values-surface-check.py applies.
GO_COMMENT = re.compile(r"\{\{-?\s*/\*.*?\*/\s*-?\}\}", re.S)


def strip_go_comments(text):
    return GO_COMMENT.sub("", text)


def _bindings(text):
    """Every `{{- $x := <expr>` in a file: name -> [(position, expression)]."""
    found = {}
    for match in BINDING.finditer(text):
        stop = text.find("}}", match.end())
        newline = text.find("\n", match.end())
        if stop == -1 or (newline != -1 and newline < stop):
            stop = newline
        expression = text[match.end() : stop if stop != -1 else len(text)].strip()
        found.setdefault(match.group(1), []).append((match.start(), expression))
    return found


def _values_path(expression, resolve):
    """The values path a binding's right-hand side names, or None.

    `resolve` maps a variable name to its own values path; it returns
    None when that path cannot be resolved, and this call then cannot be
    resolved either.
    """
    index = BIND_INDEX.match(expression)
    if index:
        base = resolve(index.group(1))
        return f"{base}.{index.group(2)}" if base else None
    absolute = BIND_VALUES.match(expression)
    if absolute:
        return absolute.group(1).lstrip(".")
    chain = BIND_VAR.match(expression)
    if chain:
        base = resolve(chain.group(1))
        return f"{base}{chain.group(2)}" if base else None
    return None


def _resolve(name, before, bindings, memo):
    """The values path a variable names at a point in the file.

    Go templates rebind: the binding in scope at a read is the last one
    before it, so the resolution is order-sensitive — a variable bound
    twice (a loop, a conditional) resolves to the binding that precedes
    the read.
    """
    key = (name, before)
    if key in memo:
        return memo[key]
    memo[key] = None
    entries = [entry for entry in bindings.get(name, []) if entry[0] < before]
    if not entries:
        return None
    position, expression = entries[-1]
    path = _values_path(
        expression, lambda other: _resolve(other, position, bindings, memo)
    )
    memo[key] = path
    return path


def served_bool_knobs(templates_dir):
    """(paths, unresolved) — the values paths the boolEnvValue helper serves.

    `unresolved` carries the call sites whose root could not be resolved
    to a values path. The caller fails on them rather than skipping them:
    a knob the gate cannot name is a knob the gate cannot check.
    """
    paths = set()
    unresolved = []
    for path in sorted(templates_dir.rglob("*")):
        if path.suffix not in TEMPLATE_SUFFIXES or not path.is_file():
            continue
        text = strip_go_comments(path.read_text(encoding="utf-8", errors="replace"))
        bindings = _bindings(text)
        memo = {}
        for match in BOOL_ENV_CALL.finditer(text):
            root, chain = match.group(1), match.group(2)
            base = _resolve(root, match.start(), bindings, memo)
            if base is None:
                unresolved.append(f"{path.relative_to(templates_dir)}: ${root}{chain}")
                continue
            paths.add(f"{base}{chain}")
    return paths, unresolved


def schema_node(schema, path):
    """The schema node a dotted values path names, or None when untyped."""
    node = schema
    for part in path.split("."):
        if not isinstance(node, dict):
            return None
        properties = node.get("properties") or {}
        if part in properties:
            node = properties[part]
            continue
        extra = node.get("additionalProperties")
        if isinstance(extra, dict):
            node = extra
            continue
        return None
    return node


def admits_string(node):
    """Whether a schema node accepts the string half ("true" / "false").

    An untyped node accepts it (nothing refuses it). A typed node accepts
    it only when "string" is one of its types — and, when it carries an
    enum, only when the enum holds a string member.
    """
    if not isinstance(node, dict):
        return True
    declared = node.get("type")
    if declared is not None:
        types = declared if isinstance(declared, list) else [declared]
        if "string" not in types:
            return False
    enum = node.get("enum")
    if isinstance(enum, list) and not any(isinstance(item, str) for item in enum):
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
    served, unresolved = served_bool_knobs(templates_dir)
    narrowed = []
    for knob in sorted(served):
        node = schema_node(schema, knob)
        if not admits_string(node):
            narrowed.append((knob, node.get("type") if isinstance(node, dict) else None))

    if unresolved:
        print("boolEnvValue call sites whose values path could not be resolved:")
        for site in unresolved:
            print(f"  - {site}")
    if narrowed:
        print("boolEnvValue-served knobs whose schema type refuses the string half:")
        for knob, declared in narrowed:
            print(f"  - {knob} (type: {declared})")

    if missing or extra or unresolved or narrowed:
        print(
            f"\n{len(missing)} missing, {len(extra)} stale, {len(unresolved)} unresolved, "
            f"{len(narrowed)} narrowed — Helm aborts the render\non a wrongly-typed "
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
        f"({len(served)} knobs)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
