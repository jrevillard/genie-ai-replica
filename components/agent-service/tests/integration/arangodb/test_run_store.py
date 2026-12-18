# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The run store against a REAL ArangoDB: the persisted run evidence and the
integrity reader that judges it (ADR-018 R9).

The unit suite pins the MAC material and the AQL by fake; here the engine
stores the rows, so the reader's reds are proven on real tampering (a modified
row, a deleted row, a forged row) instead of on a hand-built dict.
"""

import asyncio
import time

from agent.run_store import RunRecord, RunUsageEntry, ToolAuditEntry
from capabilities.adapters.arangodb.run_store import ArangoRunStore

AUDIT_KEY = "integration-audit-key"
RUN = "run-1"
BINDING = "https://keycloak.example/realms/genie#user-1"


def store(db):
    return ArangoRunStore(db, audit_key=AUDIT_KEY)


def start(adapter, run_id=RUN):
    now = time.time()
    asyncio.run(adapter.start_run(RunRecord(run_id=run_id, started_at=now, pipeline="errand", expires_at=now + 3600)))


def call(adapter, rank, *, run_id=RUN, approved=False):
    now = time.time()
    asyncio.run(
        adapter.record_tool_call(
            ToolAuditEntry(
                run_id=run_id,
                call_id=f"call-{rank}",
                tool="search_knowledge",
                outcome="ok",
                error_code=None,
                duration_ms=1.5,
                bytes=10 + rank,
                dispatched_at=now,
                expires_at=now + 3600,
                arguments={"query": f"secret-query-{rank}"},
                idempotency_key="idem-1" if approved else None,
                approved_by=BINDING if approved else None,
                approved_at=now if approved else None,
            )
        )
    )


def finish(adapter, count, run_id=RUN):
    asyncio.run(
        adapter.finish_run(
            run_id,
            outcome="ok",
            finished_at=time.time(),
            last_seq=7,
            execution_versions={"agent-service": "0.1.0"},
            audit_call_count=count,
        )
    )


def finished_store(db, rows=3):
    adapter = store(db)
    start(adapter)
    for rank in range(rows):
        call(adapter, rank)
    count = asyncio.run(adapter.finalize_audit(RUN))
    assert count == rows
    finish(adapter, count)
    return adapter


def test_require_provisioned_accepts_the_provisioned_store(arango_db):
    store(arango_db).require_provisioned()


def test_the_audit_rows_take_contiguous_ranks_and_the_reader_is_green(arango_db):
    adapter = store(arango_db)
    start(adapter)
    ranks = []
    for _ in range(3):
        ranks.append(
            asyncio.run(
                adapter.record_tool_call(
                    ToolAuditEntry(
                        run_id=RUN,
                        call_id=f"call-{len(ranks)}",
                        tool="search_knowledge",
                        outcome="ok",
                        error_code=None,
                        duration_ms=1.0,
                        bytes=1,
                        dispatched_at=time.time(),
                        expires_at=time.time() + 3600,
                        arguments={"query": "q"},
                    )
                )
            )
        )
    assert ranks == [0, 1, 2]
    assert asyncio.run(adapter.finalize_audit(RUN)) == 3
    finish(adapter, 3)
    verdict = asyncio.run(adapter.verify_run_audit(RUN))
    assert verdict.ok, verdict.failures
    assert verdict.expected_count == 3
    assert verdict.rows_checked == 3


def test_a_run_that_never_finalized_is_red(arango_db):
    adapter = store(arango_db)
    start(adapter)
    call(adapter, 0)
    verdict = asyncio.run(adapter.verify_run_audit(RUN))
    assert not verdict.ok
    assert any("never finalized" in failure for failure in verdict.failures)


def test_an_absent_run_record_is_red(arango_db):
    verdict = asyncio.run(store(arango_db).verify_run_audit("no-such-run"))
    assert not verdict.ok
    assert any("absent" in failure for failure in verdict.failures)


def test_a_modified_row_is_red(arango_db):
    adapter = finished_store(arango_db)
    arango_db.collection("agentToolAudit").update({"_key": f"{RUN}:1", "bytes": 999})
    verdict = asyncio.run(adapter.verify_run_audit(RUN))
    assert not verdict.ok
    assert any("rank=1" in failure and "MAC does not verify" in failure for failure in verdict.failures)


def test_a_deleted_row_is_red(arango_db):
    adapter = finished_store(arango_db)
    arango_db.collection("agentToolAudit").delete(f"{RUN}:1")
    verdict = asyncio.run(adapter.verify_run_audit(RUN))
    assert not verdict.ok
    assert any("not contiguous" in failure for failure in verdict.failures)


def test_a_forged_row_is_red(arango_db):
    adapter = finished_store(arango_db)
    forged = dict(arango_db.collection("agentToolAudit").get(f"{RUN}:2"))
    forged.pop("_id", None)
    forged.pop("_rev", None)
    forged.update({"_key": f"{RUN}:3", "rank": 3, "row_mac": "forged"})
    arango_db.collection("agentToolAudit").insert(forged)
    verdict = asyncio.run(adapter.verify_run_audit(RUN))
    assert not verdict.ok
    assert any("MAC does not verify" in failure for failure in verdict.failures)
    assert any("do not match the MAC'd call count" in failure for failure in verdict.failures)


def test_a_tampered_call_count_is_red(arango_db):
    adapter = finished_store(arango_db)
    arango_db.collection("agentRuns").update({"_key": RUN, "audit_call_count": 99})
    verdict = asyncio.run(adapter.verify_run_audit(RUN))
    assert not verdict.ok
    assert any("count MAC does not verify" in failure for failure in verdict.failures)


def test_an_approval_gated_row_keeps_its_arguments_encrypted(arango_db):
    adapter = store(arango_db)
    start(adapter)
    call(adapter, 0, approved=True)
    raw = arango_db.collection("agentToolAudit").get(f"{RUN}:0")
    assert raw["args_encrypted_present"] is True
    assert raw["approved_by"] == BINDING
    assert "secret-query-0" not in raw["args_encrypted"]
    assert raw["args_digest"] and "secret-query-0" not in raw["args_digest"]


def test_an_ordinary_row_carries_no_encrypted_arguments(arango_db):
    adapter = store(arango_db)
    start(adapter)
    call(adapter, 0)
    raw = arango_db.collection("agentToolAudit").get(f"{RUN}:0")
    assert raw["args_encrypted_present"] is False
    assert "args_encrypted" not in raw
    assert "secret-query-0" not in raw["args_digest"]


def test_the_usage_ledger_row_is_persisted(arango_db):
    adapter = store(arango_db)
    now = time.time()
    asyncio.run(
        adapter.record_usage(
            RunUsageEntry(
                run_id=RUN,
                usage={"outcome": "ok", "prompt_tokens": 3},
                recorded_at=now,
                expires_at=now + 3600,
            )
        )
    )
    raw = arango_db.collection("agentUsage").get(RUN)
    assert raw["usage"] == {"outcome": "ok", "prompt_tokens": 3}
    assert raw["outcome"] == "ok"
    assert raw["expires_at"] == now + 3600
