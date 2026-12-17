#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for the values/schema booleans gate (main()).

The gate answers TWO questions about the same chart:

  1. does values.schema.json type every boolean leaf of values.yaml (the
     protection against Helm's strict `not`/`and`/`ternary`)? and
  2. does the schema still admit the STRING half on every knob the
     `boolEnvValue` helper serves?

The second question is the class contract the widened `["boolean",
"string"]` types exist for (#2433): the helper maps a values entry onto
the string a service reads, so a knob it serves must accept the quoted
"true" / "false" spelling the compose parity uses. A schema typed
`"boolean"` alone refuses that spelling at render time, and the operator
gets a message naming a template instead of their value.

The served knobs are DISCOVERED from the templates, not listed by hand:
a hand-written list drifts the moment a template binds a new root, and a
knob the gate does not know about is a knob the gate does not protect.
Every test below builds a small chart whose templates bind their roots
in the shapes the real chart uses (a direct `.Values` chain, a chain of
another variable, and an `index` call) and asserts the gate's own exit
code and its own words.
"""

import io
import json
import subprocess
import sys
import tarfile
from pathlib import Path

import pytest
import yaml

SCRIPT = Path(__file__).with_name("values-schema-bools-check.py")

TEMPLATE = """\
{{- $data := .Values.data | default dict -}}
{{- $keycloak := $data.keycloak | default dict -}}
{{- $opea := .Values.opea | default dict -}}
{{- $opeaRetriever := index $opea "retriever" | default dict -}}
env:
  verifyEmail: {{ include "genieai-umbrella.boolEnvValue" (dict "value" $keycloak.verifyEmail "default" true) | quote }}
  routeEnabled: {{ include "genieai-umbrella.boolEnvValue" (dict "value" $opeaRetriever.retrieverRouteEnabled "default" true) | quote }}
"""

VALUES = {
    "data": {"keycloak": {"verifyEmail": True}},
    "opea": {"retriever": {"retrieverRouteEnabled": True}},
}


def _schema(types, enums=None):
    """A schema with the two served knobs, typed as asked."""
    schema = {
        "type": "object",
        "properties": {
            "data": {
                "type": "object",
                "properties": {
                    "keycloak": {
                        "type": "object",
                        "properties": {
                            "verifyEmail": {"type": types[0]},
                        },
                    }
                },
            },
            "opea": {
                "type": "object",
                "properties": {
                    "retriever": {
                        "type": "object",
                        "properties": {
                            "retrieverRouteEnabled": {"type": types[1]},
                        },
                    }
                },
            },
        },
    }
    for path, allowed in (enums or {}).items():
        node = schema
        parts = path.split(".")
        for part in parts[:-1]:
            node = node["properties"][part]
        node["properties"][parts[-1]]["enum"] = allowed
    return schema


def _chart(tmp_path, types, template=TEMPLATE, enums=None):
    """A chart whose two served knobs carry the given schema types."""
    chart = tmp_path / "chart"
    (chart / "templates").mkdir(parents=True)
    (chart / "values.yaml").write_text(yaml.safe_dump(VALUES), encoding="utf-8")
    (chart / "values.schema.json").write_text(
        json.dumps(_schema(types, enums)), encoding="utf-8"
    )
    (chart / "templates" / "service.yaml").write_text(template, encoding="utf-8")
    return chart


def _run(chart):
    """The gate's own verdict: (exit code, its output)."""
    proc = subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            str(chart / "values.yaml"),
            str(chart / "values.schema.json"),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.returncode, proc.stdout.strip()


def test_the_widened_knobs_are_accepted(tmp_path):
    """The shipped shape: the served knobs are typed ["boolean",
    "string"], so both spellings render."""
    code, output = _run(_chart(tmp_path, (["boolean", "string"], ["boolean", "string"])))
    assert code == 0
    assert "admits the string half (2 knobs: 2 typed by the schema" in output


def test_a_served_knob_typed_boolean_only_is_refused(tmp_path):
    """The defect the class contract exists to prevent: a knob the
    helper serves, typed `"boolean"` alone, refuses the quoted "true" /
    "false" at render time — the operator gets a message naming a
    template instead of their value. The gate refuses the schema."""
    code, output = _run(_chart(tmp_path, ("boolean", ["boolean", "string"])))
    assert code == 1
    assert "data.keycloak.verifyEmail" in output
    assert "refuses the string half" in output


def test_a_served_knob_typed_boolean_without_string_is_refused(tmp_path):
    """A type LIST that holds boolean but not string refuses the string
    half exactly as a bare `"boolean"` does — the list spelling is not a
    loophole."""
    code, output = _run(_chart(tmp_path, (["boolean"], ["boolean", "string"])))
    assert code == 1
    assert "data.keycloak.verifyEmail" in output


def test_a_served_knob_the_schema_does_not_type_is_not_reported_as_narrowed(
    tmp_path,
):
    """An untyped knob accepts every spelling, so there is nothing to
    refuse: the gate leaves it alone."""
    chart = _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]))
    schema = json.loads((chart / "values.schema.json").read_text(encoding="utf-8"))
    del schema["properties"]["data"]["properties"]["keycloak"]["properties"][
        "verifyEmail"
    ]
    (chart / "values.schema.json").write_text(json.dumps(schema), encoding="utf-8")
    # The knob is a boolean leaf of values.yaml, so the FIRST half of
    # the gate now reports it as untyped — the string half has nothing
    # to say about it.
    code, output = _run(chart)
    assert code == 1
    assert "data.keycloak.verifyEmail" in output
    assert "refuses the string half" not in output


def test_a_call_site_whose_root_cannot_be_resolved_fails_loudly(tmp_path):
    """A knob the gate cannot name is a knob the gate cannot check. The
    call site binds its root in a shape the resolver does not know, so
    the gate says so instead of passing over it."""
    template = (
        "{{- $weird := printf \"%s\" .Values.data -}}\n"
        'env: {{ include "genieai-umbrella.boolEnvValue" (dict "value" $weird.verifyEmail "default" true) | quote }}\n'
    )
    code, output = _run(
        _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), template)
    )
    assert code == 1
    assert "could not be resolved" in output


