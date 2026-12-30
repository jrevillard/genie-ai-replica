#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for the agent knob parity gate (gate (c) of the manifest).

The gate answers ONE question per knob the agent surface reads: does the
RENDER carry the name, with the manifest's default as its value? A knob
the render drops, a value the render drifts from, or a WAIVED knob that
rides the agent surface are all drifts; the gate prints them and exits 1.

Its NO-MATCH exit is the branch an operator meets first when a render is
not the chart's: the gate says which knob family to look at. That branch
advises knobs by NAME, so a name the chart no longer accepts turns the
advice into a dead end - the operator sets the key and the render refuses
it ("additional properties 'enabled' not allowed"), which is the situation
the branch exists to unblock. #3315 pinned the branch: the advice names
no knob the chart's values schema refuses.

The gate is a hyphenated script, so the tests drive it as the pipeline
does - a subprocess over temp render files - and assert its exit code
and its own words.
"""

import json
import subprocess
import sys
from pathlib import Path

import yaml

SCRIPT = Path(__file__).with_name("agent-knob-parity.py")
MANIFEST = Path(__file__).resolve().parents[2] / "tests/config-validator/parity-manifest.json"
AGENT_COMPONENT = "agent-service"
RETRIEVAL_COMPONENT = "retrieval-service"


def _manifest_rows():
    return json.loads(MANIFEST.read_text(encoding="utf-8")).get("variables", [])


def _judged_rows(component):
    """The rows the gate judges for one component, with their defaults."""
    out = []
    for row in _manifest_rows():
        if row.get("class") or row.get("waived") or not row.get("name"):
            continue
        consumers = row.get("consumers") or []
        if component == AGENT_COMPONENT and "agent" in consumers:
            out.append((row["name"], str(row["default"])))
        elif component == RETRIEVAL_COMPONENT and "retriever" in consumers:
            out.append((row["name"], str(row["default"])))
    return out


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
        _workload(
            "genieai-umbrella-agentservice",
            AGENT_COMPONENT,
            _env(_judged_rows(AGENT_COMPONENT)),
        ),
        _workload(
            "genieai-umbrella-retrievalservice",
            RETRIEVAL_COMPONENT,
            _env(_judged_rows(RETRIEVAL_COMPONENT)),
        ),
    ]


def test_a_clean_render_passes(tmp_path):
    result = _run(tmp_path, _clean_render())
    assert result.returncode == 0, result.stdout + result.stderr
    assert "clean" in result.stdout


def test_a_knob_the_render_drops_is_a_drift(tmp_path):
    docs = _clean_render()
    docs[0]["spec"]["template"]["spec"]["containers"][0]["env"] = [
        row for row in docs[0]["spec"]["template"]["spec"]["containers"][0]["env"]
        if row["name"] != "AGENT_RETRIEVAL_TIMEOUT_SECONDS"
    ]
    result = _run(tmp_path, docs)
    assert result.returncode == 1
    assert "AGENT_RETRIEVAL_TIMEOUT_SECONDS" in result.stdout


def test_a_value_that_drifts_from_the_manifest_is_a_drift(tmp_path):
    docs = _clean_render()
    for row in docs[0]["spec"]["template"]["spec"]["containers"][0]["env"]:
        if row["name"] == "AGENT_RETRIEVAL_TIMEOUT_SECONDS":
            row["value"] = "30"
    result = _run(tmp_path, docs)
    assert result.returncode == 1
    assert "AGENT_RETRIEVAL_TIMEOUT_SECONDS" in result.stdout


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


def test_the_no_match_branch_names_no_knob_the_chart_refuses(tmp_path):
    # The branch an operator meets on a render that is not the chart's. Its
    # advice must name a knob the chart still accepts: #3315 fixed the
    # branch that advised the deleted agent.enabled switch, which the
    # values schema refuses ("additional properties 'enabled' not
    # allowed") - a dead end where the operator set the key and the render
    # refused it.
    result = _run(tmp_path, [])
    assert result.returncode == 1
    message = result.stdout + result.stderr
    assert "no rendered workload carries the genieai.io/component=agent-service label" in message
    assert "agent.enabled" not in message
    # The advice still points at the render the gate judged.
    assert "render" in message


def test_the_no_match_branch_of_the_retrieval_workload_names_no_knob_either(tmp_path):
    # The same branch judges the retrieval workload: the agent's absence
    # is refused first, so the retrieval branch is reached with the agent
    # present and the retrieval workload missing.
    docs = [
        _workload(
            "genieai-umbrella-agentservice",
            AGENT_COMPONENT,
            _env(_judged_rows(AGENT_COMPONENT)),
        )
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
            _env(_judged_rows(AGENT_COMPONENT)),
        )
    )
    result = _run(tmp_path, docs)
    assert result.returncode == 1
    message = result.stdout + result.stderr
    assert "2 rendered workloads carry the genieai.io/component=agent-service label" in message
