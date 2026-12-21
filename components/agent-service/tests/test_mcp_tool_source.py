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
  siblings' ``from_bundle`` shape and the operation budget riding the
  executor closure. A binding's ``requires_approval`` fact passes
  through untouched: the host's assembly derives the registry's
  approval set from it, and the dispatcher's interception is what
  enforces it.
- LOADER: the server-scoped refusal narrows — an entry naming a declared
  server-scoped source with a discovered tool is accepted; undeclared or
  un-discovered still costs the entry.
"""

import asyncio
import json
import logging
import socket
import threading
import time
from contextlib import asynccontextmanager
from functools import partial

import pytest

from agent.continuation import canonical_json
from agent.registry import ToolDefinition, build_registry
from agent.sources import McpToolBinding, McpToolSource, ToolSourceContext
from capabilities.adapters.mcp import mcp as mcp_adapter_module
from capabilities.adapters.mcp.mcp import McpServerAdapter
from capabilities.contract import CallerContext, OperationBudget, TransientError
from tool_catalog import SourceDeclaration, load_catalog

CONTEXT = CallerContext(authorized_graph_names=("GRAPH",))
CEILING = OperationBudget(timeout_ms=30000, max_results=10, max_result_bytes=262144)
CALL_TIMEOUT = 10.0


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
    assert [slot["id"] for slot in result["slots"]] == ["s1", "s2", "s3", "s4", "s5", "s6"]


def test_a_server_error_maps_to_the_transient_envelope(scheduler_server):
    """The server's own refusal (an unknown tool) is data-shaped failure:
    the adapter raises the contract's transient error — the dispatcher's
    declared carrier — never a raw SDK exception."""

    async def _scenario():
        adapter = McpServerAdapter("scheduler", scheduler_server, CALL_TIMEOUT)
        await adapter.call("no_such_tool", {}, CALL_TIMEOUT)

    with pytest.raises(TransientError) as raised:
        asyncio.run(_scenario())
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


def test_the_meta_keyword_reaches_the_sdk_call(monkeypatch):
    """The meta hop: ``call``'s ``meta`` keyword reaches the SDK's
    ``call_tool`` verbatim — the request's ``_meta``, the write
    deduplication's transport. ``None`` sends none: the default call
    carries no ``_meta``. No caller transmits a key today — the pause
    mints it, the resume carries it."""
    seen: dict = {}

    class FakeResult:
        is_error = False
        structured_content = {"ok": True}
        content = ()

    class FakeSession:
        def __init__(self, read, write) -> None:
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exception):
            return False

        async def initialize(self):
            return None

        async def call_tool(self, name, arguments, **kwargs):
            seen["meta"] = kwargs.get("meta")
            return FakeResult()

    @asynccontextmanager
    async def fake_client(url):
        yield (None, None)

    monkeypatch.setattr(mcp_adapter_module, "streamable_http_client", fake_client)
    monkeypatch.setattr(mcp_adapter_module, "ClientSession", FakeSession)
    adapter = McpServerAdapter("scheduler", "http://mock/mcp", CALL_TIMEOUT)

    carried = asyncio.run(adapter.call("book_slot", {"slot_id": "s1"}, 1.0, meta={"idempotency_key": "k-1"}))
    assert carried == {"ok": True}
    assert seen["meta"] == {"idempotency_key": "k-1"}

    bare = asyncio.run(adapter.call("book_slot", {"slot_id": "s1"}, 1.0))
    assert bare == {"ok": True}
    assert seen["meta"] is None


# --- the source ------------------------------------------------------------


class RecordingMcpAdapter:
    """The adapter double: recorded calls, a canned payload."""

    def __init__(self, payload=None):
        self.calls: list[dict] = []
        self._payload = payload if payload is not None else {"ok": True}

    async def call(self, tool_name, arguments, timeout):
        self.calls.append({"tool": tool_name, "arguments": arguments, "timeout": timeout})
        # A shallow copy: the payload reaches the executor as the adapter
        # delivered it, so a mutating executor cannot poison the fixture.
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
    sibling."""
    assert McpToolSource.source_id == "mcp"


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


