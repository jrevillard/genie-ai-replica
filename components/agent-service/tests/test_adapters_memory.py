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
import threading
from pathlib import Path

import pytest
from conftest import FakeMemoryStore, assert_module_aql_fakes_faithful

import capabilities.adapters.memory as memory_module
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
        if "REMOVE" in query:
            return None
        # The rows object is returned AS IS — a lazy cursor double stays
        # lazy, so the store's materialization choice is what the pin sees.
        return self.rows


class FakeCollection:
    """The collection double: reports no TTL index until one is added."""

    def __init__(self):
        self.added_indexes: list[dict] = []

    def indexes(self):
        return list(self.added_indexes)

    def add_ttl_index(self, fields=None, expiry_time=None):
        self.added_indexes.append({"type": "ttl", "fields": list(fields), "expiry_time": expiry_time})
        return {"id": "idx1"}

    def add_persistent_index(self, fields=None):
        self.added_indexes.append({"type": "persistent", "fields": list(fields)})
        return {"id": "idx2"}


class FakeDb:
    """The db double: the aql surface plus the collection-admin surface
    the store's bootstrap uses."""

    def __init__(self, rows=None):
        self.aql = FakeAql(rows)
        self._collection = FakeCollection()
        self.calls: list[str] = []
        self._exists = False

    def has_collection(self, name):
        self.calls.append(f"has_collection:{name}")
        return self._exists

    def create_collection(self, name):
        self.calls.append(f"create_collection:{name}")
        self._exists = True
        return self._collection

    def collection(self, name):
        self.calls.append(f"collection:{name}")
        return self._collection


class LazyRows:
    """A cursor double that materializes lazily — each row read records
    the thread that read it (the pagination defect's detector)."""

    def __init__(self, rows):
        self._rows = list(rows)
        self.read_threads: list[int] = []

    def __iter__(self):
        return self

    def __next__(self):
        if not self._rows:
            raise StopIteration
        self.read_threads.append(threading.get_ident())
        return self._rows.pop(0)


def _item(user_id="u-1", repo_ids=(), run_id="run-1", text="Answered run run-1: 1 steps, 0 tool calls, 0 citations."):
    return MemoryItem(
        kind=MemoryKind.EPISODIC,
        text=text,
        provenance=MemoryProvenance(run_id=run_id, tool_calls=0, citations=()),
        scope=MemoryScope(user_id=user_id, repo_ids=repo_ids),
    )


def _row(**overrides):
    doc = {
        "kind": "episodic",
        "text": "an earlier episode",
        "provenance": {"run_id": "run-old", "tool_calls": 1, "citations": []},
        "scope": {"user_id": "u-1", "repo_ids": [], "graph_names": []},
        "created_at": 1.0,
        "expires_at": 2.0,
    }
    doc.update(overrides)
    return doc


# ---------------------------------------------------------------------
# The bootstrap: the store owns its collection and its TTL index
# ---------------------------------------------------------------------


def test_the_store_ensures_its_collection_and_its_indexes_exactly_once():
    db = FakeDb()
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    asyncio.run(store.recall("u-1", 10, _BUDGET))
    asyncio.run(store.recall("u-1", 10, _BUDGET))
    assert db.calls.count("has_collection:agentMemories") == 1
    assert "create_collection:agentMemories" in db.calls
    assert "collection:agentMemories" in db.calls
    assert db._collection.added_indexes == [
        {"type": "ttl", "fields": ["expires_at"], "expiry_time": 0},
        {"type": "persistent", "fields": ["scope.user_id", "created_at"]},
    ]


def test_concurrent_first_calls_bootstrap_once_not_one_outage_each(monkeypatch):
    # The serialization pin (agent.memory review): two first calls racing
    # on a fresh store (the admission lane allows concurrency > 1) take
    # the ensure lock — at most ONE caller is ever inside the bootstrap
    # window, so the loser waits instead of racing it to
    # create_collection and reporting a phantom store outage. The probe
    # counts concurrent deadline windows at the adapter's deadline call:
    # the bootstrap's work runs in a thread (it always yields the loop),
    # so a deleted lock deterministically shows two callers inside at
    # once and this pin red.
    db = FakeDb()
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    inside = 0
    max_inside = 0
    real_within = memory_module.run_within_deadline

    async def counted(work, budget):
        # Only the BOOTSTRAP windows count (entered while ``_ready`` is
        # still False): the queries' deadline windows overlap by design —
        # the concurrency the admission lane allows — and the lock exists
        # for the bootstrap alone.
        nonlocal inside, max_inside
        bootstrap_window = not store._ready
        if bootstrap_window:
            inside += 1
            max_inside = max(max_inside, inside)
        try:
            return await real_within(work, budget)
        finally:
            if bootstrap_window:
                inside -= 1

    monkeypatch.setattr(memory_module, "run_within_deadline", counted)

    async def _race():
        return await asyncio.gather(store.recall("u-1", 10, _BUDGET), store.recall("u-2", 10, _BUDGET))

    items = asyncio.run(_race())
    assert items == [(), ()]
    assert max_inside == 1
    assert db.calls.count("create_collection:agentMemories") == 1


# ---------------------------------------------------------------------
# The write side
# ---------------------------------------------------------------------


