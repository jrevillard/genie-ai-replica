# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The real-ArangoDB scaffolding of the agent's store suites.

The model is the fleet's (``test:backend-arango`` / ``test:okf-server-arango``):
a service container runs the suites against a real engine, and the suites
SKIP themselves without ``ARANGO_TEST_URL`` so a bare local run stays green.
The CI job refuses a run where everything skipped (its report check).

The database is a throwaway recreated per session and dropped at the end;
the collections and indexes are provisioned HERE exactly as the deployment's
migrate tier provisions them (components/gov-chat-backend/scripts/run-store/
000-provision-agent-store.js reads the same manifest): the suites then prove
the adapters against the schema they will actually meet, not a hand-shaped
one.
"""

import os
import time
import uuid

import pytest

# The throwaway database, UNIQUE per run: two integration runs against the
# same server (two worktrees, a local run beside an agent) must not delete
# each other's database on entry. Never the deployment's own name. A run
# killed before its teardown leaves an orphan ``agent-integration-test-*``
# database on a long-lived shared server - sweep those by hand (CI's service
# containers are ephemeral, so CI is unaffected).
ARANGO_TEST_DB = f"agent-integration-test-{os.getpid()}-{uuid.uuid4().hex[:8]}"

# The CI service container is RUNNING long before ArangoDB serves.
WAIT_BUDGET_S = 120

# The migrate tier's collections and indexes (the manifest beside
# 000-provision-agent-store.js): every collection exists; the TTL index on
# ``expires_at`` is the erasure of the run evidence, the pause records and
# the usage ledger; the memory store additionally demands the compound
# persistent index its recall and prune sort on.
AGENT_COLLECTIONS = (
    "agentMemories",
    "agentLaneSlots",
    "agentPauses",
    "agentRuns",
    "agentUsage",
    "agentToolAudit",
)
TTL_COLLECTIONS = ("agentMemories", "agentPauses", "agentRuns", "agentUsage", "agentToolAudit")
MEMORY_INDEX_FIELDS = ["scope.user_id", "created_at"]
TTL_FIELD = "expires_at"


def _connect(client, name, user, password):
    """The handle for ``name``: credentials only when a user was given, the
    fleet helper's rule (an arangodb:3.x service started with
    ``ARANGO_NO_AUTH=1`` ignores them anyway)."""
    if user:
        return client.db(name, username=user, password=password)
    return client.db(name)


def _provision(db) -> None:
    for name in AGENT_COLLECTIONS:
        if not db.has_collection(name):
            db.create_collection(name)
    memory = db.collection("agentMemories")
    if not any(
        index.get("type") == "persistent" and index.get("fields") == MEMORY_INDEX_FIELDS for index in memory.indexes()
    ):
        memory.add_persistent_index(fields=MEMORY_INDEX_FIELDS)
    for name in TTL_COLLECTIONS:
        collection = db.collection(name)
        if not any(index.get("type") == "ttl" and index.get("fields") == [TTL_FIELD] for index in collection.indexes()):
            collection.add_ttl_index(fields=[TTL_FIELD], expiry_time=0)


@pytest.fixture(scope="session")
def arango_db():
    """A throwaway, provisioned database on a REAL ArangoDB, or a skip."""
    url = os.environ.get("ARANGO_TEST_URL")
    if not url:
        pytest.skip("ARANGO_TEST_URL is unset: the real-ArangoDB suites skip (point it at a server to run them)")
    from arango import ArangoClient

    user = os.environ.get("ARANGO_TEST_USER") or ""
    password = os.environ.get("ARANGO_TEST_PASSWORD") or ""
    # A bounded per-call timeout: a port-forward or service container that
    # answers the TCP connect but never the HTTP read must fail one call, not
    # hang the suite past its wait budget.
    client = ArangoClient(hosts=url, request_timeout=10)
    system = _connect(client, "_system", user, password)
    deadline = time.monotonic() + WAIT_BUDGET_S
    while True:
        try:
            system.version()
            break
        except Exception as failure:  # noqa: BLE001 - any refusal while starting is "not serving yet"
            if time.monotonic() >= deadline:
                raise RuntimeError(
                    f"ArangoDB at {url} did not answer within {WAIT_BUDGET_S}s: {type(failure).__name__}: {failure}"
                ) from failure
            time.sleep(1)
    if system.has_database(ARANGO_TEST_DB):
        system.delete_database(ARANGO_TEST_DB)
    system.create_database(ARANGO_TEST_DB)
    db = _connect(client, ARANGO_TEST_DB, user, password)
    _provision(db)
    try:
        yield db
    finally:
        try:
            system.delete_database(ARANGO_TEST_DB)
        finally:
            client.close()


@pytest.fixture(autouse=True)
def clean_store(arango_db):
    """Every test starts on empty collections: one suite, one store, no
    order coupling."""
    for name in AGENT_COLLECTIONS:
        arango_db.collection(name).truncate()
    yield
