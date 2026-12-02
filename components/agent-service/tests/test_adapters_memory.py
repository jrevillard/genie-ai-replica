# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The memory adapter's and the memory wiring's pins (ADR agentic-011 §3).

Mutation-sensitive: every pin names the production line whose break turns
it red (the house rule). The suite defines an aql double, so it
self-asserts faithfulness — the component's call-shape contract
(``tests/test_aql_call_shapes.py``) turns a double-carrying suite without
the assert red.
"""

import asyncio
from pathlib import Path

import pytest

from conftest import assert_module_aql_fakes_faithful
from capabilities.adapters.memory import ArangoMemoryStore
from capabilities.contract import OperationBudget
from capabilities.memory import MemoryItem, MemoryKind, MemoryProvenance, MemoryScope

assert_module_aql_fakes_faithful(Path(__file__))

_BUDGET = OperationBudget(timeout_ms=5000, max_results=8, max_result_bytes=65536)


class FakeAql:
    """The aql double, faithful to the driver's execute signature: it
    records (query, bind_vars) and answers by the query's shape."""

    def __init__(self, rows=None):
        self.rows = list(rows or [])
        self.queries: list[tuple[str, dict | None]] = []

    def execute(self, query, count=None, batch_size=None, ttl=None, bind_vars=None):
        self.queries.append((query, bind_vars))
        if "INSERT" in query:
            return None
        if "RETURN x._id" in query:
            return [f"agentMemories/{index}" for index in range((bind_vars or {}).get("cap", 0))]
        if "REMOVE" in query:
            return None
        return list(self.rows)


class FakeDb:
    def __init__(self, rows=None):
        self.aql = FakeAql(rows)


def _item(user_id="u-1", repos=(), run_id="run-1", text="Answered run run-1: 1 steps, 0 tool calls, 0 citations."):
    return MemoryItem(
        kind=MemoryKind.EPISODIC,
        text=text,
        provenance=MemoryProvenance(run_id=run_id, tool_calls=0, citations=()),
        scope=MemoryScope(user_id=user_id, repos=repos),
    )


def _row(**overrides):
    doc = {
        "kind": "episodic",
        "text": "an earlier episode",
        "provenance": {"run_id": "run-old", "tool_calls": 1, "citations": []},
        "scope": {"user_id": "u-1", "repos": []},
        "created_at": 1.0,
        "expires_at": 2.0,
    }
    doc.update(overrides)
    return doc


# ---------------------------------------------------------------------
# The write side
# ---------------------------------------------------------------------


def test_write_persists_the_item_with_its_expiry():
    db = FakeDb()
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    written = asyncio.run(store.write((_item(),), _BUDGET))
    assert written == 1
    insert_queries = [(query, bind) for query, bind in db.aql.queries if "INSERT" in query]
    assert len(insert_queries) == 1
    _query, bind = insert_queries[0]
    assert bind["doc"]["scope"] == {"user_id": "u-1", "repos": []}
    assert bind["doc"]["text"] == _item().text
    assert bind["doc"]["created_at"] == 1000.0
    assert bind["doc"]["expires_at"] == 1000.0 + 604800


def test_write_prunes_expired_and_caps_the_scope():
    db = FakeDb()
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=7, now=lambda: 1000.0)
    asyncio.run(store.write((_item(),), _BUDGET))
    keep_queries = [(query, bind) for query, bind in db.aql.queries if "RETURN x._id" in query]
    prune_queries = [(query, bind) for query, bind in db.aql.queries if "REMOVE" in query]
    assert len(keep_queries) == 1 and len(prune_queries) == 1
    _query, keep_bind = keep_queries[0]
    assert keep_bind == {"user_id": "u-1", "cap": 7}
    _query, prune_bind = prune_queries[0]
    assert prune_bind["user_id"] == "u-1"
    assert prune_bind["now"] == 1000.0
    # The keep list the prune query receives is the keep query's answer —
    # the newest `cap` ids survive, everything else (and the expired) goes.
    assert prune_bind["keep"] == [f"agentMemories/{index}" for index in range(7)]
    assert "d.expires_at <= @now" in prune_queries[0][0]
    assert "d._id NOT IN @keep" in prune_queries[0][0]


def test_write_respects_the_budget_result_count():
    db = FakeDb()
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    items = tuple(_item(run_id=f"run-{index}") for index in range(5))
    tight = OperationBudget(timeout_ms=5000, max_results=3, max_result_bytes=65536)
    written = asyncio.run(store.write(items, tight))
    assert written == 3
    assert len([1 for query, _ in db.aql.queries if "INSERT" in query]) == 3


# ---------------------------------------------------------------------
# The read side
# ---------------------------------------------------------------------


def test_recall_returns_only_the_callers_newest_unexpired_items():
    db = FakeDb(rows=[_row(), _row(text="a second episode")])
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    items = asyncio.run(store.recall("u-1", 10, _BUDGET))
    assert [item.text for item in items] == ["an earlier episode", "a second episode"]
    query, bind = db.aql.queries[0]
    assert "d.scope.user_id == @user_id" in query
    assert "d.expires_at > @now" in query
    assert "SORT d.created_at DESC" in query
    assert bind["user_id"] == "u-1"
    assert bind["limit"] == 8  # min(recall limit, budget.max_results)