def test_a_call_site_in_a_go_comment_is_not_a_served_knob(tmp_path):
    """A helper call named in a comment documents the mechanism; it
    serves nothing. The gate must not read it as a knob it cannot
    check."""
    template = (
        "{{/* include \"genieai-umbrella.boolEnvValue\" (dict \"value\" "
        "$ghost.knob \"default\" true) */}}\n"
        "{{- $data := .Values.data | default dict -}}\n"
        "{{- $keycloak := $data.keycloak | default dict -}}\n"
        'env: {{ include "genieai-umbrella.boolEnvValue" (dict "value" $keycloak.verifyEmail "default" true) | quote }}\n'
    )
    code, output = _run(
        _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), template)
    )
    assert code == 0
    assert "admits the string half (1 knobs: 1 typed by the schema" in output


@pytest.mark.parametrize(
    "types",
    [
        ("boolean", ["boolean", "string"]),
        (["boolean"], ["boolean", "string"]),
        (["boolean", "string"], "boolean"),
    ],
)
def test_a_narrowed_knob_fails_wherever_it_sits(tmp_path, types):
    """Both served knobs are checked: narrowing either one fails."""
    code, output = _run(_chart(tmp_path, types))
    assert code == 1
    assert "refuses the string half" in output


def test_a_call_site_whose_value_is_an_index_call_is_resolved(tmp_path):
    """`(index $x "y")` is a legal Helm spelling of `$x.y`, and Helm
    renders it. The gate resolves it like the resolver resolves it for
    a binding: a scan that refused the spelling would turn a chart Helm
    renders fine into a red pipeline, with no remedy but editing the
    gate."""
    template = (
        "{{- $data := .Values.data | default dict -}}\n"
        "{{- $keycloak := $data.keycloak | default dict -}}\n"
        'env: {{ include "genieai-umbrella.boolEnvValue" (dict "value" '
        '(index $keycloak "verifyEmail") "default" true) | quote }}\n'
    )
    code, output = _run(
        _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), template)
    )
    assert code == 0
    assert "admits the string half (1 knobs" in output


def test_a_call_site_whose_value_is_computed_fails_loudly(tmp_path):
    """A knob the scan cannot name is a knob the scan cannot check. The
    call site computes its value instead of naming a values path, and
    the gate says so instead of passing over the knob behind it."""
    template = (
        "{{- $data := .Values.data | default dict -}}\n"
        "{{- $keycloak := $data.keycloak | default dict -}}\n"
        'env: {{ include "genieai-umbrella.boolEnvValue" (dict "value" '
        '(printf "%s" $keycloak.verifyEmail) "default" true) | quote }}\n'
    )
    code, output = _run(
        _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), template)
    )
    assert code == 1
    assert "cannot name" in output


def test_a_call_site_without_a_dict_fails_loudly(tmp_path):
    """A spelling the scan does not know is still SEEN: the mention
    alone is enough to fail the gate. A call site the scan silently
    skipped would be a knob the gate does not protect."""
    template = (
        "{{- $data := .Values.data | default dict -}}\n"
        "{{- $keycloak := $data.keycloak | default dict -}}\n"
        'env: {{ include "genieai-umbrella.boolEnvValue" $keycloak.verifyEmail }}\n'
    )
    code, output = _run(
        _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), template)
    )
    assert code == 1
    assert "cannot read" in output


def test_a_root_bound_to_the_whole_tree_resolves_to_the_leaf(tmp_path):
    """A root bound to `.Values` itself names the whole tree, and the
    leaf after it is the values path. The gate must not read the
    leading dot as part of the path: such a path matches no schema
    node, and a node that matches nothing looks like an untyped one —
    which would EXEMPT the knob from the rule instead of applying it."""
    template = (
        "{{- $all := .Values -}}\n"
        'env: {{ include "genieai-umbrella.boolEnvValue" (dict "value" '
        '$all.data.keycloak.verifyEmail "default" true) | quote }}\n'
    )
    code, output = _run(_chart(tmp_path, ("boolean", ["boolean", "string"]), template))
    assert code == 1
    assert "data.keycloak.verifyEmail" in output
    assert "refuses the string half" in output


def test_a_rebinding_inside_a_closed_block_does_not_shadow_the_outer_one(tmp_path):
    """A variable declared inside a block is out of scope once that
    block ends — Go resolves the outer binding there. The gate must
    resolve the same one, or it checks a values path the template
    never reads (and exempts the knob that path does not name)."""
    template = (
        "{{- $data := .Values.data | default dict -}}\n"
        "{{- $keycloak := $data.keycloak | default dict -}}\n"
        "{{- if .Values.enabled -}}\n"
        "{{- $keycloak := .Values.other | default dict -}}\n"
        "{{- end -}}\n"
        'env: {{ include "genieai-umbrella.boolEnvValue" (dict "value" '
        '$keycloak.verifyEmail "default" true) | quote }}\n'
    )
    code, output = _run(
        _chart(tmp_path, ("boolean", ["boolean", "string"]), template)
    )
    assert code == 1
    assert "data.keycloak.verifyEmail" in output
    assert "refuses the string half" in output


def test_a_served_knob_the_schema_refuses_outright_is_refused(tmp_path):
    """A path the schema does not type and an ancestor that forbids
    additional properties are DIFFERENT things: Helm accepts any
    spelling where the schema says nothing, and refuses every spelling
    where the schema forbids extra properties. A knob Helm refuses
    admits neither half, so the gate must not certify it."""
    chart = _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]))
    schema = json.loads((chart / "values.schema.json").read_text(encoding="utf-8"))
    keycloak = schema["properties"]["data"]["properties"]["keycloak"]
    del keycloak["properties"]["verifyEmail"]
    keycloak["additionalProperties"] = False
    (chart / "values.schema.json").write_text(json.dumps(schema), encoding="utf-8")
    code, output = _run(chart)
    assert code == 1
    assert "refuses outright" in output
    assert "data.keycloak.verifyEmail" in output


