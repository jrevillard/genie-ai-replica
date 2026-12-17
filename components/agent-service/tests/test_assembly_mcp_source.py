# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The MCP door on the PRODUCTION path: the lifespan discovery ordering,
the per-entry cost rule, and the dispatch chain.

Every pin here drives the real assembly — the lifespan discovers the
scheduler mock over the wire, the sync assembly reads the cache, the
loader's verdicts and the per-request factory run unmodified. Registration
pins alone cannot see a dead executor (it stayed green through every
registration pin in the S5 audit), so the last pin takes
``list_slots``'s pair FROM the production factory's registry and INVOKES
the executor against the wire fixture: the real payload returns.
"""

import asyncio
import json
import logging
import os
import socket

import pytest
from conftest import (
    REQUIRED_KNOBS,
    FakePauseStore,
    FakeRunStore,
    ScriptedLoopModel,
    adapters_stub,
)
from fastapi.testclient import TestClient
from fixtures.local_lane import LocalLane

import app as app_module
from agent.registry import ApprovalRequired, build_registry
from agent.sources import DocumentToolSource, McpToolSource, ToolSourceContext
from assembly import build_mcp_server_adapter, mcp_server_url_knob
from capabilities.contract import CallerContext, OperationBudget
from capabilities.model import ModelTurn
from tool_catalog import SourceDeclaration, load_catalog

# The #2369 ingress: this suite exercises the run machinery, not the door.
# The real gate stays wired in app.py — the door's own behaviors live in
# test_app_runs_user_auth.py.
pytestmark = pytest.mark.usefixtures("service_auth_bypass")


CONTEXT = {"requested_graph_names": ["GRAPH"]}
BODY = {"question": "What slots are free?", "deadline_ms": 30000, "context": CONTEXT}


def _entry(name, server="scheduler", tool=None, **overrides):
    entry = {
        "name": name,
        "source": "mcp",
        "server": server,
        "tool": tool if tool is not None else name,
        "allow": True,
        "risk": "read",
        "requires_approval": False,
        "egress": "internal",
        "scopes": [],
        # A DISCOVERED tool's kind is the deployment's declaration.
        "kind": "fact",
        # ... and so is where its scannable text lives (an empty list:
        # this tool yields none).
        "text_fields": [],
    }
    entry.update(overrides)
    return entry


def _write_catalog(tmp_path, tools):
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
        *tools,
    ]
    path = tmp_path / "tool-catalog-mcp.json"
    path.write_text(json.dumps({"version": 2, "tools": entries}), encoding="utf-8")
    return path


def _assembled(monkeypatch, tmp_path, tools):
    """The production `_build_orchestrator` over fakes, with the MCP knob
    NOT set (the caller sets or deletes it). The catalog is the test's OWN
    tmp file — never the shipped one."""
    for knob in REQUIRED_KNOBS:
        monkeypatch.setenv(knob, "5000")
    monkeypatch.setenv("AGENT_TOOL_CATALOG_PATH", str(_write_catalog(tmp_path, tools)))
    monkeypatch.delenv("AGENT_MCP_SERVER_SCHEDULER_URL", raising=False)
    monkeypatch.setattr(app_module, "_RUNTIME", None)
    monkeypatch.setattr(app_module, "build_admission_lane", lambda env=None: LocalLane(1))
    monkeypatch.setattr(app_module, "build_pause_store", lambda env=None: FakePauseStore())
    monkeypatch.setattr(app_module, "build_run_store", lambda env=None: FakeRunStore())
    monkeypatch.setattr(app_module, "_MCP_DISCOVERY", {})

    model = ScriptedLoopModel(
        (ModelTurn(content="the answer"), ModelTurn(content='{"verdict": "grounded"}')),
    )
    monkeypatch.setattr(
        app_module,
        "build_stateless_adapters",
        lambda env=None: adapters_stub(),
    )
    monkeypatch.setattr(app_module, "VllmModelClient", lambda config, transport=None: model)
    return model


def _tool_names(model):
    return [definition["function"]["name"] for definition in model.requests[0]["tool_definitions"]]


def test_the_lifespan_discovers_and_the_registry_carries_only_the_declared_reads(
    scheduler_server, monkeypatch, tmp_path
):
    """The ordering pin: the lifespan's discovery lands in the cache BEFORE
    the first assembly, so the registry carries the catalog's two scheduler
    reads — and ONLY those. The mock serves four tools; the two writes are
    not catalog-declared, so they reach no registration (discard the cache
    after the discovery — the wrong ordering — and this goes red; the
    binding builder's own catalog filter is pinned separately)."""
    model = _assembled(monkeypatch, tmp_path, [_entry("list_slots"), _entry("get_appointment")])
    monkeypatch.setenv("AGENT_MCP_SERVER_SCHEDULER_URL", scheduler_server)
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)

    assert response.status_code == 200
    names = _tool_names(model)
    assert names == ["search_knowledge", "read_source", "list_slots", "get_appointment"]
    assert "book_slot" not in names
    assert "cancel_slot" not in names


