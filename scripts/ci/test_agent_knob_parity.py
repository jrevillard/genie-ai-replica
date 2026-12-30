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
and its own words. The routing (which workload judges which row) is read
from the gate itself, so the fixtures cannot drift away from it.
"""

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


def _judged_rows():
    """(component, name, default) for every row the gate must judge.

    Derived HERE, from the manifest, independently of the gate: a fixture
    built from the gate's own routing inherits whatever that routing
    does, so a mutant that narrows the judged set stays green. The
    agreement with the gate is asserted separately (the twin and the gate
    must judge the same rows), so the rule lives in two places on purpose
    - one as the oracle, one as the thing under test."""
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


def _fixture_rows(component):
    """The (name, default) pairs the fixture must carry for one workload."""
    return [(name, default) for comp, name, default in _judged_rows() if comp == component]


def _workload(name, component, env_rows):
    return {
        "kind": "Deployment",
        "metadata": {"name": name, "labels": {"genieai.io/component": component}},
        "spec": {"template": {"spec": {"containers": [{"name": "c", "env": env_rows}]}}},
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
        _workload("genieai-umbrella-agentservice", AGENT_COMPONENT, _env(_fixture_rows(AGENT_COMPONENT))),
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


def test_the_gate_judges_every_manifest_row_it_routes_to_one_workload(tmp_path):
    # The COUNT, not just the verdict: a gate that silently stops judging
    # the retrieval family (a routing mutant) still prints 'clean', and
    # only the count shows that sixteen rows went unjudged.
    expected = len(_judged_rows())
    assert expected > 0
    result = _run(tmp_path, _clean_render())
    assert f"{expected} read knobs" in result.stdout


def test_the_gate_routes_the_same_rows_the_twin_does(tmp_path):
    # The twin is the ORACLE (it derives the judged set from the manifest,
    # independently); this is the agreement check. Without it the twin
    # would inherit any change in the gate's routing - a narrowed judged
    # set would shrink both sides at once and stay green.
    rows = json.loads(MANIFEST.read_text(encoding="utf-8")).get("variables", [])
    gate_rows = [(component, name, default) for component, name, default, _ in GATE.judged_rows(rows)]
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


def _schema_accepts(schema, path):
    """Does the chart's values schema accept this dotted knob path?

    A path the schema refuses (an object typed additionalProperties:
    false that does not name the key) is the dead end #3315 is about."""
    parts = path.split(".")
    node = schema
    for part in parts:
        properties = (node.get("properties") or {}) if isinstance(node, dict) else {}
        if part in properties:
            node = properties[part]
            continue
        # An open object (additionalProperties as a schema, or absent) takes
        # the key; a closed one refuses it.
        additional = node.get("additionalProperties") if isinstance(node, dict) else None
        if additional is False:
            return False
        return True
    return True


def test_the_no_match_branch_names_no_knob_the_chart_refuses(tmp_path):
    # The branch an operator meets on a render that is not the chart's.
    # Its advice must name a knob the chart still accepts: #3315 fixed the
    # branch that advised the deleted agent.enabled switch, which the
    # values schema refuses ("additional properties 'enabled' not
    # allowed") - a dead end where the operator set the key and the render
    # refused it.
    result = _run(tmp_path, [])
    assert result.returncode == 1
    message = result.stdout + result.stderr
    assert "no rendered workload carries the genieai.io/component=agent-service label" in message
    schema = json.loads(SCHEMA.read_text(encoding="utf-8"))
    for name in _dotted_names(message):
        assert _schema_accepts(schema, name), f"{name} is refused by the values schema"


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
    # present and the retrieval workload missing.
    docs = [
        _workload("genieai-umbrella-agentservice", AGENT_COMPONENT, _env(_fixture_rows(AGENT_COMPONENT)))
    ]
    result = _run(tmp_path, docs)
    assert result.returncode == 1
    message = result.stdout + result.stderr
    assert "genieai.io/component=retrieval-service" in message
    assert "agent.enabled" not in message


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
    assert "2 rendered workloads carry the genieai.io/component=agent-service label" in message