def test_a_served_knob_the_schema_does_not_type_is_not_counted_as_typed(tmp_path):
    """The success line must not count a knob the schema says nothing
    about as VERIFIED: Helm admits any spelling there, but the schema
    did not check it. The knob here is served by a template and is not
    a boolean leaf of values.yaml at all, so the schema never had to
    type it."""
    template = (
        "{{- $data := .Values.data | default dict -}}\n"
        "{{- $keycloak := $data.keycloak | default dict -}}\n"
        "env:\n"
        '  verifyEmail: {{ include "genieai-umbrella.boolEnvValue" (dict "value" '
        '$keycloak.verifyEmail "default" true) | quote }}\n'
        '  smtpEnabled: {{ include "genieai-umbrella.boolEnvValue" (dict "value" '
        '$keycloak.smtpEnabled "default" true) | quote }}\n'
    )
    code, output = _run(
        _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), template)
    )
    assert code == 0
    assert "admits the string half (2 knobs: 1 typed by the schema" in output


def test_a_call_site_whose_arguments_hold_a_closing_parenthesis_is_read(tmp_path):
    """A quoted argument may hold a closing parenthesis: `dict "note"
    "a) b" "value" $root.leaf` renders fine under Helm. A scan that
    stopped at the first `)` read a truncated expression and refused a
    spelling Helm renders fine."""
    template = (
        "{{- $data := .Values.data | default dict -}}\n"
        "{{- $keycloak := $data.keycloak | default dict -}}\n"
        'env: {{ include "genieai-umbrella.boolEnvValue" (dict "note" "a) b" '
        '"value" $keycloak.verifyEmail "default" true) | quote }}\n'
    )
    code, output = _run(
        _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), template)
    )
    assert code == 0
    assert "admits the string half (1 knobs" in output


def test_a_call_site_whose_argument_is_a_raw_string_is_read(tmp_path):
    """Go has two string forms, and a backtick string is a legal Helm
    spelling: `dict "value" $root.leaf "note" `x)`` renders fine. A scan
    that only knew the quoted form would read the `)` inside it as the
    call's end."""
    template = (
        "{{- $data := .Values.data | default dict -}}\n"
        "{{- $keycloak := $data.keycloak | default dict -}}\n"
        'env: {{ include "genieai-umbrella.boolEnvValue" (dict "value" '
        '$keycloak.verifyEmail "note" `x)` "default" true) | quote }}\n'
    )
    code, output = _run(
        _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), template)
    )
    assert code == 0
    assert "admits the string half (1 knobs" in output


def test_a_call_site_whose_value_indexes_a_dict_fails_loudly(tmp_path):
    """`(index $x (dict "k" "v"))` indexes with a MAP, and Helm rejects it
    ("value has type map[string]interface {}; should be string"). The
    gate must not map it to a values path and pass: it cannot name it,
    and it says so."""
    template = (
        "{{- $data := .Values.data | default dict -}}\n"
        "{{- $keycloak := $data.keycloak | default dict -}}\n"
        'env: {{ include "genieai-umbrella.boolEnvValue" (dict "value" '
        '(index $keycloak (dict "k" "verifyEmail")) "default" true) | quote }}\n'
    )
    code, output = _run(
        _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), template)
    )
    assert code == 1
    assert "cannot name" in output


def test_a_served_knob_typed_through_a_reference_to_a_boolean_is_refused(tmp_path):
    """Helm resolves a `$ref` before it validates, so a knob typed
    through a reference to a boolean-only definition refuses the quoted
    spelling exactly as a directly typed one does."""
    chart = _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]))
    schema = json.loads((chart / "values.schema.json").read_text(encoding="utf-8"))
    schema["definitions"] = {"flag": {"type": "boolean"}}
    schema["properties"]["data"]["properties"]["keycloak"]["properties"][
        "verifyEmail"
    ] = {"$ref": "#/definitions/flag"}
    (chart / "values.schema.json").write_text(json.dumps(schema), encoding="utf-8")
    code, output = _run(chart)
    assert code == 1
    assert "data.keycloak.verifyEmail" in output
    assert "refuses the string half" in output


def test_a_served_knob_the_schema_only_describes_is_not_counted_as_typed(tmp_path):
    """A node that carries only a description says nothing about the
    value it holds: Helm accepts any spelling there, so the knob is
    admitted — but the schema did not type it, and the count must not
    claim it did."""
    template = (
        "{{- $data := .Values.data | default dict -}}\n"
        "{{- $keycloak := $data.keycloak | default dict -}}\n"
        "env:\n"
        '  verifyEmail: {{ include "genieai-umbrella.boolEnvValue" (dict "value" '
        '$keycloak.verifyEmail "default" true) | quote }}\n'
        '  smtpEnabled: {{ include "genieai-umbrella.boolEnvValue" (dict "value" '
        '$keycloak.smtpEnabled "default" true) | quote }}\n'
    )
    chart = _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), template)
    schema = json.loads((chart / "values.schema.json").read_text(encoding="utf-8"))
    schema["properties"]["data"]["properties"]["keycloak"]["properties"][
        "smtpEnabled"
    ] = {"description": "whether the smtp relay is on"}
    (chart / "values.schema.json").write_text(json.dumps(schema), encoding="utf-8")
    code, output = _run(chart)
    assert code == 0
    assert "admits the string half (2 knobs: 1 typed by the schema" in output


def test_a_served_knob_whose_enum_refuses_the_spelling_is_refused(tmp_path):
    """An enum is the tighter constraint of the two: a node typed
    "string" whose enum holds other strings still refuses the quoted
    "true" / "false" the helper produces, so the gate refuses it too."""
    code, output = _run(
        _chart(
            tmp_path,
            (["boolean", "string"], ["boolean", "string"]),
            enums={"data.keycloak.verifyEmail": ["enabled", "disabled"]},
        )
    )
    assert code == 1
    assert "data.keycloak.verifyEmail" in output
    assert "refuses the string half" in output