def test_a_failed_dispatch_consumes_no_sibling_key():
    """A dispatch that FAILS (the timeout-after-commit shape: the server
    may have committed) burns no sibling key — the retry of that write
    rides the SAME key and the server's dedupe absorbs it (§8.4), and the
    SECOND sibling's dispatch still takes the NEXT key. Consuming the key
    before the wire call meant a failed attempt silently moved the
    siblings over: the retry landed under key_b while the committed write
    rode key_a — a conforming server would book the slot twice, the
    double-write the key exists to prevent."""
    calls: list = []

    class FlakyAdapter:
        """Fails once, then serves — recording every call's meta."""

        async def call(self, tool_name, arguments, timeout, *, meta=None):
            calls.append(meta)
            if len(calls) == 1:
                raise TransientError("the wire call failed: the server did not answer within 1.0s")
            return {"ok": True}

    key_a, key_b = ("a" * 32, "b" * 32)
    identity = canonical_json({"slot_id": "s1"})
    source = McpToolSource(
        lambda: (_binding("book_slot", adapter=FlakyAdapter()),),
        CEILING,
        idempotency_keys={"book_slot": {identity: [key_a, key_b]}},
    )
    [(_definition, executor)] = source.tools(CONTEXT, None)

    with pytest.raises(TransientError):
        asyncio.run(executor({"slot_id": "s1"}))  # the failed dispatch
    asyncio.run(executor({"slot_id": "s1"}))  # the retry of the failed write
    asyncio.run(executor({"slot_id": "s1"}))  # the SECOND sibling's dispatch

    assert calls[0] == {"idempotency_key": key_a}
    assert calls[1] == {"idempotency_key": key_a}  # the retry rides the SAME key
    assert calls[2] == {"idempotency_key": key_b}  # the sibling's dispatch takes the NEXT key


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
        # A DISCOVERED tool's kind is the deployment's declaration.
        "kind": "fact",
        # ... and so is where its scannable text lives.
        "text_fields": [],
    }


def _write(tmp_path, tools):
    path = tmp_path / "tool-catalog.json"
    path.write_text(json.dumps({"version": 2, "tools": tools}), encoding="utf-8")
    return path


def test_a_discovered_server_scoped_entry_is_accepted(tmp_path):
    """The relaxation: a server-scoped entry on the declared server-scoped
    source whose tool startup discovery served is a USABLE entry."""
    path = _write(tmp_path, [_catalog_entry("list_slots")])
    catalog = load_catalog(
        path,
        served_names={"mcp": frozenset({"list_slots"})},
        ceiling=CEILING,
        declarations={
            "mcp": SourceDeclaration(
                egress_classes=McpToolSource.egress_classes,
                server_scoped=McpToolSource.server_scoped,
                approval_capable=McpToolSource.approval_capable,
            )
        },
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
            declarations={
                "mcp": SourceDeclaration(
                    egress_classes=McpToolSource.egress_classes,
                    server_scoped=McpToolSource.server_scoped,
                    approval_capable=McpToolSource.approval_capable,
                )
            },
        )
    assert catalog.entries == ()
    assert "scheduler" in caplog.text and "find_patient" in caplog.text


def test_two_concurrent_identical_dispatches_take_distinct_keys():
    """THE CONSUMER GUARD (the carry's fine print, enforced where it is
    read): the positional resolution assumes sequential pending-order
    dispatch — a future CONCURRENT resume runtime would interleave
    read-then-consume, both dispatches riding ``siblings[0]``, and the
    second write deduping against the first with no error anywhere. The
    executor serializes one dispatch identity's read-call-consume on a
    lock: the concurrent pair takes the two keys IN ORDER. Identical
    calls carry no parallel value (they are the same write twice); a
    different identity never contends."""
    key_a, key_b = ("a" * 32, "b" * 32)
    identity = canonical_json({"slot_id": "s1"})
    calls: list = []

    class YieldingFirstAdapter:
        """The first wire call yields once mid-flight — the window a
        concurrent dispatch needs to READ its key while the first is
        between read and consume. The sequential paths never produce
        this interleaving; a concurrent runtime would."""

        async def call(self, tool_name, arguments, timeout, *, meta=None):
            calls.append(meta)
            if len(calls) == 1:
                await asyncio.sleep(0)
            return {"ok": True}

    source = McpToolSource(
        lambda: (_binding("book_slot", adapter=YieldingFirstAdapter()),),
        CEILING,
        idempotency_keys={"book_slot": {identity: [key_a, key_b]}},
    )
    [(_definition, executor)] = source.tools(CONTEXT, None)

    async def _concurrent_pair():
        await asyncio.gather(executor({"slot_id": "s1"}), executor({"slot_id": "s1"}))

    asyncio.run(_concurrent_pair())

    assert calls == [{"idempotency_key": key_a}, {"idempotency_key": key_b}]
