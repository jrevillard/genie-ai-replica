# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The loop's persisted run lifecycle against a REAL ArangoDB, driven through
the core collaborator (``agent.run_store.RunAudit``) rather than the adapter's
methods: the run opens, each dispatched call writes its row, the terminal write
carries the MAC'd count, and the reader judges the result.

This is the state-transition half of the connector suite: the rows are built
by the code the loop calls, and only the store is real.
"""

import asyncio
import time

from agent.run_store import RunAudit, RunRecord
from capabilities.adapters.arangodb.cursor import materialize
from capabilities.adapters.arangodb.run_store import ArangoRunStore
from capabilities.model import ToolCallRequest

AUDIT_KEY = "integration-audit-key"
RUN = "run-lifecycle"
BINDING = "https://keycloak.example/realms/genie#user-1"
RETENTION_S = 900


def audit(store):
    return RunAudit(
        store,
        run_id=RUN,
        caller_identity=BINDING,
        idempotency_carry=None,
        retention_s=RETENTION_S,
    )


def dispatch(audit, *, call_id, payload, idempotency_key=None):
    asyncio.run(
        audit.record_call(
            ToolCallRequest(call_id=call_id, name="search_knowledge", arguments={"query": call_id}),
            payload,
            duration_ms=2.0,
            bytes=8,
            idempotency_key=idempotency_key,
        )
    )


def test_the_open_dispatch_finalize_finish_cycle_is_green(arango_db):
    store = ArangoRunStore(arango_db, audit_key=AUDIT_KEY)
    now = time.time()
    asyncio.run(store.start_run(RunRecord(run_id=RUN, started_at=now, pipeline="errand", expires_at=now + RETENTION_S)))
    collaborator = audit(store)
    dispatch(collaborator, call_id="call-ok", payload={"hits": []})
    dispatch(collaborator, call_id="call-error", payload={"error": {"code": "TIMEOUT"}})
    count = asyncio.run(store.finalize_audit(RUN))
    assert count == 2
    asyncio.run(
        store.finish_run(
            RUN,
            outcome="ok",
            finished_at=time.time(),
            last_seq=4,
            execution_versions={"agent-service": "0.1.0"},
            audit_call_count=count,
        )
    )
    verdict = asyncio.run(store.verify_run_audit(RUN))
    assert verdict.ok, verdict.failures
    rows = materialize(
        arango_db.aql.execute(
            "FOR d IN agentToolAudit FILTER d.run_id == @run SORT d.rank RETURN d", bind_vars={"run": RUN}
        )
    )
    assert [row["outcome"] for row in rows] == ["ok", "error"]
    assert rows[1]["error_code"] == "TIMEOUT"


def test_an_approved_dispatch_records_the_approver_and_the_key(arango_db):
    """RunAudit's own contract: the approval facts ride exactly when a key
    resolved, and the approver is the validated caller identity. The
    at-rest encryption is the adapter's contract, proven in test_run_store."""
    store = ArangoRunStore(arango_db, audit_key=AUDIT_KEY)
    now = time.time()
    asyncio.run(store.start_run(RunRecord(run_id=RUN, started_at=now, pipeline="errand", expires_at=now + RETENTION_S)))
    dispatch(audit(store), call_id="call-approved", payload={"done": True}, idempotency_key="idem-1")
    row = arango_db.collection("agentToolAudit").get(f"{RUN}:0")
    assert row["approved_by"] == BINDING
    assert row["idempotency_key"] == "idem-1"