def test_write_persists_the_item_with_its_expiry():
    db = FakeDb()
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    asyncio.run(store.write((_item(),), _BUDGET))
    insert_queries = [(query, bind) for query, bind in db.aql.queries if "INSERT" in query]
    assert len(insert_queries) == 1
    query, bind = insert_queries[0]
    assert "FOR d IN @docs INSERT d INTO" in query
    assert bind["docs"][0]["scope"] == {"user_id": "u-1", "repo_ids": [], "graph_names": []}
    assert bind["docs"][0]["text"] == _item().text
    assert bind["docs"][0]["created_at"] == 1000.0
    assert bind["docs"][0]["expires_at"] == 1000.0 + 604800


def test_write_issues_one_cap_bounded_prune_statement_per_writer():
    # ONE prune statement per writer: the keep list and the REMOVE run
    # under the query's own snapshot, so a concurrent insert cannot fall
    # into the window between "read the keep list" and "delete the rest".
    # (The pin proves the statement is FORMED to prune — binds and both
    # conditions; the execution semantics are the platform's.)
    db = FakeDb()
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=7, now=lambda: 1000.0)
    asyncio.run(store.write((_item(),), _BUDGET))
    prune_queries = [(query, bind) for query, bind in db.aql.queries if "REMOVE" in query]
    assert len(prune_queries) == 1
    query, bind = prune_queries[0]
    assert "LIMIT @cap RETURN x._id" in query
    assert "d.expires_at <= @now" in query
    assert "d._id NOT IN keep" in query
    assert bind == {"user_id": "u-1", "cap": 7, "now": 1000.0}


def test_write_respects_the_budget_result_count():
    db = FakeDb()
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    items = tuple(_item(run_id=f"run-{index}") for index in range(5))
    tight = OperationBudget(timeout_ms=5000, max_results=3, max_result_bytes=65536)
    asyncio.run(store.write(items, tight))
    # The batch is ONE statement regardless of the item count — a write
    # pays one round trip and one deadline window, never one per item.
    insert_queries = [(query, bind) for query, bind in db.aql.queries if "INSERT" in query]
    assert len(insert_queries) == 1
    assert len(insert_queries[0][1]["docs"]) == 3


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
    # The recall volume is the LIMIT the caller asked for — the knob is
    # the bound, not the operation budget's result-count reading.
    assert bind["limit"] == 10


def test_recall_materializes_the_cursor_off_the_event_loop():
    # python-arango fetches past the first page with blocking calls: the
    # rows are materialized INSIDE the worker thread, never on the loop.
    db = FakeDb()
    lazy = LazyRows([_row(), _row(text="a second episode")])
    db.aql.rows = lazy
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    items = asyncio.run(store.recall("u-1", 10, _BUDGET))
    assert len(items) == 2
    assert lazy.read_threads, "the rows were never iterated"
    assert all(ident != threading.get_ident() for ident in lazy.read_threads)


def test_recall_skips_a_drifted_doc():
    db = FakeDb(rows=[_row(kind="mystery"), _row(text="the honest one")])
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    items = asyncio.run(store.recall("u-1", 10, _BUDGET))
    assert [item.text for item in items] == ["the honest one"]


def test_a_pre_rename_doc_skips_by_the_drift_rule():
    """The scope's compartments were renamed (a single ``repos`` tuple
    mixed the two namespaces — the read-time union that was the leak)
    before any deployment carried memories. A doc still in the
    pre-rename shape fails the item validation and skips — the adapter's
    drifted-doc rule, belt-and-suspenders for stores that predate no
    deployment."""
    db = FakeDb(rows=[_row(), _row(scope={"user_id": "u-1", "repos": ["GRAPH"]}, text="the pre-rename one")])
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    items = asyncio.run(store.recall("u-1", 10, _BUDGET))
    assert [item.text for item in items] == ["an earlier episode"]


def test_the_deadline_bounds_the_store_call():
    class SlowDb:
        def has_collection(self, name):
            return True

        def collection(self, name):
            return FakeCollection()

        class aql:
            @staticmethod
            def execute(query, count=None, batch_size=None, ttl=None, bind_vars=None):
                import time

                time.sleep(0.05)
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
    store = assembly.build_memory_store(enabled, db_factory=lambda: FakeDb())
    assert store is not None
    assert store.ttl_s == 3600 and store.max_per_scope == 50
    spelled_true = dict(enabled, AGENT_MEMORY_ENABLED="true")
    assert assembly.build_memory_store(spelled_true, db_factory=lambda: FakeDb()) is not None
    disabled = {"AGENT_MEMORY_ENABLED": "0"}
    assert assembly.build_memory_store(disabled, db_factory=lambda: FakeDb()) is None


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
    through the assembled orchestrator recalls AND writes through it, under
    the memory leg's OWN budget."""
    import json

    from conftest import GOVERNED_CONTEXT, REQUIRED_KNOBS, adapters_stub

    import app as app_module
    from agent.orchestrator import AgentRunRequest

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

    store = FakeMemoryStore()
    fake_adapters = adapters_stub(memory_store=store)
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
    # The memory leg runs under its OWN budget, not the tool budget: the
    # recalled and written calls carry the memory timeout (default 2000).
    recall_user, recall_limit, recall_timeout = store.recall_calls[0]
    assert (recall_user, recall_limit) == ("u-1", 10)
    assert recall_timeout == 2000
    assert store.write_timeouts == [2000]
