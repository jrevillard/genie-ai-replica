# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The skill layer's assembly tests: the deployment's ``AGENT_SKILLS_DIR``
decides whether the source is DECLARED at all — a set knob serves the two
catalogued tools, an unset knob serves none, and a knob whose every skill
failed the strict reader serves none either (the ADR's empty-catalogue
rule: no catalogue and no tool)."""

import json

import pytest
from conftest import REQUIRED_KNOBS, FakePauseStore, FakeRunStore, ScriptedLoopModel, adapters_stub
from fastapi.testclient import TestClient
from fixtures.local_lane import LocalLane

import app as app_module
from capabilities.model import ModelTurn

# The #2369 ingress: this suite exercises the run machinery, not the door.
# The real gate stays wired in app.py — the door's own behaviors live in
# test_app_runs_user_auth.py.
pytestmark = pytest.mark.usefixtures("service_auth_bypass")


CONTEXT = {"requested_graph_names": ["GRAPH"]}
BODY = {"question": "Triage this permit.", "deadline_ms": 30000, "context": CONTEXT}

_SKILL_MD = """---
name: triage-checklist
description: When the task is triaging permit applications, load this procedure.
---

Read the permits table first.
"""

_BAD_SKILL_MD = """---
description: no name, no body worth serving
---

Body.
"""


def _write_catalog(tmp_path, extra):
    entries = [
        {
            "name": "search_knowledge",
            "source": "document",
            "server": None,
            "tool": None,
            "allow": True,
            "risk": "read",
            "requires_approval": False,
            "egress": "internal",
            "scopes": [],
        },
        {
            "name": "read_source",
            "source": "document",
            "server": None,
            "tool": None,
            "allow": True,
            "risk": "read",
            "requires_approval": False,
            "egress": "internal",
            "scopes": [],
        },
        *extra,
    ]
    path = tmp_path / "tool-catalog-skills.json"
    path.write_text(json.dumps({"version": 2, "tools": entries}), encoding="utf-8")
    return path


def _skill_entries():
    return [
        {
            "name": "activate_skill",
            "source": "skills",
            "server": None,
            "tool": None,
            "allow": True,
            "risk": "read",
            "requires_approval": False,
            "egress": "internal",
            "scopes": [],
        },
        {
            "name": "read_skill_resource",
            "source": "skills",
            "server": None,
            "tool": None,
            "allow": True,
            "risk": "read",
            "requires_approval": False,
            "egress": "internal",
            "scopes": [],
        },
    ]


def _assembled(monkeypatch, tmp_path, extra):
    for knob in REQUIRED_KNOBS:
        monkeypatch.setenv(knob, "5000")
    monkeypatch.setenv("AGENT_TOOL_CATALOG_PATH", str(_write_catalog(tmp_path, extra)))
    monkeypatch.delenv("AGENT_SKILLS_DIR", raising=False)
    monkeypatch.setattr(app_module, "_RUNTIME", None)
    monkeypatch.setattr(app_module, "build_admission_lane", lambda env=None: LocalLane(1))
    monkeypatch.setattr(app_module, "build_pause_store", lambda env=None: FakePauseStore())
    monkeypatch.setattr(app_module, "build_run_store", lambda env=None: FakeRunStore())
    monkeypatch.setattr(app_module, "_MCP_DISCOVERY", {})
    model = ScriptedLoopModel((ModelTurn(content="the answer"), ModelTurn(content='{"verdict": "grounded"}')))
    monkeypatch.setattr(app_module, "build_stateless_adapters", lambda env=None: adapters_stub())
    monkeypatch.setattr(app_module, "VllmModelClient", lambda config, transport=None: model)
    return model


def _tool_names(model):
    return [definition["function"]["name"] for definition in model.requests[0]["tool_definitions"]]


def test_a_set_knob_serves_the_two_skill_tools(monkeypatch, tmp_path):
    skills_dir = tmp_path / "skills"
    (skills_dir / "triage-checklist").mkdir(parents=True)
    (skills_dir / "triage-checklist" / "SKILL.md").write_text(_SKILL_MD, encoding="utf-8")
    model = _assembled(monkeypatch, tmp_path, _skill_entries())
    monkeypatch.setenv("AGENT_SKILLS_DIR", str(skills_dir))
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)
        assert response.status_code == 200
    names = _tool_names(model)
    # The EXACT served set (the MCP sibling's convention): the production
    # path's composition is the contract, not just the pair's presence.
    assert names == ["search_knowledge", "read_source", "activate_skill", "read_skill_resource"]


def test_an_unset_knob_declares_no_skill_source(monkeypatch, tmp_path):
    model = _assembled(monkeypatch, tmp_path, _skill_entries())
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)
        assert response.status_code == 200
    names = _tool_names(model)
    assert "activate_skill" not in names
    assert "read_skill_resource" not in names


def test_a_knob_whose_skills_all_failed_the_reader_serves_no_tool(monkeypatch, tmp_path):
    skills_dir = tmp_path / "skills"
    broken = skills_dir / "triage-checklist"
    broken.mkdir(parents=True)
    (broken / "SKILL.md").write_text(_BAD_SKILL_MD, encoding="utf-8")
    model = _assembled(monkeypatch, tmp_path, _skill_entries())
    monkeypatch.setenv("AGENT_SKILLS_DIR", str(skills_dir))
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)
        assert response.status_code == 200
    names = _tool_names(model)
    assert "activate_skill" not in names
    assert "read_skill_resource" not in names


def test_the_served_activation_definition_carries_the_catalogue_on_the_production_path(monkeypatch, tmp_path):
    skills_dir = tmp_path / "skills"
    (skills_dir / "triage-checklist").mkdir(parents=True)
    (skills_dir / "triage-checklist" / "SKILL.md").write_text(_SKILL_MD, encoding="utf-8")
    model = _assembled(monkeypatch, tmp_path, _skill_entries())
    monkeypatch.setenv("AGENT_SKILLS_DIR", str(skills_dir))
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)
        assert response.status_code == 200
    # The scripted model never calls the tool — this pin is the SERVED
    # definition's tier-1 content on the PRODUCTION assembly path: a
    # skills=() mis-binding would serve empty definitions, and only this
    # assertion reads the served bytes back.
    activation = next(
        definition["function"]
        for definition in model.requests[0]["tool_definitions"]
        if definition["function"]["name"] == "activate_skill"
    )
    assert "triage-checklist" in activation["description"]
    assert "activate_skill" in activation["description"]