def test_a_rebinding_inside_a_nested_block_does_not_shadow_the_outer_one(tmp_path):
    """A declaration's scope is the block it was DECLARED in — the
    innermost enclosing one. A rebinding inside a NESTED block goes out
    of scope at that block's `{{end}}`, and Go resolves the outer
    binding after it. The gate must resolve the same one: the shadowed
    path names a different knob, and a knob the gate checks by mistake
    is a knob it does not protect."""
    template = (
        "{{- $data := .Values.data | default dict -}}\n"
        "{{- $keycloak := $data.keycloak | default dict -}}\n"
        "{{- if .Values.enabled -}}\n"
        "{{- if .Values.other -}}\n"
        "{{- $keycloak := .Values.other | default dict -}}\n"
        "{{- end -}}\n"
        'env: {{ include "genieai-umbrella.boolEnvValue" (dict "value" '
        '$keycloak.verifyEmail "default" true) | quote }}\n'
        "{{- end -}}\n"
    )
    code, output = _run(
        _chart(tmp_path, ("boolean", ["boolean", "string"]), template)
    )
    assert code == 1
    assert "data.keycloak.verifyEmail" in output
    assert "refuses the string half" in output


def test_a_served_knob_whose_enum_is_capitalised_is_refused(tmp_path):
    """Helm's enum matching is case-sensitive: an enum of
    ["True","False"] refuses the quoted "true" the helper produces,
    while the gate's case-insensitive match let it through."""
    code, output = _run(
        _chart(
            tmp_path,
            (["boolean", "string"], ["boolean", "string"]),
            enums={"data.keycloak.verifyEmail": ["True", "False"]},
        )
    )
    assert code == 1
    assert "data.keycloak.verifyEmail" in output
    assert "refuses the string half" in output


def test_a_helper_defined_across_lines_is_not_a_call_site(tmp_path):
    """A `define` whose name sits on the next line is still a
    definition — reading it as a call site would fail the gate on a
    legal spelling."""
    template = (
        "{{- define\n"
        '  "genieai-umbrella.boolEnvValue" -}}\n'
        "{{- end -}}\n"
        "{{- $data := .Values.data | default dict -}}\n"
        "{{- $keycloak := $data.keycloak | default dict -}}\n"
        'env: {{ include "genieai-umbrella.boolEnvValue" (dict "value" '
        '$keycloak.verifyEmail "default" true) | quote }}\n'
    )
    code, output = _run(
        _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), template)
    )
    assert code == 0
    assert "admits the string half (1 knobs: 1 typed by the schema" in output


# A library dependency renders INTO the parent's output, and Helm
# compiles the parent and its local dependencies into ONE template
# namespace — a helper the umbrella defines is callable from a
# dependency's templates, and such a helper reads the PARENT's values,
# the ones this gate's schema types. A call site on that side is as
# much a served knob as one in the umbrella's own templates.

COMMON_HELPER = """\
{{- define "genieai-common.probe" -}}
{{- $data := .Values.data | default dict -}}
{{- $keycloak := $data.keycloak | default dict -}}
env: {{ include "genieai-umbrella.boolEnvValue" (dict "value" $keycloak.verifyEmail "default" true) }}
{{- end -}}
"""

UNREADABLE_HELPER = (
    '{{- define "genieai-common.probe" -}}\n'
    'env: {{ include "genieai-umbrella.boolEnvValue" $mystery }}\n'
    "{{- end -}}\n"
)

DEPENDENCY_MANIFEST = (
    "apiVersion: v2\n"
    "name: umbrella\n"
    "version: 0.0.0\n"
    "dependencies:\n"
    "  - name: genieai-common\n"
    "    repository: file://../genieai-common\n"
    "    version: 0.1.0\n"
)


def _chart_with_dependency(
    tmp_path,
    types,
    common_helper=COMMON_HELPER,
    manifest=DEPENDENCY_MANIFEST,
    template=TEMPLATE,
):
    """A chart plus a `file://` library sibling whose helper serves one
    of the same knobs. `common_helper=None` leaves the sibling without
    templates (the cargo-chart shape); `template=""` empties the
    umbrella's own templates so only the sibling serves a knob."""
    chart = _chart(tmp_path, types, template)
    (chart / "Chart.yaml").write_text(manifest, encoding="utf-8")
    common = tmp_path / "genieai-common" / "templates"
    common.mkdir(parents=True)
    if common_helper is not None:
        (common / "_helpers.tpl").write_text(common_helper, encoding="utf-8")
    return chart


def test_a_knob_served_from_a_local_dependency_is_checked(tmp_path):
    """The library chart's templates render into the umbrella's output,
    and a helper there reads the umbrella's values. A knob served from
    that side must be checked against the umbrella's schema exactly as
    if the umbrella's own templates served it — the class contract is
    chart-wide, not half the tree."""
    code, output = _run(
        _chart_with_dependency(
            tmp_path, ("boolean", ["boolean", "string"]), template=""
        )
    )
    assert code == 1
    assert "data.keycloak.verifyEmail" in output
    assert "refuses the string half" in output


def test_a_local_dependency_call_site_the_scan_cannot_read_fails_loudly(
    tmp_path,
):
    """A call site the scan cannot read fails wherever it sits. The
    message names the dependency's file, so the report points at the
    right chart."""
    code, output = _run(
        _chart_with_dependency(
            tmp_path, (["boolean", "string"], ["boolean", "string"]),
            UNREADABLE_HELPER,
        )
    )
    assert code == 1
    assert "genieai-common/_helpers.tpl" in output
    assert "cannot read" in output


REGISTRY_MANIFEST = (
    "apiVersion: v2\n"
    "name: umbrella\n"
    "version: 0.0.0\n"
    "dependencies:\n"
    "  - name: foreign\n"
    "    repository: oci://registry.example/foreign\n"
    "    version: 1.0.0\n"
)


