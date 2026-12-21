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
from conftest import FakeMemoryStore, FakePauseStore, FakeRunStore, assert_module_aql_fakes_faithful
from fixtures.local_lane import LocalLane

from capabilities.adapters.arangodb.memory import ArangoMemoryStore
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


PROVISIONED_INDEXES = [
    {"type": "ttl", "fields": ["expires_at"], "expiry_time": 0},
    {"type": "persistent", "fields": ["scope.user_id", "created_at"]},
]


class FakeCollection:
    """The collection double: the indexes the migrate tier provisioned."""

    def __init__(self, indexes=None):
        self._indexes = list(PROVISIONED_INDEXES if indexes is None else indexes)

    def indexes(self):
        return list(self._indexes)


class FakeDb:
    """The db double: the aql surface plus the store's schema surface
    (read-only - the migrate tier provisions, the store only demands)."""

    def __init__(self, rows=None, *, exists=True, indexes=None, schema_error=None):
        self.aql = FakeAql(rows)
        self._collection = FakeCollection(indexes)
        self.calls: list[str] = []
        self._exists = exists
        self._schema_error = schema_error

    def has_collection(self, name):
        self.calls.append(f"has_collection:{name}")
        if self._schema_error is not None:
            raise self._schema_error
        return self._exists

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
# The store is DEMANDED, never created (ADR-017 D2)
# ---------------------------------------------------------------------


def test_a_provisioned_store_passes_the_demand():
    db = FakeDb()
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    store.require_provisioned()
    assert db.calls == ["has_collection:agentMemories", "collection:agentMemories"]


def test_a_missing_collection_is_refused_by_name():
    # The migrate tier provisions the collection; a deployment missing it
    # is misprovisioned, and the boot must say WHICH piece is missing and
    # WHERE it comes from - never create it (the anti-pattern ADR-017 D2
    # forbids: the runtime schema write under a privileged credential).
    db = FakeDb(exists=False)
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    with pytest.raises(ValueError, match="agentMemories.*migrate tier"):
        store.require_provisioned()
    assert "create_collection:agentMemories" not in db.calls


@pytest.mark.parametrize(
    "indexes, missing",
    [
        ([{"type": "persistent", "fields": ["scope.user_id", "created_at"]}], "ttl"),
        ([{"type": "ttl", "fields": ["expires_at"], "expiry_time": 0}], "persistent"),
    ],
)
def test_a_missing_index_is_refused_by_name(indexes, missing):
    # The TTL index retires expired docs; the compound index keeps the
    # recall and the prune bounded to ONE user's compartment. Either one
    # missing is a deployment defect: the store refuses and names it.
    db = FakeDb(indexes=indexes)
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    with pytest.raises(ValueError, match=f"{missing} index.*migrate tier"):
        store.require_provisioned()


def test_an_unreachable_store_is_refused_by_name_never_the_driver_error():
    # A missing database, an auth refusal or an unreachable server all
    # surface as a driver exception from the first call: the demand
    # converts it to the honest ValueError naming the store and the
    # migrate tier, so the run surface's 503 does not leak a driver
    # traceback and the operator reads the remedy.
    db = FakeDb(schema_error=RuntimeError("database not found"))
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    with pytest.raises(ValueError, match="not usable.*migrate tier") as raised:
        store.require_provisioned()
    assert isinstance(raised.value.__cause__, RuntimeError)


