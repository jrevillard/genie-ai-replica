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
import subprocess
import sys
import time
from pathlib import Path

import pytest
from conftest import REQUIRED_KNOBS, FakeConceptSource, FakeMetadataSource, ScriptedLoopModel
from fastapi.testclient import TestClient

import app as app_module
from agent.registry import build_registry
from agent.sources import ToolSourceContext
from assembly import build_mcp_server_adapter, mcp_server_url_knob
from capabilities.contract import CallerContext, OperationBudget
from capabilities.model import ModelTurn
from tool_catalog import load_catalog

COMPONENT_DIR = Path(__file__).resolve().parents[2] / "mock-scheduler"
SERVER_PATH = COMPONENT_DIR / "server.py"

CONTEXT = {"user_id": "u-1", "authorized_graph_names": ["GRAPH"]}
BODY = {"question": "What slots are free?", "deadline_ms": 30000, "context": CONTEXT}


@pytest.fixture()
def scheduler_server():
    """The scheduler mock as a subprocess on a free port, readiness bounded,
    teardown unconditional — the mock's own wire fixture."""
    with socket.socket() as picker:
        picker.bind(("127.0.0.1", 0))
        port = picker.getsockname()[1]
    proc = subprocess.Popen(
        [sys.executable, str(SERVER_PATH), "--host", "127.0.0.1", "--port", str(port)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        cwd=str(COMPONENT_DIR),
    )
    try:
        for _ in range(30):
            try:
                socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
                break
            except OSError:
                time.sleep(0.2)
        else:
            raise AssertionError("mock scheduler never accepted a connection")
        yield f"http://127.0.0.1:{port}/mcp"
    finally:
        proc.terminate()
        proc.wait(timeout=10)


def _entry(name, server="scheduler", tool=None):
    return {
        "name": name,
        "source": "mcp",
        "server": server,
        "tool": tool if tool is not None else name,
        "allow": True,
        "risk": "read",
        "requires_approval": False,
        "egress": "internal",
        "scopes": [],
    }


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
    path.write_text(json.dumps({"version": 1, "tools": entries}), encoding="utf-8")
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
    monkeypatch.setattr(app_module, "_MCP_DISCOVERY", {})

    model = ScriptedLoopModel(
        (ModelTurn(content="the answer"), ModelTurn(content='{"verdict": "grounded"}')),
    )
    monkeypatch.setattr(
        app_module,
        "build_stateless_adapters",
        lambda config, env=None: type(
            "Adapters",
            (),
            {
                "bind_executor": staticmethod(lambda context, bearer: None),
                "docrepo": FakeMetadataSource(),
                "okf": FakeConceptSource(),
            },
        )(),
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
    with socket.socket() as picker:
        picker.bind(("127.0.0.1", 0))
        dead_port = picker.getsockname()[1]
    monkeypatch.setenv("AGENT_MCP_SERVER_SCHEDULER_URL", f"http://127.0.0.1:{dead_port}/mcp")
    with caplog.at_level(logging.ERROR), TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)

    assert response.status_code == 200
    assert _tool_names(model) == ["search_knowledge", "read_source"]
    assert "scheduler" in caplog.text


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
            server_scoped_sources=frozenset({"mcp"}),
        )
        bindings = app_module._mcp_bindings(os.environ, discovery, catalog)

    assert {binding.definition.name for binding in bindings} == {"list_slots", "get_appointment"}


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
            {"id": "s1", "start": "2026-12-01T10:00", "duration_min": 30},
            {"id": "s2", "start": "2026-12-01T11:00", "duration_min": 45},
        ],
    }


def _bundle():
    context = CallerContext(user_id="u-1", authorized_graph_names=("GRAPH",))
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
