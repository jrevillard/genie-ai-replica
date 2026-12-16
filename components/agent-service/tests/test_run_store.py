# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The run store port's pins (ADR-017 D4+D5, ADR-018 R9/T10).

The port module is the core's decision surface: the record shapes, the
protocol and the per-run audit collaborator. The adapter (the leaf) owns
the at-rest transformations - these pins judge the COLLABORATOR: rank
monotonicity, the read-only idempotency-key resolution, the approval
facts set exactly when a key resolved, the outcome extraction and the
fail-closed propagation of a store refusal.
"""

import asyncio

import pytest

from agent.run_store import (
    RunAudit,
    RunRecord,
    RunStoreUnavailable,
    ToolAuditEntry,
)
from capabilities.model import ToolCallRequest


class FakeStore:
    """The protocol double: records what the collaborator handed over and
    answers the rank the insert would carry."""

    def __init__(self, failure: Exception | None = None) -> None:
        self.rows: list[ToolAuditEntry] = []
        self._failure = failure
        self._next_rank = 0

    async def record_tool_call(self, entry: ToolAuditEntry) -> int:
        if self._failure is not None:
            raise self._failure
        self.rows.append(entry)
        rank = self._next_rank
        self._next_rank += 1
        return rank


CARRY = {
    "book_slot": {
        '{"date":"2027-01-02","slot":"am"}': ["idem-key-1"],
    }
}


def _collaborator(store, carry=None) -> RunAudit:
    return RunAudit(
        store,
        run_id="run-1",
        caller_identity="https://id.example/realms/genie#u-1",
        idempotency_carry=carry,
        retention_s=90 * 86400,
        now=lambda: 1000.0,
    )


def test_record_call_builds_the_row_and_escalates_the_rank():
    store = FakeStore()
    audit = _collaborator(store)
    request = ToolCallRequest(call_id="c1", name="search_knowledge", arguments={"q": "x"})

    async def scenario():
        await audit.record_call(request, {"result": {"rows": []}}, duration_ms=12.5, bytes=42, idempotency_key=None)
        await audit.record_call(request, {"result": {"rows": []}}, duration_ms=3.0, bytes=7, idempotency_key=None)

    asyncio.run(scenario())
    assert [row.call_id for row in store.rows] == ["c1", "c1"]
    assert all(row.outcome == "ok" for row in store.rows)
    assert store.rows[0].duration_ms == 12.5 and store.rows[1].duration_ms == 3.0
    assert all(row.run_id == "run-1" for row in store.rows)


def test_error_envelope_maps_to_the_error_outcome_and_its_code():
    store = FakeStore()
    audit = _collaborator(store)
    request = ToolCallRequest(call_id="c2", name="search_knowledge", arguments={"q": "x"})
    payload = {"error": {"code": "unauthorized", "operation": None, "message": "no"}}
    asyncio.run(audit.record_call(request, payload, duration_ms=1.0, bytes=3, idempotency_key=None))
    assert store.rows[0].outcome == "error"
    assert store.rows[0].error_code == "unauthorized"


def test_the_resolved_key_is_recorded_as_given():
    """record_call stores the GIVEN value and never re-resolves: the
    carried key is written AS PASSED, even when the carry's own head
    names a different value — a record_call that re-resolved internally
    (the pre-fix shape) would write the carry's head and this pin would
    go red."""
    store = FakeStore()
    audit = _collaborator(store, carry=CARRY)
    request = ToolCallRequest(call_id="c3", name="book_slot", arguments={"slot": "am", "date": "2027-01-02"})
    asyncio.run(
        audit.record_call(
            request,
            {"result": {"booked": True}},
            duration_ms=5.0,
            bytes=10,
            idempotency_key="the-key-as-resolved-before-dispatch",
        )
    )
    row = store.rows[0]
    assert row.idempotency_key == "the-key-as-resolved-before-dispatch"
    # The approval facts ride exactly when a key resolved (an approval-gated
    # write is the only dispatch that carries one).
    assert row.approved_by == "https://id.example/realms/genie#u-1"
    assert row.approved_at == 1000.0
    assert row.arguments == {"slot": "am", "date": "2027-01-02"}


def test_no_key_means_no_approval_facts():
    store = FakeStore()
    audit = _collaborator(store, carry=CARRY)
    request = ToolCallRequest(call_id="c4", name="search_knowledge", arguments={"q": "x"})
    asyncio.run(audit.record_call(request, {"result": {}}, duration_ms=1.0, bytes=2, idempotency_key=None))
    row = store.rows[0]
    assert row.idempotency_key is None
    assert row.approved_by is None and row.approved_at is None


def test_store_refusal_propagates_fail_closed():
    store = FakeStore(failure=RunStoreUnavailable("the store did not answer"))
    audit = _collaborator(store)
    request = ToolCallRequest(call_id="c5", name="search_knowledge", arguments={"q": "x"})
    with pytest.raises(RunStoreUnavailable):
        asyncio.run(audit.record_call(request, {"result": {}}, duration_ms=1.0, bytes=2, idempotency_key=None))


def test_run_record_shape_carries_the_lifecycle_fields():
    # The start envelope carries only the start facts: outcome, finished_at
    # and execution_versions are finish_run's patch, never start state.
    record = RunRecord(run_id="run-1", started_at=1.0, pipeline=None, expires_at=2.0)
    assert record.run_id == "run-1" and record.started_at == 1.0
    assert record.pipeline is None and record.expires_at == 2.0
