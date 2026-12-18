# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The memory store against a REAL ArangoDB: the round trip, the partition,
the expiry on both axes and the cap, over the schema the migrate tier
provisions.

The unit suite (tests/test_adapters_memory.py) pins the AQL by fake; here the
engine answers it, so a query that only looked right against a double is the
defect this suite exists to catch.
"""

import asyncio
import time

from capabilities.adapters.arangodb.memory import ArangoMemoryStore
from capabilities.contract import OperationBudget
from capabilities.memory import MemoryItem, MemoryKind, MemoryProvenance, MemoryScope

BUDGET = OperationBudget(timeout_ms=5000, max_results=16, max_result_bytes=65536)


class Clock:
    """The adapter's injectable clock, ticked between writes: ``created_at``
    is what the recall sorts on, and a wall-clock sleep both blocked and
    flaked when two writes landed in the same clock tick."""

    def __init__(self):
        self.now = time.time()

    def __call__(self):
        return self.now

    def tick(self, seconds=1.0):
        self.now += seconds


def store(db, *, ttl_s=3600, max_per_scope=10, now=None):
    return ArangoMemoryStore(db, ttl_s=ttl_s, max_per_scope=max_per_scope, now=now or time.time)


def item(text, *, user="user-1"):
    return MemoryItem(
        kind=MemoryKind.EPISODIC,
        text=text,
        provenance=MemoryProvenance(run_id="run-1", tool_calls=1),
        scope=MemoryScope(user_id=user),
    )


def test_require_provisioned_accepts_the_provisioned_store(arango_db):
    store(arango_db).require_provisioned()


def test_round_trip_is_newest_first_and_field_faithful(arango_db):
    clock = Clock()
    adapter = store(arango_db, now=clock)
    asyncio.run(adapter.write((item("older"),), BUDGET))
    clock.tick()
    asyncio.run(adapter.write((item("newer"),), BUDGET))
    recalled = asyncio.run(adapter.recall("user-1", 10, BUDGET))
    assert [entry.text for entry in recalled] == ["newer", "older"]
    assert recalled[0].kind is MemoryKind.EPISODIC
    assert recalled[0].provenance.run_id == "run-1"
    assert recalled[0].scope.user_id == "user-1"


def test_recall_is_partitioned_per_user(arango_db):
    adapter = store(arango_db)
    asyncio.run(adapter.write((item("mine"),), BUDGET))
    asyncio.run(adapter.write((item("theirs", user="user-2"),), BUDGET))
    assert [entry.text for entry in asyncio.run(adapter.recall("user-1", 10, BUDGET))] == ["mine"]
    assert [entry.text for entry in asyncio.run(adapter.recall("user-2", 10, BUDGET))] == ["theirs"]


def test_an_expired_doc_is_never_served(arango_db):
    """The recall filter, independent of the TTL monitor's timing: the
    expired doc is inserted directly and stays in the collection."""
    now = time.time()
    arango_db.collection("agentMemories").insert(
        {
            "kind": "episodic",
            "text": "stale",
            "provenance": {"run_id": "run-0", "tool_calls": 0, "citations": []},
            "scope": {"user_id": "user-1", "repo_ids": [], "graph_names": []},
            "created_at": now - 100,
            "expires_at": now - 10,
        }
    )
    assert asyncio.run(store(arango_db).recall("user-1", 10, BUDGET)) == ()


def test_the_per_user_cap_evicts_the_oldest(arango_db):
    clock = Clock()
    adapter = store(arango_db, max_per_scope=2, now=clock)
    for text in ("first", "second", "third"):
        asyncio.run(adapter.write((item(text),), BUDGET))
        clock.tick()
    recalled = asyncio.run(adapter.recall("user-1", 10, BUDGET))
    assert [entry.text for entry in recalled] == ["third", "second"]


def test_a_drifted_doc_is_skipped_and_recall_lives(arango_db):
    now = time.time()
    arango_db.collection("agentMemories").insert(
        {
            # No kind, no provenance: the item validation refuses it.
            "text": "drifted",
            "scope": {"user_id": "user-1"},
            "created_at": now,
            "expires_at": now + 3600,
        }
    )
    adapter = store(arango_db)
    asyncio.run(adapter.write((item("valid"),), BUDGET))
    assert [entry.text for entry in asyncio.run(adapter.recall("user-1", 10, BUDGET))] == ["valid"]