def test_the_knob_unset_costs_the_scheduler_entries(monkeypatch, tmp_path, caplog):
    """The per-entry cost rule: a catalog MCP entry whose server URL knob is
    unset costs the ENTRY — the loud ERROR names the knob, the tool is
    absent from the registry, and the run answers on the remaining tools.
    Never a refusal: the deployment serves."""
    model = _assembled(monkeypatch, tmp_path, [_entry("list_slots"), _entry("get_appointment")])
    with caplog.at_level(logging.ERROR), TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)

    assert response.status_code == 200
    assert _tool_names(model) == ["search_knowledge", "read_source"]
    assert "AGENT_MCP_SERVER_SCHEDULER_URL" in caplog.text
    frames = [
        json.loads(chunk[len("data: ") :])
        for chunk in response.text.split("\n\n")
        if chunk.strip().startswith("data: ")
    ]
    assert frames[-1]["usage_record"]["outcome"] == "answered"


def test_a_tool_the_server_does_not_serve_costs_the_entry(scheduler_server, monkeypatch, tmp_path, caplog):
    """A catalog entry whose tool the server does not carry costs itself:
    the ERROR names the server and the tool, the entry is absent, the
    discovered tools keep working."""
    _assembled(
        monkeypatch,
        tmp_path,
        [_entry("list_slots"), _entry("find_patient", tool="find_patient")],
    )
    monkeypatch.setenv("AGENT_MCP_SERVER_SCHEDULER_URL", scheduler_server)
    with caplog.at_level(logging.ERROR), TestClient(app_module.app):
        orchestrator = app_module._build_orchestrator()

    assert "find_patient" in caplog.text and "scheduler" in caplog.text
    registry = build_registry(orchestrator._tool_source_factory(_bundle()))
    assert "find_patient" not in registry.names()
    assert "list_slots" in registry.names()


def test_a_dead_server_costs_its_entries_and_the_run_still_serves(monkeypatch, tmp_path, caplog):
    """Discovery failure is an entry cost, not a refusal: the knob set to a
    port nothing listens on logs the loud ERROR naming the server, and the
    deployment serves the rest of the catalog."""
    model = _assembled(monkeypatch, tmp_path, [_entry("list_slots")])
    monkeypatch.setattr(app_module, "MCP_DISCOVERY_DIAL_GAP_S", 0)  # the bound, not the wait, is the pin
    with socket.socket() as picker:
        picker.bind(("127.0.0.1", 0))
        dead_port = picker.getsockname()[1]
    monkeypatch.setenv("AGENT_MCP_SERVER_SCHEDULER_URL", f"http://127.0.0.1:{dead_port}/mcp")
    with caplog.at_level(logging.ERROR), TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)

    assert response.status_code == 200
    assert _tool_names(model) == ["search_knowledge", "read_source"]
    assert "scheduler" in caplog.text


def test_a_cold_boot_dial_is_retried_until_the_server_answers(monkeypatch):
    """The startup race (r2): the mock's container may still be booting
    when the lifespan dials — compose starts both at once and Swarm
    strips depends_on ordering entirely. The dial RETRIES the bound: a
    server that answers on the third dial is DISCOVERED, not costed for
    the process life. Exhausting the bound stays the dead-server pin
    above (the loud ERROR and the entries' self-cost)."""
    monkeypatch.setattr(app_module, "MCP_DISCOVERY_DIAL_GAP_S", 0)
    attempts = {"n": 0}

    class BootingServer:
        async def discover(self):
            attempts["n"] += 1
            if attempts["n"] < 3:
                raise ConnectionError("connection refused")
            return {"list_slots": {"name": "list_slots"}}

    discovered = asyncio.run(app_module._dial_discovery(BootingServer()))
    assert discovered == {"list_slots": {"name": "list_slots"}}
    assert attempts["n"] == 3