def test_an_unreachable_store_mid_read_is_refused_too():
    # The connection can die BETWEEN the collection probe and the index
    # read: the second read converts the same way - a driver exception
    # escaping here reaches the run surface as an unmapped 500 instead of
    # the named 503.

    class DyingCollection:
        def indexes(self):
            raise ConnectionError("connection lost")

    class DyingDb(FakeDb):
        def collection(self, name):
            return DyingCollection()

    store = ArangoMemoryStore(DyingDb(), ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    with pytest.raises(ValueError, match="not usable.*migrate tier") as raised:
        store.require_provisioned()
    assert isinstance(raised.value.__cause__, ConnectionError)


def test_the_query_path_never_touches_the_schema():
    # The demand is the ASSEMBLY's (once, at build); the per-call path is
    # pure AQL - a recall or a write that probed the schema would pay a
    # round trip per call and could re-create what D2 forbids.
    db = FakeDb(rows=[_row()])
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    asyncio.run(store.recall("u-1", 10, _BUDGET))
    asyncio.run(store.write((_item(),), _BUDGET))
    assert db.calls == []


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


def test_a_cursorless_answer_at_recall_is_an_empty_recall():
    # A driver that answers None instead of a cursor (a future driver, a
    # double) is an EMPTY answer: recall returns nothing, never a TypeError.
    db = FakeDb(rows=[_row()])
    db.aql.rows = None
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    assert asyncio.run(store.recall("u-1", 10, _BUDGET)) == ()


def test_recall_skips_a_drifted_doc():
    """One rule, two drift causes: a doc whose fields no longer validate
    skips. The pre-rename scope shape (a single ``repos`` tuple mixing
    the two namespaces) rides the same rule — no store ever carried it,
    the skip is belt-and-suspenders."""
    db = FakeDb(
        rows=[
            _row(),
            _row(kind="mystery", text="the honest one"),
            _row(scope={"user_id": "u-1", "repos": ["GRAPH"]}, text="the pre-rename one"),
        ]
    )
    store = ArangoMemoryStore(db, ttl_s=604800, max_per_scope=100, now=lambda: 1000.0)
    items = asyncio.run(store.recall("u-1", 10, _BUDGET))
    assert [item.text for item in items] == ["an earlier episode"]


def test_the_deadline_bounds_the_store_call():
    class SlowDb:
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

    monkeypatch.setattr(
        "arango.ArangoClient", lambda hosts, **kw: type("C", (), {"db": lambda self, *a, **k: FakeDb()})()
    )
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

    monkeypatch.setattr(
        "arango.ArangoClient", lambda hosts, **kw: type("C", (), {"db": lambda self, *a, **k: FakeDb()})()
    )
    env = {
        "AGENT_DOCREPO_URL": "http://docrepo.invalid",
        "AGENT_RETRIEVAL_SERVICE_URL": "http://retrieval.invalid",
        "AGENT_MEMORY_ENABLED": "1",
    }
    adapters = assembly.build_stateless_adapters(env)
    assert adapters.memory_store is not None
    adapters_off = assembly.build_stateless_adapters(
        {key: value for key, value in env.items() if key != "AGENT_MEMORY_ENABLED"}
    )
    assert adapters_off.memory_store is None


def test_the_assembly_refuses_a_misprovisioned_store_by_name(monkeypatch):
    # ADR-017 D2: the agent fails fast on a missing store and never
    # creates schema itself. The refusal happens at the ASSEMBLY (the boot
    # of the run surface), names the missing piece, and the run surface's
    # existing ValueError -> 503 branch carries it.
    import assembly

    monkeypatch.setattr(
        "arango.ArangoClient", lambda hosts, **kw: type("C", (), {"db": lambda self, *a, **k: FakeDb(exists=False)})()
    )
    env = {
        "AGENT_DOCREPO_URL": "http://docrepo.invalid",
        "AGENT_RETRIEVAL_SERVICE_URL": "http://retrieval.invalid",
        "AGENT_MEMORY_ENABLED": "1",
    }
    with pytest.raises(ValueError, match="agentMemories.*migrate tier"):
        assembly.build_stateless_adapters(env)


def test_the_client_carries_a_short_request_timeout(monkeypatch):
    # The store's demand runs at the first request against a possibly
    # unreachable store: the driver's default per-call timeout (60 s, with
    # retries) would stall the first run for minutes. The assembly pins a
    # short bound on the store's client only.
    import arango

    import assembly

    seen: list[dict] = []

    class Client:
        def __init__(self, hosts, **kwargs):
            seen.append({"hosts": hosts, **kwargs})

        def db(self, name, **kwargs):
            return FakeDb()

    monkeypatch.setattr(arango, "ArangoClient", Client)
    assembly._arango_db_factory(
        assembly.ArangoConfig.load({"ARANGO_URL": "http://arango.invalid:8529"}),
        request_timeout=assembly.ARANGO_REQUEST_TIMEOUT_S,
    )
    assert seen[0].get("request_timeout") == assembly.ARANGO_REQUEST_TIMEOUT_S
    assert assembly.ARANGO_REQUEST_TIMEOUT_S <= 10  # a SHORT bound, not merely a bound


def test_the_corpus_adapters_read_the_corpus_database_and_the_store_writes_its_own(monkeypatch):
    # ADR-017 D2: one credential, two databases. Since the corpus split the
    # corpus is retrieval-service's - the agent's own handle is the store's,
    # and the chunk read no longer opens a corpus handle at all.
    import arango

    import assembly

    opened: list[str] = []

    class Client:
        def __init__(self, hosts, **kwargs):
            self.hosts = hosts

        def db(self, name, **kwargs):
            opened.append(name)
            return FakeDb()

    monkeypatch.setattr(arango, "ArangoClient", Client)
    env = {
        "AGENT_DOCREPO_URL": "http://docrepo.invalid",
        "AGENT_RETRIEVAL_SERVICE_URL": "http://retrieval.invalid",
        "AGENT_MEMORY_ENABLED": "1",
        "ARANGO_DB": "genie-agent",
    }
    adapters = assembly.build_stateless_adapters(env)
    # The store's handle opens at assembly (its schema is demanded there);
    # the pause store builds at the RUN surface's assembly beside the lane,
    # not here (no probe demands a pause).
    assert opened == ["genie-agent"]
    # The legacy read goes through the retrieval-service adapter, which opens
    # no Arango handle at all - only the store's exists.
    from capabilities.adapters.retrieval_service.retrieval_service import RetrievalServiceAdapter

    assert isinstance(adapters.chunks, RetrievalServiceAdapter)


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

    store = FakeMemoryStore()
    fake_adapters = adapters_stub(memory_store=store)
    monkeypatch.setattr(app_module, "build_stateless_adapters", lambda env=None: fake_adapters)
    monkeypatch.setattr(app_module, "build_admission_lane", lambda env=None: LocalLane(1))
    # The pause store builds beside the lane at the RUN surface's assembly
    # (ADR-017 D3); the test stubs it the same way.
    monkeypatch.setattr(app_module, "build_pause_store", lambda env=None: FakePauseStore())
    monkeypatch.setattr(app_module, "build_run_store", lambda env=None: FakeRunStore())

    # The model client is the harness's scripted double (the real client
    # would dial the endpoint at first use): one answer, one judge turn.
    from conftest import ScriptedLoopModel

    from capabilities.model import ModelTurn

    scripted = ScriptedLoopModel((ModelTurn(content="the answer"), ModelTurn(content='{"verdict": "grounded"}')))
    monkeypatch.setattr(app_module, "VllmModelClient", lambda config, transport=None: scripted)

    orchestrator = app_module._build_orchestrator()
    request = AgentRunRequest(
        question="q", deadline_ms=5000, context=GOVERNED_CONTEXT, caller_identity="u-1", bearer="tok-1"
    )
    record = asyncio.run(orchestrator.run(request, sink=lambda _event: None))
    assert record.outcome == "answered"
    assert store.recall_calls and store.written
    # The memory leg runs under its OWN budget, not the tool budget: the
    # recalled and written calls carry the memory timeout (default 2000).
    recall_user, recall_limit, recall_timeout = store.recall_calls[0]
    assert (recall_user, recall_limit) == ("u-1", 10)
    assert recall_timeout == 2000
    assert store.write_timeouts == [2000]