def _chart_with_vendored_dependency(
    tmp_path, types, vendored_helper, template=""
):
    """A chart plus a registry dependency's UNPACKED tree — the
    `<chart>/charts/<name>/templates` directory of a committed or
    hand-unpacked side. (`helm dependency build` itself unpacks
    nothing; its artifact is the tarball, which
    `_chart_with_built_dependency` shapes.)"""
    chart = _chart(tmp_path, types, template)
    (chart / "Chart.yaml").write_text(REGISTRY_MANIFEST, encoding="utf-8")
    vendored = chart / "charts" / "foreign" / "templates"
    vendored.mkdir(parents=True)
    if vendored_helper is not None:
        (vendored / "_helpers.tpl").write_text(vendored_helper, encoding="utf-8")
    return chart


def test_a_registry_dependency_is_named_but_not_scanned(tmp_path):
    """A registry dependency shares Helm's one template namespace and
    could call the helper too, but a checkout that has not built its
    dependencies carries no vendored tree to read. The bound is a
    printed fact: the gate is green over zero served knobs AND names
    the dependency it did not check — a coverage bound that disappears
    silently is a bound nobody knows about."""
    chart = _chart_with_dependency(
        tmp_path,
        (["boolean", "string"], ["boolean", "string"]),
        None,
        REGISTRY_MANIFEST,
        template="",
    )
    # No `charts/foreign/` inside the chart: the dependencies were never
    # built. A `file://`-style sibling next to the chart is NOT the
    # vendored side and must stay unread — only the built tree inside
    # the chart is what Helm compiles.
    (tmp_path / "foreign" / "templates").mkdir(parents=True)
    (tmp_path / "foreign" / "templates" / "foreign.yaml").write_text(
        COMMON_HELPER, encoding="utf-8"
    )
    code, output = _run(chart)
    assert code == 0
    assert "admits the string half (0 knobs" in output
    assert "not scanned (oci://registry.example/foreign): foreign" in output


def test_a_knob_served_from_a_vendored_registry_dependency_is_checked(tmp_path):
    """A registry dependency's vendored tree is what Helm compiles into
    the namespace, so a helper call there serves a knob of the parent's
    schema exactly as a local dependency's does. The gate must check
    it: a narrowing schema on the vendored-served knob fails, exactly
    as it would for an umbrella-served one."""
    code, output = _run(
        _chart_with_vendored_dependency(
            tmp_path, ("boolean", ["boolean", "string"]), COMMON_HELPER
        )
    )
    assert code == 1
    assert "data.keycloak.verifyEmail" in output
    assert "refuses the string half" in output


def test_a_knob_served_from_a_vendored_registry_dependency_is_counted(tmp_path):
    """Wide-typed, the vendored-served knob is admitted AND counted:
    the success line must not pretend the side was never scanned."""
    code, output = _run(
        _chart_with_vendored_dependency(
            tmp_path, (["boolean", "string"], ["boolean", "string"]), COMMON_HELPER
        )
    )
    assert code == 0
    assert "admits the string half (1 knobs: 1 typed by the schema" in output


def test_a_vendored_registry_dependency_call_site_the_scan_cannot_read_fails_loudly(
    tmp_path,
):
    """A call site the scan cannot read fails wherever it sits — the
    vendored side included. The message names the dependency's file, so
    the report points at the right chart."""
    code, output = _run(
        _chart_with_vendored_dependency(
            tmp_path, (["boolean", "string"], ["boolean", "string"]), UNREADABLE_HELPER
        )
    )
    assert code == 1
    assert "foreign/_helpers.tpl" in output
    assert "cannot read" in output