def test_recall_skips_a_drifted_doc():
    db = FakeDb(rows=[_row(kind="mystery"), _row(text="the honest one")])
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    items = asyncio.run(store.recall("u-1", 10, _BUDGET))
    assert [item.text for item in items] == ["the honest one"]


def test_the_deadline_bounds_the_store_call():
    class SlowDb:
        class aql:
            @staticmethod
            def execute(query, count=None, batch_size=None, ttl=None, bind_vars=None):
                import time

                time.sleep(0.2)
                return []

    store = ArangoMemoryStore(SlowDb(), ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    tight = OperationBudget(timeout_ms=1, max_results=8, max_result_bytes=65536)
    with pytest.raises(TimeoutError):
        asyncio.run(store.recall("u-1", 10, tight))


# ---------------------------------------------------------------------
# The wiring: the knobs, the assembly, the composition root
# ---------------------------------------------------------------------


def test_the_builder_builds_the_store_only_when_the_deployment_declares_it(monkeypatch):
    import assembly

    monkeypatch.setattr("arango.ArangoClient", lambda hosts: type("C", (), {"db": lambda self, *a, **k: FakeDb()})())
    enabled = {
        "AGENT_MEMORY_ENABLED": "1",
        "AGENT_MEMORY_TTL_SECONDS": "3600",
        "AGENT_MEMORY_MAX_PER_SCOPE": "50",
    }
    store = assembly.build_memory_store(enabled, lambda: FakeDb())
    assert store is not None
    assert store.ttl_s == 3600 and store.max_per_scope == 50
    disabled = {"AGENT_MEMORY_ENABLED": "0"}
    assert assembly.build_memory_store(disabled, lambda: FakeDb()) is None


def test_the_stateless_adapters_carry_the_store_when_declared(monkeypatch):
    import assembly

    monkeypatch.setattr("arango.ArangoClient", lambda hosts: type("C", (), {"db": lambda self, *a, **k: FakeDb()})())
    env = {
        "AGENT_DOCREPO_URL": "http://docrepo.invalid",
        "TEI_EMBEDDING_ENDPOINT": "http://tei.invalid/embed",
        "TEI_RERANKING_ENDPOINT": "http://tei.invalid/rerank",
        "AGENT_MEMORY_ENABLED": "1",
    }
    adapters = assembly.build_stateless_adapters(env)
    assert adapters.memory_store is not None
    adapters_off = assembly.build_stateless_adapters(
        {key: value for key, value in env.items() if key != "AGENT_MEMORY_ENABLED"}
    )
    assert adapters_off.memory_store is None


def test_the_composition_root_wires_the_store_into_the_orchestrator(monkeypatch, tmp_path):
    """The real `_build_orchestrator` carries the deployment's store: a run
    through the assembled orchestrator recalls AND writes through it."""
    import json
    import logging

    import app as app_module
    from agent.orchestrator import AgentRunRequest
    from conftest import REQUIRED_KNOBS, GOVERNED_CONTEXT, FakeConceptSource, FakeMetadataSource

    for knob in REQUIRED_KNOBS:
        monkeypatch.setenv(knob, "5000")
    catalog = {
        "version": 1,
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

    store = FakeMemoryStoreLocal()
    fake_adapters = type(
        "Adapters",
        (),
        {
            "bind_executor": staticmethod(lambda context, bearer: None),
            "docrepo": FakeMetadataSource(),
            "okf": FakeConceptSource(),
            "legacy_graph_name": "GRAPH",
            "memory_store": store,
        },
    )()
    monkeypatch.setattr(app_module, "build_stateless_adapters", lambda env=None: fake_adapters)

    # The model client is the harness's scripted double (the real client
    # would dial the endpoint at first use): one answer, one judge turn.
    from conftest import ScriptedLoopModel
    from capabilities.model import ModelTurn

    scripted = ScriptedLoopModel((ModelTurn(content="the answer"), ModelTurn(content='{"verdict": "grounded"}')))
    monkeypatch.setattr(app_module, "VllmModelClient", lambda config, transport=None: scripted)

    orchestrator = app_module._build_orchestrator()
    request = AgentRunRequest(question="q", deadline_ms=5000, context=GOVERNED_CONTEXT, bearer="tok-1")
    record = asyncio.run(orchestrator.run(request, sink=lambda _event: None))
    assert record.outcome == "answered"
    assert store.recall_calls and store.written


class FakeMemoryStoreLocal:
    """The store double for the composition-root pin (module-local: the
    conftest FakeMemoryStore belongs to the governed-path suite)."""

    def __init__(self):
        self.written: list = []
        self.recall_calls: list[tuple] = []

    async def recall(self, user_id, limit, budget):
        self.recall_calls.append((user_id, limit))
        return ()

    async def write(self, items, budget):
        self.written.extend(items)
        return len(items)
