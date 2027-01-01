#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for the agent knob parity gate (gate (c) of the manifest).

The gate answers ONE question per knob the agent surface reads: does the
RENDER carry the name, with the manifest's default as its value? A knob
the render drops, a value the render drifts from, or a WAIVED knob that
rides the agent surface are all drifts; the gate prints them and exits 1.

Its NO-MATCH exit is the branch an operator meets first when a render is
not the chart's: the gate says what to look at. That branch's advice is
followed literally by the operator, so a knob name the chart no longer
accepts turns the advice into a dead end - the operator sets the key and
the render refuses it ("additional properties 'enabled' not allowed"),
which is the situation the branch exists to unblock. #3315 pinned the
branch: the advice names no knob the chart's values schema refuses, and
the twin asserts the PROPERTY (every dotted name in the message resolves
under the schema), not one dead spelling.

The gate is a hyphenated script, so the tests drive it as the pipeline
does - a subprocess over temp render files - and assert its exit code
and its own words.

The routing (which workload judges which row) is spelled TWICE on
purpose: the gate owns the rule under test, the twin owns an
independent expectation derived from the manifest, and the agreement
test ties the two. A twin whose fixtures were built from the gate's own
routing would inherit whatever that routing does, and a mutant that
narrows the judged set would stay green.
"""

import functools
import importlib.util
import json
import re
import subprocess
import sys
from pathlib import Path

import yaml

SCRIPT = Path(__file__).with_name("agent-knob-parity.py")
REPO_ROOT = Path(__file__).resolve().parents[2]
MANIFEST = REPO_ROOT / "tests/config-validator/parity-manifest.json"
SCHEMA = REPO_ROOT / "charts/genieai-umbrella/values.schema.json"
AGENT_COMPONENT = "agent-service"
RETRIEVAL_COMPONENT = "retrieval-service"


def _load_gate():
    """The gate module, imported for its routing (not re-implemented here)."""
    spec = importlib.util.spec_from_file_location("agent_knob_parity", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


GATE = _load_gate()


def _load_surface():
    """The repo's own template-read scanner (values-surface-check.py)."""
    spec = importlib.util.spec_from_file_location(
        "values_surface_check", SCRIPT.with_name("values-surface-check.py")
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_surface = _load_surface()


@functools.lru_cache(maxsize=1)
def _schema():
    """The chart's values schema, parsed once."""
    return json.loads(SCHEMA.read_text(encoding="utf-8"))


def _judged_rows():
    """(component, name, default) for every row the gate must judge.

    The ORACLE, derived here from the manifest and independently of the
    gate: a fixture built from the gate's own routing inherits whatever
    that routing does, so a mutant that narrows the judged set stays
    green. The agreement with the gate is asserted separately (the twin
    and the gate must judge the same rows) - the rule lives in two
    places on purpose, one as the oracle and one as the thing under
    test."""
    rows = json.loads(MANIFEST.read_text(encoding="utf-8")).get("variables", [])
    out = []
    for row in rows:
        name = row.get("name")
        if not name or row.get("class") or row.get("waived"):
            continue
        consumers = row.get("consumers") or []
        if "agent" in consumers:
            component = AGENT_COMPONENT
        elif "retriever" in consumers:
            component = RETRIEVAL_COMPONENT
        else:
            continue
        out.append((component, name, str(row["default"])))
    return out


def _waived_rows():
    """The manifest rows the gate excuses (named, not a class row)."""
    rows = json.loads(MANIFEST.read_text(encoding="utf-8")).get("variables", [])
    return [r for r in rows if r.get("name") and not r.get("class") and r.get("waived")]


def _fixture_rows(component):
    """The (name, default) pairs the fixture must carry for one workload."""
    return [
        (name, default) for comp, name, default in _judged_rows() if comp == component
    ]


def _workload(name, component, env_rows):
    return {
        "kind": "Deployment",
        "metadata": {"name": name, "labels": {"genieai.io/component": component}},
        "spec": {
            "template": {"spec": {"containers": [{"name": "c", "env": env_rows}]}}
        },
    }


def _env(rows):
    return [{"name": name, "value": value} for name, value in rows]


def _run(tmp_path, docs):
    target = tmp_path / "render.yaml"
    target.write_text(yaml.safe_dump_all(docs))
    return subprocess.run(
        [sys.executable, str(SCRIPT), str(target)],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )


def _clean_render():
    """A render carrying every judged knob at the manifest's default."""
    return [
        _workload(
            "genieai-umbrella-agentservice",
            AGENT_COMPONENT,
            _env(_fixture_rows(AGENT_COMPONENT)),
        ),
        _workload(
            "genieai-umbrella-retrievalservice",
            RETRIEVAL_COMPONENT,
            _env(_fixture_rows(RETRIEVAL_COMPONENT)),
        ),
    ]


def _drop(render, index, name):
    """One env row removed from one workload of a render."""
    env = render[index]["spec"]["template"]["spec"]["containers"][0]["env"]
    render[index]["spec"]["template"]["spec"]["containers"][0]["env"] = [
        row for row in env if row["name"] != name
    ]
    return render


def _set(render, index, name, value):
    for row in render[index]["spec"]["template"]["spec"]["containers"][0]["env"]:
        if row["name"] == name:
            row["value"] = value
    return render


def test_a_clean_render_passes(tmp_path):
    result = _run(tmp_path, _clean_render())
    assert result.returncode == 0, result.stdout + result.stderr
    assert "clean" in result.stdout


def test_the_clean_line_counts_the_waived_rows_the_agent_carries_none_of(tmp_path):
    # The waived rows are counted on the clean line, so the count is part
    # of the verdict: a waived row the agent render carries is a drift,
    # and the count says how many the agent surface is clean of.
    waived = _waived_rows()
    assert waived, "the manifest declares no waived row"
    result = _run(tmp_path, _clean_render())
    assert f"{len(waived)} waived rows absent from the agent" in result.stdout


def test_the_gate_judges_every_row_the_manifest_routes_to_a_workload(tmp_path):
    # The COUNT, not just the verdict: a gate that silently stops judging
    # the retrieval family (a routing mutant) still prints 'clean', and
    # only the count shows that sixteen rows went unjudged. The count is
    # the TOTAL over both workloads (the gate judges one family each),
    # matched on word boundaries so a narrowed count cannot be read as
    # the tail of a wider one.
    expected = len(_judged_rows())
    assert expected > 0
    result = _run(tmp_path, _clean_render())
    assert re.search(rf"\b{expected} read knobs\b", result.stdout)


def test_the_gate_routes_the_same_rows_the_twin_does(tmp_path):
    # The twin's oracle is INDEPENDENT of the gate (it derives the judged
    # set from the manifest on its own), so a narrowed gate routing is
    # caught by the count and the drift tests above; this test pins the
    # other half - that the gate judges exactly the rows the manifest
    # routes, and no other.
    rows = json.loads(MANIFEST.read_text(encoding="utf-8")).get("variables", [])
    gate_rows = [
        (component, name, default)
        for component, name, default, _ in GATE.judged_rows(rows)
    ]
    assert sorted(gate_rows) == sorted(_judged_rows())


def test_a_knob_the_agent_render_drops_is_a_drift(tmp_path):
    render = _drop(_clean_render(), 0, "AGENT_RETRIEVAL_TIMEOUT_SECONDS")
    result = _run(tmp_path, render)
    assert result.returncode == 1
    assert "AGENT_RETRIEVAL_TIMEOUT_SECONDS" in result.stdout


def test_a_knob_the_retrieval_render_drops_is_a_drift(tmp_path):
    # The retrieval half of the contract, negative-tested like the agent
    # half: the gate's routing says these rows belong to the retrieval
    # workload, so their absence there is a drift too.
    render = _drop(_clean_render(), 1, "RETRIEVER_ARANGO_K")
    result = _run(tmp_path, render)
    assert result.returncode == 1
    assert "RETRIEVER_ARANGO_K" in result.stdout


def test_a_retrieval_value_that_drifts_from_the_manifest_is_a_drift(tmp_path):
    render = _set(_clean_render(), 1, "RETRIEVER_ARANGO_K", "10")
    result = _run(tmp_path, render)
    assert result.returncode == 1
    assert "RETRIEVER_ARANGO_K" in result.stdout


def test_an_agent_value_that_drifts_from_the_manifest_is_a_drift(tmp_path):
    render = _set(_clean_render(), 0, "AGENT_RETRIEVAL_TIMEOUT_SECONDS", "30")
    result = _run(tmp_path, render)
    assert result.returncode == 1
    assert "AGENT_RETRIEVAL_TIMEOUT_SECONDS" in result.stdout


def test_a_numerically_equal_default_is_not_a_drift(tmp_path):
    # The gate compares numerically: the chart renders "1", the manifest
    # records "1.0" - the same default, so no drift. A strict string
    # compare would report one.
    render = _set(_clean_render(), 0, "RERANKER_SCORE_TEMPERATURE", "1")
    result = _run(tmp_path, render)
    assert result.returncode == 0, result.stdout + result.stderr


def test_a_waived_knob_riding_the_agent_surface_is_a_drift(tmp_path):
    # A waived row must NOT ride the agent surface: forwarding it would
    # green-wash exactly what the waiver declines.
    docs = _clean_render()
    docs[0]["spec"]["template"]["spec"]["containers"][0]["env"].append(
        {"name": "AGENT_TRANSLATION_MAX_TOKENS", "value": "512"}
    )
    result = _run(tmp_path, docs)
    assert result.returncode == 1
    assert "AGENT_TRANSLATION_MAX_TOKENS" in result.stdout


def _dotted_names(message):
    """The dotted knob-shaped names in a message (agent.enabled, ...)."""
    return set(re.findall(r"\b[a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9]+)+\b", message))


def _knob_names(message):
    """The dotted names in a message that are KNOB names.

    The gate's message carries the chart's component label
    (genieai.io/component=agent-service); that is a label, not a knob,
    and it is excluded - left in, it would satisfy the check on its own
    and say nothing about any knob."""
    return _dotted_names(message) - {"genieai.io"}


def _schema_resolves(schema, path):
    """Does this dotted knob path name a DECLARED property at every level?

    The question is the SCHEMA's: does the chart's values schema declare
    this name? Two answers follow from the shape of the schema, and the
    difference matters:

    - a CLOSED object (additionalProperties: false) that does not name
      the key REFUSES the render outright ("additional properties
      'enabled' not allowed") - the hard dead end #3315 is about: the
      operator sets the key and the chart will not render;
    - an OPEN object ACCEPTS the key silently, and there the CHART
      decides what happens. Verified against the chart: several of its
      open maps ARE consumed - the operator's override maps
      (agent.server.env, agent.webSearch.server.env,
      services.backend.env) carry the operator's rows into the pod's
      env, and the agent.mcpServers map takes entry NAMES the schema
      pattern-constrains (^[a-z][a-z0-9_]*$ - helm refuses a name that
      does not match, "invalid propertyName") while each entry's own
      shape is closed (url, port and podSelector are required) - while
      others are ignored
      (retrieval.* outside retrieval.server is never read). A name under
      an open map may therefore be honoured OR dropped, and the schema
      alone cannot say which.

    So the rule is CONSERVATIVE under an open map: an undeclared name
    there is judged dead even where the chart would have honoured it
    (the override maps). That over-flagging is the price of a rule that
    reads the schema instead of the chart's templates; the closed-object
    case - the one an operator actually hits - is exact."""
    parts = path.split(".")
    node = schema
    for part in parts:
        properties = (node.get("properties") or {}) if isinstance(node, dict) else {}
        if part not in properties:
            return False
        node = properties[part]
    return True


def _dead_knobs(message):
    """The knob names in the message the chart's values schema does not declare."""
    schema = _schema()
    return {name for name in _knob_names(message) if not _schema_resolves(schema, name)}


def _declared_by_hand(schema, path):
    """The same walk, written out by hand.

    An INDEPENDENT second path: it shares no code with the checker
    above, so a checker that went dead cannot hide behind it, and the
    checker's own result is judged against it."""
    parts = path.split(".")
    node = schema
    for part in parts:
        if not isinstance(node, dict) or part not in (node.get("properties") or {}):
            return False
        node = node["properties"][part]
    return True


def test_the_property_check_catches_a_dead_knob(tmp_path):
    # The checker's OWN self-test, and the guard that keeps it honest: a
    # checker whose extraction or whose loop went dead would pass every
    # message vacuously. Here a message that advises the deleted switch is
    # caught, so the check demonstrably fires. The next test catches the
    # same defect under a SECOND name, so that deleting either assertion
    # leaves the other alive.
    dead = "render with the agent tier enabled (agent.enabled=true)"
    assert "agent.enabled" in _knob_names(dead)
    assert _dead_knobs(dead) == {"agent.enabled"}


def test_the_checker_agrees_with_a_hand_written_walk(tmp_path):
    # The second, independent path of the guard: the dead knob is found
    # by a walk written out by hand here, and the checker must agree with
    # it. Deleting the assertion above leaves THIS one, and neutering the
    # checker leaves the disagreement - so neither one alone can be
    # removed to disarm the property.
    schema = _schema()
    dead = "render with the agent tier enabled (agent.enabled=true)"
    by_hand = {
        name for name in _knob_names(dead) if not _declared_by_hand(schema, name)
    }
    assert by_hand == {"agent.enabled"}, "the hand-written walk must find the dead knob"
    assert _dead_knobs(dead) == by_hand, (
        "the checker and the hand-written walk disagree"
    )
    # The walk must also RESOLVE a live knob - a walk that declared every
    # name dead would agree with a checker that did the same.
    assert _declared_by_hand(schema, "agent.webSearch.enabled"), (
        "a live knob must resolve"
    )


def test_the_property_check_catches_a_dead_knob_under_another_name(tmp_path):
    # The second, independent path of the guard above: a dead knob the
    # deleted switch's sibling — a name the chart's closed agent objects
    # refuse just as firmly. Deleting either this assertion or the one
    # above leaves the other alive, so neither alone can be deleted to
    # disarm the check.
    dead = "set agent.server.enabled=true before rendering"
    assert _dead_knobs(dead) == {"agent.server.enabled"}


def test_the_property_check_catches_a_dead_knob_under_an_open_map(tmp_path):
    # The DISCRIMINATING case of the rule - and among THIS suite's
    # messages the only one the two candidate rules disagree on: `agent`
    # and `agent.server` are CLOSED objects, so both rules call
    # `agent.enabled` dead, while `retrieval` is an OPEN map (helm accepts
    # any key under it), so a rule that asks only "does the schema accept
    # this name" would let `retrieval.foo` pass. The chart reads
    # `retrieval.server` and nothing else, so that key is a true dead end
    # - helm accepts it and the chart ignores it. This test is what pins
    # the rule: revert it to accept-semantics and this assertion goes red.
    dead = "set retrieval.foo=true before rendering"
    assert _dead_knobs(dead) == {"retrieval.foo"}
    # The premise that keeps the case DISCRIMINATING, pinned so it cannot
    # die silently: close the `retrieval` object in the schema (tempting -
    # the chart reads only `retrieval.server`) and both candidate rules
    # would call `retrieval.foo` dead, so the rule under test would no
    # longer be pinned by this test at all. A `propertyNames` constraint
    # closes it just as firmly - helm refuses a name outside the pattern
    # or enum ("invalid propertyName") - so that is pinned too: the
    # premise is "helm ACCEPTS retrieval.foo", and both constraints
    # would break it.
    schema = _schema()
    retrieval = schema["properties"]["retrieval"]
    assert retrieval.get("additionalProperties") is not False, (
        "the retrieval object is closed - helm would REFUSE retrieval.foo, so "
        "both candidate rules call it dead and this test no longer pins the rule"
    )
    assert "propertyNames" not in retrieval, (
        "the retrieval object constrains its key names - helm would REFUSE "
        "retrieval.foo there too, so this test no longer pins the rule"
    )


def test_the_chart_reads_only_retrieval_server():
    # The chart-side half of the premise the open-map case rests on (the
    # schema-side half is pinned in that test): the chart consumes
    # `retrieval.server` and NOTHING else under `retrieval`, so a name
    # like `retrieval.foo` is accepted by the schema and ignored by the
    # chart - a true dead end rather than the rule over-flagging a subtree
    # the chart reads. The scan is the repo's own scanner
    # (values-surface-check.py::template_reads), which resolves the
    # templates' `:=` bindings - a read through a renamed binding is still
    # a read - and strips Go comments, so a commented-out read is not one.
    reads = _surface.template_reads(_surface.CHART / "templates")
    chains = {
        chain
        for chain in reads
        if chain == "retrieval" or chain.startswith("retrieval.")
    }
    assert all(
        chain == "retrieval" or chain.startswith("retrieval.server") for chain in chains
    ), f"the chart reads more than retrieval.server: {sorted(chains)}"


def test_the_property_check_does_not_flag_a_live_knob(tmp_path):
    # The other direction: a knob the schema DOES declare is not dead.
    # Without this, a checker that declared every knob dead would pass
    # the suite - the over-flagging direction needs its own pin.
    live = "set agent.webSearch.enabled=true before rendering"
    assert _dead_knobs(live) == set()


def test_the_chart_declares_the_live_knob_and_not_the_dead_one(tmp_path):
    # The schema-side fact the property rests on, read WITHOUT the
    # helpers above - a hand-written walk, so a helper that went dead
    # cannot hide a schema that stopped declaring (or started declaring)
    # what the advice names.
    schema = _schema()
    agent = schema["properties"]["agent"]
    assert agent.get("additionalProperties") is False, (
        "the agent object is open - any key would pass"
    )
    assert "enabled" not in agent["properties"], "the deleted switch is declared again"
    assert "webSearch" in agent["properties"]
    assert "enabled" in agent["properties"]["webSearch"]["properties"], (
        "a live switch is not declared"
    )


def test_the_chart_label_is_not_a_knob_name(tmp_path):
    # The gate's message carries the chart's component label; it is a
    # label, not a knob, and it is excluded - left in, it would stand in
    # for a knob and say nothing about any.
    labelled = (
        "no rendered workload carries the genieai.io/component=agent-service label"
    )
    assert "genieai.io" in _dotted_names(labelled)
    assert "genieai.io" not in _knob_names(labelled)


def test_the_no_match_branch_names_no_knob_the_chart_refuses(tmp_path):
    # The branch an operator meets on a render that is not the chart's.
    # Its advice must name a knob the chart still declares: #3315 fixed
    # the branch that advised the deleted agent.enabled switch, which the
    # values schema refuses ("additional properties 'enabled' not
    # allowed") - a dead end where the operator set the key and the render
    # refused it.
    result = _run(tmp_path, [])
    assert result.returncode == 1
    message = result.stdout + result.stderr
    assert (
        "no rendered workload carries the genieai.io/component=agent-service label"
        in message
    )
    # The label is a second guard for the exclusion above: the chart's
    # schema declares no 'genieai' root, so a label that slipped back
    # into the knob set is a DEAD knob here too.
    assert _dead_knobs(message) == set()


def test_the_no_match_branch_names_no_dead_spelling(tmp_path):
    # The #3315 regression itself, pinned by its exact spelling: the
    # deleted switch must never be advised again.
    result = _run(tmp_path, [])
    message = result.stdout + result.stderr
    assert "agent.enabled" not in message


def test_the_no_match_branch_still_points_at_the_render(tmp_path):
    result = _run(tmp_path, [])
    message = result.stdout + result.stderr
    assert "check the render file" in message


def test_the_no_match_branch_of_the_retrieval_workload_names_no_knob_either(tmp_path):
    # The same branch judges the retrieval workload: the agent's absence
    # is refused first, so the retrieval branch is reached with the agent
    # present and the retrieval workload missing. It carries the same
    # property, not only the spelling.
    docs = [
        _workload(
            "genieai-umbrella-agentservice",
            AGENT_COMPONENT,
            _env(_fixture_rows(AGENT_COMPONENT)),
        )
    ]
    result = _run(tmp_path, docs)
    assert result.returncode == 1
    message = result.stdout + result.stderr
    assert "genieai.io/component=retrieval-service" in message
    assert "agent.enabled" not in message
    assert _dead_knobs(message) == set()


def test_two_workloads_carrying_the_label_refuse_the_ambiguity(tmp_path):
    docs = _clean_render()
    docs.append(
        _workload(
            "genieai-umbrella-agentservice-canary",
            AGENT_COMPONENT,
            _env(_fixture_rows(AGENT_COMPONENT)),
        )
    )
    result = _run(tmp_path, docs)
    assert result.returncode == 1
    message = result.stdout + result.stderr
    assert (
        "2 rendered workloads carry the genieai.io/component=agent-service label"
        in message
    )