def _pack_tarball(dest, members):
    """A dependency tarball as `helm package` leaves it: gzip, one
    member per (path, text) given."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for name, text in members.items():
            data = text.encode("utf-8") if isinstance(text, str) else text
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    dest.write_bytes(buf.getvalue())


def _chart_with_built_dependency(tmp_path, types, helper, top=None):
    """A chart plus a BUILT registry dependency — the tarball
    `helm dependency build` leaves in `<chart>/charts/`, whose members
    sit under the chart name the tarball was packaged with (that
    tarball IS what Helm compiles into the namespace; `helm dependency
    build` does not unpack anything). `top` renames the packaged chart,
    to prove the tarball is matched by its content, not its filename."""
    chart = _chart(tmp_path, types, template="")
    (chart / "Chart.yaml").write_text(REGISTRY_MANIFEST, encoding="utf-8")
    packaged = top or "foreign"
    members = {
        f"{packaged}/Chart.yaml": f"apiVersion: v2\nname: {packaged}\nversion: 1.0.0\n"
    }
    if helper is not None:
        members[f"{packaged}/templates/_helpers.tpl"] = helper
    (chart / "charts").mkdir()
    _pack_tarball(chart / "charts" / "foreign-1.0.0.tgz", members)
    return chart


def test_a_knob_served_from_a_built_dependency_tarball_is_checked(tmp_path):
    """`helm dependency build` leaves the dependency as a tarball and
    unpacks NOTHING — the tarball is exactly what Helm compiles into
    the namespace. A helper call inside it serves a knob of the
    parent's schema exactly as a local dependency's does, and the gate
    must check it there too: the scan reading only unpacked directories
    would be dead code in every job that builds the dependencies."""
    code, output = _run(
        _chart_with_built_dependency(
            tmp_path, ("boolean", ["boolean", "string"]), COMMON_HELPER
        )
    )
    assert code == 1
    assert "data.keycloak.verifyEmail" in output
    assert "refuses the string half" in output


def test_a_knob_served_from_a_built_dependency_tarball_is_counted(tmp_path):
    """Wide-typed, the tarball-served knob is admitted AND counted: the
    success line must not pretend the side was never scanned."""
    code, output = _run(
        _chart_with_built_dependency(
            tmp_path, (["boolean", "string"], ["boolean", "string"]), COMMON_HELPER
        )
    )
    assert code == 0
    assert "admits the string half (1 knobs: 1 typed by the schema" in output


def test_a_built_dependency_tarball_call_site_the_scan_cannot_read_fails_loudly(
    tmp_path,
):
    """A call site the scan cannot read fails wherever it sits — inside
    a built tarball included. The message names the dependency's file,
    so the report points at the right chart."""
    code, output = _run(
        _chart_with_built_dependency(
            tmp_path, (["boolean", "string"], ["boolean", "string"]), UNREADABLE_HELPER
        )
    )
    assert code == 1
    assert "foreign/_helpers.tpl" in output
    assert "cannot read" in output


def test_a_tarball_packaged_under_another_chart_name_is_named_not_scanned(tmp_path):
    """A tarball is matched by its CONTENT (the packaged chart's name),
    not by its filename: a package of some other chart must not be read
    as the dependency's side. Unmatched, the dependency is named as
    skipped — the honest report of a side the gate cannot read."""
    code, output = _run(
        _chart_with_built_dependency(
            tmp_path,
            (["boolean", "string"], ["boolean", "string"]),
            COMMON_HELPER,
            top="renamed-foreign",
        )
    )
    assert code == 0
    assert "admits the string half (0 knobs" in output
    assert "not scanned (oci://registry.example/foreign): foreign" in output


def test_a_built_dependency_tarball_without_templates_is_not_skipped(tmp_path):
    """A cargo chart pulled from a registry builds to a tarball with no
    `templates/` members — a side that was FOUND and carries no call
    sites, not a side the gate could not read. Nothing is reported:
    'not scanned' is reserved for dependencies that were never built."""
    code, output = _run(
        _chart_with_built_dependency(
            tmp_path, (["boolean", "string"], ["boolean", "string"]), None
        )
    )
    assert code == 0
    assert "admits the string half (0 knobs" in output
    assert "not scanned" not in output


def test_a_corrupt_dependency_tarball_fails_in_the_gate_s_own_words(tmp_path):
    """A partial download (interrupted fetch, hand-copied file) is not a
    gate crash: a bare traceback in the CI log diagnoses nothing. The
    gate converts the unreadable tarball to its own words, like it does
    for an unreadable manifest."""
    chart = _chart_with_built_dependency(
        tmp_path, (["boolean", "string"], ["boolean", "string"]), COMMON_HELPER
    )
    (chart / "charts" / "foreign-1.0.0.tgz").write_bytes(b"not a tarball at all")
    code, output = _run(chart)
    assert code == 1
    assert "cannot read" in output
    assert "foreign-1.0.0.tgz" in output
    assert "Traceback" not in output


def test_a_non_template_member_in_a_tarball_is_not_a_call_site(tmp_path):
    """The directory scanner reads only `.yaml` / `.yml` / `.tpl` files;
    the tarball scanner must apply the same filter, or one chart flips
    verdicts between its source checkout (green) and its built tarball
    (red) — the packaging form deciding the gate's answer."""
    chart = _chart_with_built_dependency(
        tmp_path, (["boolean", "string"], ["boolean", "string"]), None
    )
    _pack_tarball(
        chart / "charts" / "foreign-1.0.0.tgz",
        {
            "foreign/templates/README.md": COMMON_HELPER,
            "foreign/Chart.yaml": "apiVersion: v2\nname: foreign\nversion: 1.0.0\n",
        },
    )
    code, output = _run(chart)
    assert code == 0
    assert "admits the string half (0 knobs" in output


def test_an_unpacked_registry_cargo_chart_is_not_named_as_unread(tmp_path):
    """An unpacked registry dependency with no `templates/` directory is
    a side that was FOUND and is empty — the cargo shape every other arm
    of discovery honors. Naming it as never built would print a bound
    the tree on disk disproves."""
    chart = _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), "")
    (chart / "Chart.yaml").write_text(REGISTRY_MANIFEST, encoding="utf-8")
    (chart / "charts" / "foreign" / "files").mkdir(parents=True)
    (chart / "charts" / "foreign" / "files" / "placeholder.txt").write_text(
        "cargo", encoding="utf-8"
    )
    code, output = _run(chart)
    assert code == 0
    assert "admits the string half (0 knobs" in output
    assert "not scanned" not in output


def test_a_tarball_with_a_dot_slash_top_level_is_still_matched(tmp_path):
    """A tarball packaged with a `./` top-level entry carries members
    named `./foreign/templates/...` — and Helm compiles that tarball
    fine (Go's archive reader strips the entry). The gate must read the
    same side Helm renders, not report a scannable side as never
    built."""
    chart = _chart(tmp_path, ("boolean", ["boolean", "string"]), "")
    (chart / "Chart.yaml").write_text(REGISTRY_MANIFEST, encoding="utf-8")
    (chart / "charts").mkdir()
    _pack_tarball(
        chart / "charts" / "foreign-1.0.0.tgz",
        {
            "./foreign/Chart.yaml": b"apiVersion: v2\nname: foreign\nversion: 1.0.0\n",
            "./foreign/templates/_helpers.tpl": COMMON_HELPER,
        },
    )
    code, output = _run(chart)
    assert code == 1
    assert "data.keycloak.verifyEmail" in output
    assert "refuses the string half" in output


def test_a_missing_dependency_manifest_leaves_the_gate_standalone(tmp_path):
    """No `Chart.yaml` — a bare values/schema pair the gate is pointed
    at — means no dependencies are declared, so the umbrella's own
    templates are the whole contract. A library sibling that happens to
    sit next to the chart is not scanned, because nothing declares it."""
    chart = _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), "")
    (tmp_path / "genieai-common" / "templates").mkdir(parents=True)
    (tmp_path / "genieai-common" / "templates" / "_helpers.tpl").write_text(
        COMMON_HELPER, encoding="utf-8"
    )
    code, output = _run(chart)
    assert code == 0
    assert "admits the string half (0 knobs" in output


