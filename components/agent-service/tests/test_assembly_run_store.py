# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The run store's host wiring (ADR-017 D4+D5, #2409): the assembly
builds it beside the pause store and the lane, demands the provisioning
(fail-closed at build — the lazy assembly answers 503 naming the store
until the migrations run), and the wiring carries it into the
orchestrator.
"""

import asyncio
import json
import logging

import pytest
from conftest import GOVERNED_CONTEXT, REQUIRED_KNOBS, FakePauseStore, FakeRunStore, ScriptedLoopModel, adapters_stub
from fixtures.local_lane import LocalLane
from test_adapters_run_store import FakeDb

import app as app_module
import assembly as assembly_module
from agent.orchestrator import AgentRunRequest
from capabilities.adapters.arangodb.run_store import ArangoRunStore
from capabilities.model import ModelTurn


def test_build_run_store_demands_the_provisioned_schema(monkeypatch):
    seen: dict = {}

    def fake_factory(config, request_timeout=None):
        seen["database"] = config.database
        return lambda: FakeDb()

    monkeypatch.setattr(assembly_module, "_arango_db_factory", fake_factory)
    store = assembly_module.build_run_store(
        env={"ARANGO_DB": "genie-agent", "ARANGO_PASSWORD": "pw", "AGENT_AUDIT_KEY": "k"}
    )
    assert isinstance(store, ArangoRunStore)
    assert seen["database"] == "genie-agent"


def test_build_run_store_refuses_an_unset_audit_key(monkeypatch):
    with pytest.raises(ValueError, match="AGENT_AUDIT_KEY"):
        assembly_module.build_run_store(env={"ARANGO_DB": "genie-agent", "ARANGO_PASSWORD": "pw"})


def test_the_assembled_orchestrator_carries_the_run_store(tmp_path, monkeypatch):
    """The real `_build_orchestrator` carries the deployment's run store:
    a run through the assembled orchestrator writes the trio (the run
    record, the usage ledger, the audit rows)."""
    for knob in REQUIRED_KNOBS:
        monkeypatch.setenv(knob, "5000")
    catalog = {
        "version": 2,
        "tools": [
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
            }
        ],
    }
    catalog_path = tmp_path / "catalog.json"
    catalog_path.write_text(json.dumps(catalog), encoding="utf-8")
    monkeypatch.setenv("AGENT_TOOL_CATALOG_PATH", str(catalog_path))
    monkeypatch.setattr(app_module, "_RUNTIME", None)
    monkeypatch.setattr(app_module, "_MCP_DISCOVERY", {})

    store = FakeRunStore()
    monkeypatch.setattr(app_module, "build_stateless_adapters", lambda env=None: adapters_stub(memory_store=None))
    monkeypatch.setattr(app_module, "build_admission_lane", lambda env=None: LocalLane(1))
    monkeypatch.setattr(app_module, "build_pause_store", lambda env=None: FakePauseStore())
    monkeypatch.setattr(app_module, "build_run_store", lambda env=None: store)

    scripted = ScriptedLoopModel((ModelTurn(content="the answer"), ModelTurn(content='{"verdict": "grounded"}')))
    monkeypatch.setattr(app_module, "VllmModelClient", lambda config, transport=None: scripted)

    orchestrator = app_module._build_orchestrator()
    request = AgentRunRequest(
        question="q", deadline_ms=5000, context=GOVERNED_CONTEXT, caller_identity="u-1", bearer="tok-1"
    )
    record = asyncio.run(orchestrator.run(request))
    assert record.outcome == "answered"
    assert store.runs[record.run_id]["outcome"] == "answered"
    assert len(store.usage) == 1


def test_the_assembly_wires_the_trace_logger(tmp_path, monkeypatch):
    """The trace logger's wiring is the HOST's (agent/trace.py owns the
    module, the host installs the handler): after an assembly the logger
    carries exactly one bare-formatter handler."""
    from agent.trace import LOGGER_NAME

    for knob in REQUIRED_KNOBS:
        monkeypatch.setenv(knob, "5000")
    monkeypatch.setattr(app_module, "_RUNTIME", None)
    monkeypatch.setattr(app_module, "_MCP_DISCOVERY", {})
    monkeypatch.setattr(app_module, "build_stateless_adapters", lambda env=None: adapters_stub(memory_store=None))
    monkeypatch.setattr(app_module, "build_admission_lane", lambda env=None: LocalLane(1))
    monkeypatch.setattr(app_module, "build_pause_store", lambda env=None: FakePauseStore())
    monkeypatch.setattr(app_module, "build_run_store", lambda env=None: FakeRunStore())
    catalog_path = tmp_path / "catalog.json"
    catalog_path.write_text(json.dumps({"version": 2, "tools": []}), encoding="utf-8")
    monkeypatch.setenv("AGENT_TOOL_CATALOG_PATH", str(catalog_path))
    monkeypatch.setattr(app_module, "VllmModelClient", lambda config, transport=None: ScriptedLoopModel(()))

    app_module._build_orchestrator()
    mine = [
        handler for handler in logging.getLogger(LOGGER_NAME).handlers if getattr(handler, "_run_event_trace", False)
    ]
    assert len(mine) == 1