def test_the_bindings_resolve_only_the_catalog_declared_tools(scheduler_server, monkeypatch, tmp_path):
    """The catalog filter at its home: the binding builder resolves the
    LOADED catalog's server-scoped entries only. The mock serves four
    tools; the two writes are never bound — a binding builder that
    registers every discovered tool regardless goes red HERE (the
    registry cannot see the difference: the factory's own catalog filter
    masks an over-registering source)."""
    _assembled(monkeypatch, tmp_path, [_entry("list_slots"), _entry("get_appointment")])
    monkeypatch.setenv("AGENT_MCP_SERVER_SCHEDULER_URL", scheduler_server)
    with TestClient(app_module.app):
        discovery = app_module._MCP_DISCOVERY
        catalog = load_catalog(
            os.environ["AGENT_TOOL_CATALOG_PATH"],
            served_names={
                "document": frozenset({"search_knowledge", "read_source"}),
                "mcp": app_module._mcp_discovered_names(os.environ, discovery),
            },
            ceiling=OperationBudget(timeout_ms=30000, max_results=10, max_result_bytes=262144),
            declarations={
                "document": SourceDeclaration(egress_classes=DocumentToolSource.egress_classes),
                "mcp": SourceDeclaration(
                    egress_classes=McpToolSource.egress_classes,
                    server_scoped=McpToolSource.server_scoped,
                    approval_capable=McpToolSource.approval_capable,
                ),
            },
        )
        bindings = app_module._mcp_bindings(os.environ, discovery, catalog)

    assert {binding.definition.name for binding in bindings} == {"list_slots", "get_appointment"}


def test_a_discovered_tool_carries_the_deployment_s_declared_kind(scheduler_server, monkeypatch, tmp_path):
    """The DISCOVERED tool's kind is the deployment's declaration: the
    catalog entry's kind rides the binding's definition, and the
    definition is the ONE carrier the registration reads. A binding that
    drops the kind registers an unclassified tool — and an unclassified
    tool settles no fact (the classifier fails closed), so the run's
    discharge silently stops working.

    MUTATION GATE: dropping ``kind=entry.kind`` in the binding builder
    reds this pin."""
    # HETEROGENEOUS declarations on purpose: a pin whose fixtures agree
    # cannot tell a dropped kind from a hardcoded constant.
    _assembled(monkeypatch, tmp_path, [_entry("list_slots", kind="retrieval"), _entry("get_appointment", kind="fact")])
    monkeypatch.setenv("AGENT_MCP_SERVER_SCHEDULER_URL", scheduler_server)
    with TestClient(app_module.app):
        discovery = app_module._MCP_DISCOVERY
        catalog = load_catalog(
            os.environ["AGENT_TOOL_CATALOG_PATH"],
            served_names={
                "document": frozenset({"search_knowledge", "read_source"}),
                "mcp": app_module._mcp_discovered_names(os.environ, discovery),
            },
            ceiling=OperationBudget(timeout_ms=30000, max_results=10, max_result_bytes=262144),
            declarations={
                "document": SourceDeclaration(egress_classes=DocumentToolSource.egress_classes),
                "mcp": SourceDeclaration(
                    egress_classes=McpToolSource.egress_classes,
                    server_scoped=McpToolSource.server_scoped,
                    approval_capable=McpToolSource.approval_capable,
                ),
            },
        )
        bindings = app_module._mcp_bindings(os.environ, discovery, catalog)

    kinds = {binding.definition.name: binding.definition.kind for binding in bindings}
    assert kinds == {"list_slots": "retrieval", "get_appointment": "fact"}