def test_a_dependency_without_a_templates_directory_is_skipped(tmp_path):
    """A local dependency can be a cargo chart — it carries files the
    umbrella renders, not templates of its own. No `templates/`
    directory, no call sites, nothing to scan — and not a skipped side
    either, so nothing is reported."""
    cargo_manifest = (
        "apiVersion: v2\n"
        "name: umbrella\n"
        "version: 0.0.0\n"
        "dependencies:\n"
        "  - name: genieai-assets\n"
        "    repository: file://../genieai-assets\n"
        "    version: 0.1.0\n"
    )
    chart = _chart_with_dependency(
        tmp_path,
        (["boolean", "string"], ["boolean", "string"]),
        None,
        cargo_manifest,
        template="",
    )
    (tmp_path / "genieai-assets" / "files").mkdir(parents=True)
    (tmp_path / "genieai-assets" / "files" / "placeholder.txt").write_text(
        "cargo", encoding="utf-8"
    )
    code, output = _run(chart)
    assert code == 0
    assert "admits the string half (0 knobs" in output
    assert "not scanned" not in output


def test_a_declared_local_dependency_missing_from_disk_fails_loudly(tmp_path):
    """A side the manifest names and the disk does not carry is a side
    the gate would silently not check. The declared-but-missing sibling
    fails the gate instead of shrinking it to the umbrella's half."""
    chart = _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), "")
    (chart / "Chart.yaml").write_text(DEPENDENCY_MANIFEST, encoding="utf-8")
    # No genieai-common sibling is created: the manifest names a side
    # the checkout does not carry.
    code, output = _run(chart)
    assert code == 1
    assert "genieai-common" in output
    assert "missing" in output


def test_a_malformed_dependency_entry_fails_loudly(tmp_path):
    """A dependency entry that is not a mapping (`dependencies: [name]`,
    a name-only shorthand) would crash the scan with a bare
    AttributeError; the gate reports it in its own words instead."""
    chart = _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), "")
    (chart / "Chart.yaml").write_text(
        "apiVersion: v2\nname: umbrella\nversion: 0.0.0\ndependencies:\n  - genieai-common\n",
        encoding="utf-8",
    )
    code, output = _run(chart)
    assert code == 1
    assert "malformed dependency entry" in output


def test_an_unreadable_dependency_manifest_fails_loudly(tmp_path):
    """A `Chart.yaml` the gate cannot parse leaves the dependency list
    unknown — a dependency the gate cannot see is a side it does not
    check, so the gate says so instead of passing over it."""
    chart = _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), "")
    (chart / "Chart.yaml").write_text("dependencies: [oops\n", encoding="utf-8")
    code, output = _run(chart)
    assert code == 1
    assert "cannot read" in output
    assert "Chart.yaml" in output


def test_a_backtick_spelled_binding_fails_loudly(tmp_path):
    """A Go raw string is a legal spelling of the helper's name, and it
    carries no quote for the mention to anchor on. The widened mention
    reads the backtick too, so the variable-named call the scan cannot
    follow still fails loudly instead of passing over the knob."""
    template = (
        "{{- $h := `genieai-umbrella.boolEnvValue` -}}\n"
        "{{- $data := .Values.data | default dict -}}\n"
        "{{- $keycloak := $data.keycloak | default dict -}}\n"
        'env: {{ include $h (dict "value" $keycloak.verifyEmail "default" true) | quote }}\n'
    )
    code, output = _run(
        _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), template)
    )
    assert code == 1
    assert "cannot read" in output


def test_a_backtick_spelled_include_name_is_served(tmp_path):
    """An `include` whose name is a raw string names the helper as
    directly as a quoted one does. The gate reads the call site and
    checks the knob it serves — typed wide, the chart is green with the
    knob counted."""
    template = (
        "{{- $data := .Values.data | default dict -}}\n"
        "{{- $keycloak := $data.keycloak | default dict -}}\n"
        "env: {{ include `genieai-umbrella.boolEnvValue` "
        '(dict "value" $keycloak.verifyEmail "default" true) | quote }}\n'
    )
    code, output = _run(
        _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), template)
    )
    assert code == 0
    assert "admits the string half (1 knobs: 1 typed by the schema" in output


def test_a_manifest_that_is_not_a_mapping_fails_loudly(tmp_path):
    """A `Chart.yaml` whose document is a YAML list (or scalar) parses
    fine and then has no `dependencies` to read — the gate reports it
    in its own words instead of crashing with a bare AttributeError."""
    chart = _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), "")
    (chart / "Chart.yaml").write_text("- just\n- a\n- list\n", encoding="utf-8")
    code, output = _run(chart)
    assert code == 1
    assert "not a mapping" in output


def test_a_nameless_local_dependency_is_labelled_by_its_directory(tmp_path):
    """A `file://` dependency without a `name` is labelled by its
    directory, so a message about its call sites points at a file a
    human can find."""
    nameless_manifest = (
        "apiVersion: v2\n"
        "name: umbrella\n"
        "version: 0.0.0\n"
        "dependencies:\n"
        "  - repository: file://../genieai-common\n"
        "    version: 0.1.0\n"
    )
    unreadable = UNREADABLE_HELPER
    code, output = _run(
        _chart_with_dependency(
            tmp_path, (["boolean", "string"], ["boolean", "string"]), unreadable,
            nameless_manifest,
        )
    )
    assert code == 1
    assert "genieai-common/_helpers.tpl" in output


def _chart_with_tarballs(tmp_path, tarballs, pinned_version):
    """A chart whose registry dependency sits in `charts/` as SEVERAL
    same-name tarballs: a list of (filename, packaged_version, helper)
    triples. `pinned_version` is what the manifest (and the lock, when
    one is written) declares."""
    chart = _chart(tmp_path, (["boolean", "string"], ["boolean", "string"]), "")
    (chart / "Chart.yaml").write_text(
        REGISTRY_MANIFEST.replace("version: 1.0.0", f"version: {pinned_version}"),
        encoding="utf-8",
    )
    (chart / "charts").mkdir()
    for filename, packaged, helper in tarballs:
        members = {
            f"foreign/Chart.yaml": f"apiVersion: v2\nname: foreign\nversion: {packaged}\n"
        }
        if helper is not None:
            members["foreign/templates/_helpers.tpl"] = helper
        _pack_tarball(chart / "charts" / filename, members)
    return chart


