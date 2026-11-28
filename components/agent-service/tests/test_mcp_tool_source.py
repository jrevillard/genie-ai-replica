# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The MCP door: the leaf adapter, the tool source, the loader's relaxation.

Three tiers:

- ADAPTER: ``McpServerAdapter`` against a REAL scheduler mock over
  Streamable HTTP (subprocess, bounded readiness, unconditional teardown —
  the mock's own wire fixture). Discovery returns the served map, a call
  round-trips the payload, a server-side refusal maps to the structured
  transient envelope, and the timeout bounds a server that accepts and
  never answers.
- SOURCE: ``McpToolSource`` over a recording adapter double — the
  siblings' ``from_bundle`` shape, the operation budget riding the
  executor closure, and the approval guard on the direct-construction
  path (the loader refuses ``requires_approval`` entries upstream; the
  source refuses what slipped past).
- LOADER: the server-scoped refusal narrows — an entry naming a declared
  server-scoped source with a discovered tool is accepted; undeclared or
  un-discovered still costs the entry.
"""

import asyncio
import json
import logging
import socket
import subprocess
import sys
import threading
import time
from functools import partial
from pathlib import Path

import pytest

from agent.registry import ToolDefinition, build_registry
from agent.sources import McpToolBinding, McpToolSource, ToolSourceContext
from capabilities.adapters.mcp import McpServerAdapter
from capabilities.contract import CallerContext, CapabilityError, OperationBudget, TransientError
from tool_catalog import load_catalog

COMPONENT_DIR = Path(__file__).resolve().parents[2] / "mock-scheduler"
SERVER_PATH = COMPONENT_DIR / "server.py"

CONTEXT = CallerContext(user_id="u-1", authorized_graph_names=("GRAPH",))
CEILING = OperationBudget(timeout_ms=30000, max_results=10, max_result_bytes=262144)
CALL_TIMEOUT = 10.0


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


@pytest.fixture()
def silent_server():
    """A TCP peer that completes the handshake and never answers: the
    timeout pin's target."""
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        server.listen(1)
        port = server.getsockname()[1]

        def accept_and_hold():
            try:
                connection, _ = server.accept()
                time.sleep(30)  # the accepted connection stays open, silent
            except OSError:
                pass

        thread = threading.Thread(target=accept_and_hold, daemon=True)
        thread.start()
        yield f"http://127.0.0.1:{port}/mcp"


def test_discovery_returns_the_served_map(scheduler_server):
    """The discovery is the served tool map: every tool the server carries,
    each with the description and the JSON schema the model is told."""

    async def _scenario():
        adapter = McpServerAdapter("scheduler", scheduler_server, CALL_TIMEOUT)
        return await adapter.discover()

    discovery = asyncio.run(_scenario())
    assert set(discovery) == {"list_slots", "book_slot", "cancel_slot", "get_appointment"}
    list_slots = discovery["list_slots"]
    assert list_slots["description"].startswith("List the scheduler's open slots")
    assert list_slots["parameters"]["type"] == "object"
    assert "date" in list_slots["parameters"]["properties"]


def test_call_round_trips_the_payload(scheduler_server):
    """One call = one session: the real payload comes back as a dict."""

    async def _scenario():
        adapter = McpServerAdapter("scheduler", scheduler_server, CALL_TIMEOUT)
        return await adapter.call("list_slots", {"date": "2026-12-01"}, CALL_TIMEOUT)

    result = asyncio.run(_scenario())
    assert result["date"] == "2026-12-01"
    assert [slot["id"] for slot in result["slots"]] == ["s1", "s2"]


def test_a_server_error_maps_to_the_transient_envelope(scheduler_server):
    """The server's own refusal (an unknown tool) is data-shaped failure:
    the adapter raises the contract's transient error — the dispatcher's
    declared carrier — never a raw SDK exception."""

    async def _scenario():
        adapter = McpServerAdapter("scheduler", scheduler_server, CALL_TIMEOUT)
        await adapter.call("no_such_tool", {}, CALL_TIMEOUT)

    with pytest.raises(TransientError) as raised:
        asyncio.run(_scenario())
    assert isinstance(raised.value, CapabilityError)
    assert "no_such_tool" in str(raised.value)


def test_the_timeout_bounds_a_server_that_never_answers(silent_server):
    """The bound is the call's: a server that accepts and stalls answers a
    transient failure within the timeout, not a hung dispatch."""

    async def _scenario():
        adapter = McpServerAdapter("scheduler", silent_server, 10.0)
        await adapter.call("list_slots", {"date": "2026-12-01"}, 0.5)

    with pytest.raises(TransientError) as raised:
        asyncio.run(_scenario())
    assert "did not answer within 0.5s" in str(raised.value)
    assert "scheduler" in str(raised.value)


# --- the source ------------------------------------------------------------


class RecordingMcpAdapter:
    """The adapter double: recorded calls, a canned payload."""

    def __init__(self, payload=None):
        self.calls: list[dict] = []
        self._payload = payload if payload is not None else {"ok": True}

    async def call(self, tool_name, arguments, timeout):
        self.calls.append({"tool": tool_name, "arguments": arguments, "timeout": timeout})
        # A shallow copy that carries dicts AND lists: the clamp pin feeds a
        # list-shaped payload through the same double.
        return self._payload.copy()


def _binding(name="list_slots", adapter=None, requires_approval=False):
    return McpToolBinding(
        definition=ToolDefinition(name=name, description="the served description", parameters={"type": "object"}),
        tool=name,
        adapter=adapter if adapter is not None else RecordingMcpAdapter(),
        requires_approval=requires_approval,
    )


def _bundle():
    return ToolSourceContext(context=CONTEXT, bearer=None, operation_budget=CEILING)


def test_the_source_declares_its_facts():
    """The id the catalog names the source by — on the class, like every
    sibling; the SERVED names are discovered per deployment, so the class
    carries none."""
    assert McpToolSource.source_id == "mcp"
    assert not hasattr(McpToolSource, "served_tool_names")


def test_from_bundle_is_the_siblings_shape():
    """The host's build is ``partial(McpToolSource.from_bundle, <adapter
    factory>)`` and the call is ``build(bundle, budgets=...)`` — a factory
    positional first, the budgets on the keyword. The executor runs under
    the CATALOG's budget, distinct from the bundle's ceiling: with the
    same object in both, the assertion would pass whether the keyword
    arrived or was dropped."""
    adapter = RecordingMcpAdapter()
    bundle = _bundle()
    override = OperationBudget(timeout_ms=1234, max_results=1, max_result_bytes=1024)
    build = partial(McpToolSource.from_bundle, lambda: (_binding(adapter=adapter),))
    source = build(bundle, budgets={"list_slots": override})

    registry = build_registry(source.tools(bundle.context, bundle.bearer))
    asyncio.run(registry.dispatch("list_slots", {"date": "2026-12-01"}))

    [call] = adapter.calls
    assert call["tool"] == "list_slots"
    assert call["arguments"] == {"date": "2026-12-01"}
    assert call["timeout"] == 1.234  # the catalog's tightening rode, mechanically


def test_the_operation_budget_is_the_default_wire_bound():
    """Without a catalog override the executor runs under the bundle's
    ceiling — the budget rides the executor closure, never the source."""
    adapter = RecordingMcpAdapter()
    source = McpToolSource.from_bundle(lambda: (_binding(adapter=adapter),), _bundle())
    registry = build_registry(source.tools(CONTEXT, None))
    asyncio.run(registry.dispatch("list_slots", {}))
    assert adapter.calls[0]["timeout"] == CEILING.timeout_ms / 1000


def test_a_fat_payload_comes_back_clamped():
    """The executor clamps like the siblings (the web adapter's discipline):
    a payload whose serialized form exceeds ``max_result_bytes`` truncates at
    the byte cut — the loop puts ``json.dumps(result)`` in the tool message
    verbatim, so an unclamped payload would ride past the evidence budget
    the run reserved for its tool messages."""
    fat = {"slots": [{"id": f"s{i}", "note": "x" * 200} for i in range(50)]}
    adapter = RecordingMcpAdapter(payload=fat)
    override = OperationBudget(timeout_ms=1000, max_results=10, max_result_bytes=512)
    source = McpToolSource.from_bundle(
        lambda: (_binding(adapter=adapter),), _bundle(), budgets={"list_slots": override}
    )
    registry = build_registry(source.tools(CONTEXT, None))
    result = asyncio.run(registry.dispatch("list_slots", {}))

    assert result["truncated"] is True
    assert len(result["payload"].encode("utf-8")) <= 512


def test_a_list_shaped_payload_slices_to_max_results():
    """The clamp's other half: a list-shaped result slices to
    ``max_results`` — the same read the web adapter applies to its hits."""
    adapter = RecordingMcpAdapter(payload=[{"slot": i} for i in range(5)])
    override = OperationBudget(timeout_ms=1000, max_results=2, max_result_bytes=262144)
    source = McpToolSource.from_bundle(
        lambda: (_binding(adapter=adapter),), _bundle(), budgets={"list_slots": override}
    )
    registry = build_registry(source.tools(CONTEXT, None))
    result = asyncio.run(registry.dispatch("list_slots", {}))

    assert result == [{"slot": 0}, {"slot": 1}]


def test_a_requires_approval_binding_reaching_the_source_raises():
    """The direct-construction guard: a binding that demands approval is
    refused at the source, with the message saying WHY it can never arrive
    on the real path — the loader refuses approval entries upstream, and
    no approval path is deployed."""
    bindings = (_binding(name="book_slot", requires_approval=True),)
    with pytest.raises(ValueError) as raised:
        McpToolSource.from_bundle(lambda: bindings, _bundle()).tools(CONTEXT, None)
    assert "approval" in str(raised.value)
    assert "book_slot" in str(raised.value)


# --- the loader's relaxation ------------------------------------------------


def _catalog_entry(name, source="mcp", server="scheduler", tool=None):
    return {
        "name": name,
        "source": source,
        "server": server,
        "tool": tool if tool is not None else name,
        "allow": True,
        "risk": "read",
        "requires_approval": False,
        "egress": "internal",
        "scopes": [],
    }


def _write(tmp_path, tools):
    path = tmp_path / "tool-catalog.json"
    path.write_text(json.dumps({"version": 1, "tools": tools}), encoding="utf-8")
    return path


def test_a_discovered_server_scoped_entry_is_accepted(tmp_path):
    """The relaxation: a server-scoped entry on the declared server-scoped
    source whose tool startup discovery served is a USABLE entry."""
    path = _write(tmp_path, [_catalog_entry("list_slots")])
    catalog = load_catalog(
        path,
        served_names={"mcp": frozenset({"list_slots"})},
        ceiling=CEILING,
        server_scoped_sources=frozenset({"mcp"}),
    )
    assert catalog.entry("list_slots") is not None


def test_an_undiscovered_server_scoped_tool_costs_the_entry(tmp_path, caplog):
    """Un-discovered still costs the entry: the loud ERROR names the server
    and the tool, the entry is absent, the catalog still loads."""
    path = _write(tmp_path, [_catalog_entry("list_slots", tool="find_patient")])
    with caplog.at_level(logging.ERROR, logger="tool_catalog"):
        catalog = load_catalog(
            path,
            served_names={"mcp": frozenset()},
            ceiling=CEILING,
            server_scoped_sources=frozenset({"mcp"}),
        )
    assert catalog.entries == ()
    assert "scheduler" in caplog.text and "find_patient" in caplog.text


def test_a_server_scoped_entry_on_a_source_without_discovery_is_refused(tmp_path, caplog):
    """A server-scoped entry naming a source that declares no discovery is
    refused exactly as before — the relaxation narrows the refusal, it
    does not open it."""
    path = _write(tmp_path, [_catalog_entry("search_knowledge", source="document", server="govstack-auth")])
    with caplog.at_level(logging.ERROR):
        catalog = load_catalog(
            path,
            served_names={"document": frozenset({"search_knowledge"})},
            ceiling=CEILING,
            server_scoped_sources=frozenset({"mcp"}),
        )
    assert "server" in caplog.text.lower()
    assert catalog.entry("search_knowledge") is None
