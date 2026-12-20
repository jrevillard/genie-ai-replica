# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The real-ArangoDB scaffolding of the agent's store suites.

The model is the fleet's (the shared ``test:integration`` job and its
``tests/integration-helpers/`` scaffolding): a service container runs the
suites against a real engine, and the suites SKIP themselves without
``ARANGO_TEST_URL`` so a bare local run stays green. The CI job refuses a run
where everything skipped (its report check).

The database is a throwaway recreated per session and dropped at the end;
the collections and TTL indexes are provisioned HERE from the migrate tier's
own manifest (components/gov-chat-backend/scripts/run-store/manifest.json,
read by 000-provision-agent-store.js): the suites then prove the adapters
against the schema they will actually meet, not a hand-shaped one. The one
literal left is the memory store's compound index fields, which the manifest
does not declare (they live in the script).
"""

import json
import os
import time
from pathlib import Path

import pytest

from repo_layout import discover_repo_root

# The throwaway database: never the deployment's own name. The lifecycle is
# the shared integration model (tests/integration-helpers/CLAUDE.md): a
# checked stale-drop, a fresh create, a drop at the end. The name is fixed by
# default (the model assumes a per-job service container); a local run beside
# another one on the same server sets ARANGO_TEST_DB to its own name.
ARANGO_TEST_DB = os.environ.get("ARANGO_TEST_DB") or "agent-integration-test"

# The CI service container is RUNNING long before ArangoDB serves.
WAIT_BUDGET_S = 120

# The migrate tier's ONE source: the manifest beside 000-provision-agent-store.js.
# A component-only checkout has no repository root - the suites skip.
REPO_ROOT = discover_repo_root(Path(__file__).resolve().parents[3])
MANIFEST = (
    REPO_ROOT / "components" / "gov-chat-backend" / "scripts" / "run-store" / "manifest.json"
    if REPO_ROOT is not None
    else None
)

TTL_FIELD = "expires_at"
# The manifest lists collections only; the compound memory index is the
# migrate script's own literal, which the memory store demands.
MEMORY_INDEX_FIELDS = ["scope.user_id", "created_at"]


def _schema() -> tuple[tuple[str, ...], tuple[str, ...]]:
    """(agent collections, TTL collections) as the migrate tier declares
    them, read from the manifest so the suite can never validate a stale
    copy. The TTL index is applied to the memory collections AND the TTL
    ones (the script's union rule)."""
    if MANIFEST is None or not MANIFEST.is_file():
        pytest.skip("the run-store manifest is absent from this checkout (component-only layout)")
    manifest = json.loads(MANIFEST.read_text())
    ttl = tuple(dict.fromkeys([*manifest["memoryCollections"], *manifest["ttlCollections"]]))
    return tuple(manifest["agentCollections"]), ttl


def _connect(client, name, user, password):
    """The handle for ``name``: credentials only when a user was given, the
    fleet helper's rule (an arangodb:3.x service started with
    ``ARANGO_NO_AUTH=1`` ignores them anyway)."""
    if user:
        return client.db(name, username=user, password=password)
    return client.db(name)


def _provision(db, collections, ttl_collections) -> None:
    for name in collections:
        if not db.has_collection(name):
            db.create_collection(name)
    memory = db.collection("agentMemories")
    if not any(
        index.get("type") == "persistent" and index.get("fields") == MEMORY_INDEX_FIELDS for index in memory.indexes()
    ):
        memory.add_persistent_index(fields=MEMORY_INDEX_FIELDS)
    for name in ttl_collections:
        collection = db.collection(name)
        if not any(index.get("type") == "ttl" and index.get("fields") == [TTL_FIELD] for index in collection.indexes()):
            collection.add_ttl_index(fields=[TTL_FIELD], expiry_time=0)


@pytest.fixture(scope="session")
def arango_db():
    """A throwaway, provisioned database on a REAL ArangoDB, or a skip."""
    collections, ttl_collections = _schema()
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
    created = False
    try:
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
        # Drop a database left behind by an interrupted run, CHECKED: only its
        # absence is tolerated. A silently failed drop would surface later as an
        # opaque duplicate error, and any create error is fatal by design.
        from arango.exceptions import DatabaseDeleteError

        try:
            system.delete_database(ARANGO_TEST_DB)
        except DatabaseDeleteError as failure:
            if failure.http_code != 404:
                raise RuntimeError(
                    f"dropping a stale {ARANGO_TEST_DB} failed (HTTP {failure.http_code}) - remove it by hand on {url}"
                ) from failure
        system.create_database(ARANGO_TEST_DB)
        created = True
        db = _connect(client, ARANGO_TEST_DB, user, password)
        _provision(db, collections, ttl_collections)
        yield db
    finally:
        try:
            if created:
                system.delete_database(ARANGO_TEST_DB)
        finally:
            client.close()


@pytest.fixture(autouse=True)
def clean_store(arango_db):
    """Every test starts on empty collections: one suite, one store, no
    order coupling."""
    collections, _ = _schema()
    for name in collections:
        arango_db.collection(name).truncate()
    yield