def test_the_pinned_tarball_is_scanned_when_a_stale_one_sits_beside_it(tmp_path):
    """Two same-name tarballs: the stale one sorts first lexicographically.
    The side the gate scans must be the one the declared version names, not
    the one the filename sort names — a stale package deciding the verdict
    would judge templates the pinned install does not compile. The stale
    tarball here carries a helper the scan cannot read, so yesterday's
    first-match fails the gate on the WRONG side; the fix scans the pinned
    side clean and names the stale one."""
    chart = _chart_with_tarballs(
        tmp_path,
        [
            ("foreign-0.9.0.tgz", "0.9.0", UNREADABLE_HELPER),
            ("foreign-1.0.0.tgz", "1.0.0", COMMON_HELPER),
        ],
        "1.0.0",
    )
    code, output = _run(chart)
    assert code == 0, output
    assert "cannot read" not in output
    assert "0.9.0" in output


def test_tarball_selection_is_not_lexicographic(tmp_path):
    """Multi-digit versions sort before single-digit ones
    (`foreign-10.0.0.tgz` before `foreign-9.0.0.tgz`): the declared version,
    not the sort order, must pick the scanned side."""
    chart = _chart_with_tarballs(
        tmp_path,
        [
            ("foreign-10.0.0.tgz", "10.0.0", UNREADABLE_HELPER),
            ("foreign-9.0.0.tgz", "9.0.0", COMMON_HELPER),
        ],
        "9.0.0",
    )
    code, output = _run(chart)
    assert code == 0, output
    assert "cannot read" not in output
    assert "10.0.0" in output


def test_every_same_name_tarball_outside_the_pin_is_named(tmp_path):
    """Both same-name tarballs miss the pin: neither is scanned, and the
    report names each one WITH its packaged version, so the mismatch is a
    printed fact instead of a silent first-match."""
    chart = _chart_with_tarballs(
        tmp_path,
        [
            ("foreign-0.9.0.tgz", "0.9.0", COMMON_HELPER),
            ("foreign-1.1.0.tgz", "1.1.0", COMMON_HELPER),
        ],
        "1.0.0",
    )
    code, output = _run(chart)
    assert code == 0
    assert "not scanned (oci://registry.example/foreign): foreign" in output
    assert "0.9.0" in output
    assert "1.1.0" in output


def test_a_stale_sibling_sorting_after_the_pin_is_still_named(tmp_path):
    """The pinned tarball sorts FIRST here (`foreign-1.0.0.tgz` before
    `foreign-2.0.0.tgz`), so the scan target is found before the stale
    sibling is ever reached: naming the siblings cannot stop at the
    first version match — the stale one after the pin is still a
    printed fact."""
    chart = _chart_with_tarballs(
        tmp_path,
        [
            ("foreign-1.0.0.tgz", "1.0.0", COMMON_HELPER),
            ("foreign-2.0.0.tgz", "2.0.0", COMMON_HELPER),
        ],
        "1.0.0",
    )
    code, output = _run(chart)
    assert code == 0, output
    assert "cannot read" not in output
    assert "foreign-2.0.0.tgz packages 2.0.0" in output
    assert "the manifest pins 1.0.0" in output


def test_a_tarball_whose_bytes_read_clean_but_trailer_is_corrupt_fails(tmp_path):
    """The gzip CRC is checked only when a read reaches the stream's end,
    and the member reads stop short of it: junk after the last read member
    flows into the scan unchecked. The gate validates the whole stream, so
    a corrupt tarball fails in the same corrupt-package words as a partial
    download does."""
    chart = _chart_with_built_dependency(
        tmp_path, (["boolean", "string"], ["boolean", "string"]), COMMON_HELPER
    )
    tarball = chart / "charts" / "foreign-1.0.0.tgz"
    raw = bytearray(tarball.read_bytes())
    raw[-3] ^= 0xFF  # inside the gzip trailer (CRC/ISIZE), past every member read
    tarball.write_bytes(bytes(raw))
    code, output = _run(chart)
    assert code == 1
    assert "cannot read" in output
    assert "foreign-1.0.0.tgz" in output
    assert "Traceback" not in output


def test_a_valid_tarball_that_is_not_a_chart_package_is_named_not_crashing(
    tmp_path,
):
    """A tarball the filename names as this chart's package but that
    carries no readable `<name>/Chart.yaml` is a side the gate cannot
    read — it is reported as skipped, in the gate's own words. A bare
    TypeError from the scan (the package's manifest member missing) is
    the crash the no-traceback contract exists against."""
    chart = _chart_with_built_dependency(
        tmp_path, (["boolean", "string"], ["boolean", "string"]), COMMON_HELPER
    )
    _pack_tarball(
        chart / "charts" / "foreign-1.0.0.tgz",
        {"foreign/junk.yaml": "not a chart package\n"},
    )
    code, output = _run(chart)
    assert code == 0, output
    assert "foreign-1.0.0.tgz" in output
    assert "Traceback" not in output


def test_a_tarball_manifest_without_a_name_key_is_still_a_named_side(tmp_path):
    """A packaged Chart.yaml that parses but declares no `name` is not a
    tarball the gate cannot identify by content — the manifest MEMBER
    path still matches the dependency, which is how the scan finds the
    side. The side is scanned (and counted), never silently dropped: a
    tarball that vanishes from the report is a dependency the gate
    stopped checking without saying so."""
    chart = _chart_with_built_dependency(
        tmp_path, (["boolean", "string"], ["boolean", "string"]), COMMON_HELPER
    )
    _pack_tarball(
        chart / "charts" / "foreign-1.0.0.tgz",
        {
            "foreign/Chart.yaml": "description: a manifest with no name key\n",
            "foreign/templates/_helpers.tpl": COMMON_HELPER,
        },
    )
    code, output = _run(chart)
    assert code == 0, output
    assert "admits the string half (1 knobs" in output
    assert "not scanned" not in output