def test_the_dispatch_chain_of_the_production_factory(scheduler_server, monkeypatch, tmp_path):
    """THE FULL-CHAIN DISPATCH PIN: list_slots's (definition, executor) pair
    is taken from the registry the PRODUCTION factory built, and the
    executor is INVOKED against the wire fixture — the real payload
    returns. A source whose executor never fires stays green through every
    registration pin; this one cannot."""
    _assembled(monkeypatch, tmp_path, [_entry("list_slots"), _entry("get_appointment")])
    monkeypatch.setenv("AGENT_MCP_SERVER_SCHEDULER_URL", scheduler_server)
    with TestClient(app_module.app):
        orchestrator = app_module._build_orchestrator()

    registry = build_registry(orchestrator._tool_source_factory(_bundle()))
    assert "list_slots" in registry.names()

    result = asyncio.run(registry.dispatch("list_slots", {"date": "2026-12-01"}))
    assert result == {
        "date": "2026-12-01",
        "slots": [
            {"id": "s1", "start": "2026-12-01T08:00", "duration_min": 30},
            {"id": "s2", "start": "2026-12-01T09:00", "duration_min": 30},
            {"id": "s3", "start": "2026-12-01T10:00", "duration_min": 30},
            {"id": "s4", "start": "2026-12-01T11:00", "duration_min": 45},
            {"id": "s5", "start": "2026-12-01T13:00", "duration_min": 30},
            {"id": "s6", "start": "2026-12-01T14:00", "duration_min": 60},
        ],
    }


def test_an_approval_entry_rides_the_chain_to_the_registry(scheduler_server, monkeypatch, tmp_path):
    """THE FULL-CHAIN APPROVAL PIN: a catalogued approved write (book_slot,
    risk write, requires_approval true) loads, becomes a binding, registers,
    and the registry reports the approval fact — entry → binding →
    registration → approval set, end to end on the production assembly. The
    dispatcher intercepts the call BEFORE the started event, so the executor
    (and the wire) is never reached; a loader that refuses the entry, a
    binding that drops the fact, or a dispatcher that skips the check goes
    red HERE."""
    _assembled(monkeypatch, tmp_path, [_entry("book_slot", risk="write", requires_approval=True)])
    monkeypatch.setenv("AGENT_MCP_SERVER_SCHEDULER_URL", scheduler_server)
    with TestClient(app_module.app):
        orchestrator = app_module._build_orchestrator()

    registry = build_registry(
        orchestrator._tool_source_factory(_bundle()),
        approval=orchestrator._approval,
    )
    # ONE map on the chain (entry → binding → the host's wiring): the
    # name AND its declared risk — the mint reads the risk off the run's
    # registry (risk_of), so an approval map without the risk beside it
    # would misstate every approved read.
    assert orchestrator._approval == {"book_slot": "write"}
    assert "book_slot" in registry.names()
    assert registry.approval_required("book_slot")
    assert registry.risk_of("book_slot") == "write"
    assert not registry.approval_required("search_knowledge")
    with pytest.raises(ApprovalRequired) as intercepted:
        asyncio.run(registry.dispatch("book_slot", {"slot_id": "s9"}))
    assert intercepted.value.arguments == {"slot_id": "s9"}


def _bundle():
    context = CallerContext(authorized_graph_names=("GRAPH",))
    return ToolSourceContext(
        context=context,
        bearer=None,
        operation_budget=OperationBudget(timeout_ms=20000, max_results=5, max_result_bytes=262144),
    )


# --- the knob reader -------------------------------------------------------


def test_the_knob_reader_builds_the_adapter_only_when_the_url_is_set(monkeypatch):
    """The knob read joins its fail-closed siblings: unset or blank names no
    server (the caller costs the entries); a URL builds the leaf adapter
    carrying it."""
    monkeypatch.delenv("AGENT_MCP_SERVER_OTHER_URL", raising=False)
    assert build_mcp_server_adapter(server_name="other") is None
    monkeypatch.setenv("AGENT_MCP_SERVER_OTHER_URL", "   ")
    assert build_mcp_server_adapter(server_name="other") is None
    monkeypatch.setenv("AGENT_MCP_SERVER_OTHER_URL", "http://mock:8090/mcp")
    adapter = build_mcp_server_adapter(server_name="other")
    assert adapter is not None
    assert mcp_server_url_knob("scheduler") == "AGENT_MCP_SERVER_SCHEDULER_URL"
