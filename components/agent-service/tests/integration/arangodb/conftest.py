# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The real-ArangoDB scaffolding of the agent's store suites.

The model is the fleet's (the shared ``test:integration`` job and its
``tests/integration-helpers/`` scaffolding): a service container runs the
suites against a real engine, and the suites SKIP themselves without
``ARANGO_TEST_URL`` so a bare local run stays green. The CI job refuses a run
with any pending test (``tests/integration-helpers/check_report.py``).

The throwaway-database lifecycle (wait, checked stale-drop, create, after-run
drop) is the shared Python twin of ``arango.js``
(``tests/integration-helpers/arango.py``), not re-implemented here. The store's
schema is provisioned by the REAL migrate-tier script
(``components/gov-chat-backend/scripts/run-store/000-provision-agent-store.js``,
through ``tests/integration-helpers/agent_store_provision.js``), so the suites
prove the adapters against the schema the deployment creates, not a hand-written
copy of its index list. The throwaway database name is fixed by default; a
local run beside another one on the same server sets ``ARANGO_TEST_DB`` to its
own name.
"""

import functools
import importlib.util
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from repo_layout import discover_repo_root

ARANGO_TEST_DB = os.environ.get("ARANGO_TEST_DB") or "agent-integration-test"

# The migrate tier's ONE source: the manifest beside 000-provision-agent-store.js.
# A component-only checkout has no repository root - the suites skip.
REPO_ROOT = discover_repo_root(Path(__file__).resolve().parents[3])
MANIFEST = (
    REPO_ROOT / "components" / "gov-chat-backend" / "scripts" / "run-store" / "manifest.json"
    if REPO_ROOT is not None
    else None
)
HELPERS_DIR = REPO_ROOT / "tests" / "integration-helpers" if REPO_ROOT is not None else None


@functools.cache
def _collections() -> tuple[str, ...]:
    """The agent collections the migrate tier declares, read from the manifest
    so the suites' per-test truncation can never drift from the store."""
    if MANIFEST is None or not MANIFEST.is_file():
        pytest.skip("the run-store manifest is absent from this checkout (component-only layout)")
    return tuple(json.loads(MANIFEST.read_text())["agentCollections"])


def _load_helper():
    path = HELPERS_DIR / "arango.py" if HELPERS_DIR is not None else None
    if path is None or not path.is_file():
        pytest.skip("the shared integration-helpers are absent from this checkout")
    spec = importlib.util.spec_from_file_location("integration_helpers_arango", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _provision(database: str) -> None:
    """Provision the store's schema into the throwaway database with the REAL
    migrate-tier provisioner."""
    node = shutil.which("node")
    bridge = HELPERS_DIR / "agent_store_provision.js" if HELPERS_DIR is not None else None
    if node is None or bridge is None or not bridge.is_file():
        raise RuntimeError(
            "the agent store provisioning bridge needs node and tests/integration-helpers/agent_store_provision.js"
        )
    env = {**os.environ, "ARANGO_TEST_DB": database}
    completed = subprocess.run([node, str(bridge)], env=env, capture_output=True, text=True, timeout=120)
    if completed.returncode != 0:
        raise RuntimeError(
            f"provisioning the agent store schema failed (exit {completed.returncode}): "
            f"{(completed.stderr or completed.stdout).strip()}"
        )


@pytest.fixture(scope="session")
def arango_db():
    """A throwaway, provisioned database on a REAL ArangoDB, or a skip."""
    _collections()
    url = os.environ.get("ARANGO_TEST_URL")
    if not url:
        pytest.skip("ARANGO_TEST_URL is unset: the real-ArangoDB suites skip (point it at a server to run them)")
    helper = _load_helper()
    user = os.environ.get("ARANGO_TEST_USER") or ""
    password = os.environ.get("ARANGO_TEST_PASSWORD") or ""
    headers = helper.auth_header(user, password)
    from arango import ArangoClient

    helper.wait_for_server(url, headers)
    # A bounded per-call timeout: a port-forward or service container that
    # answers the TCP connect but never the HTTP read must fail one call, not
    # hang the suite past its wait budget.
    client = ArangoClient(hosts=url, request_timeout=10)
    created = False
    try:
        helper.recreate_database(url, ARANGO_TEST_DB, headers)
        created = True
        _provision(ARANGO_TEST_DB)
        yield helper.database_handle(client, ARANGO_TEST_DB, user, password)
    finally:
        try:
            client.close()
        finally:
            if created:
                helper.drop_database(url, ARANGO_TEST_DB, headers)


@pytest.fixture(autouse=True)
def clean_store(arango_db):
    """Every test starts on empty collections: one suite, one store, no
    order coupling."""
    for name in _collections():
        arango_db.collection(name).truncate()
    yield
