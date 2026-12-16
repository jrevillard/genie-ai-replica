# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The run store's port (ADR-017 D4+D5, ADR-018 R9/T10): the run record,
the usage ledger and the tool-call audit live in the agent's own store.

The CORE decides through this port and never reaches a store client; the
leaf adapter (``capabilities/adapters/arangodb/run_store.py``) implements
it and owns every at-rest transformation — the arguments' keyed digest,
the row MAC, the MAC'd call count, the approval rows' encrypted arguments,
the TTL erasure. The port hands the RAW canonical-dispatch arguments over:
they are opaque to the port, whatever the adapter keeps.

One audit row per DISPATCHED tool call, insert-only (D4) — the exactly-once
evidence, the replay detector, the dispute record. The digest, not the
arguments, is what rests (R9: a bare hash is an enumeration oracle — the
digest is an HMAC under a key the run store does not hold). An approval-gated
write additionally keeps its arguments encrypted for its row's retention,
with who approved and when. The audit's reader is
:meth:`RunStore.verify_run_audit` — red on a dispatched call without a row,
a modified row, a row whose MAC does not verify.

The usage ledger has ONE writer — the agent (D5); the run record's own
completion time lives here, beside the last ``seq`` the run's emitter
reached, so a lost trace does not read as an empty one. Every per-run
collection expires (T10): ``expires_at`` rides each record and the store's
TTL index is the erasure.
"""

import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Protocol, runtime_checkable

from capabilities.model import ToolCallRequest

from .continuation import (
    canonical_json,
    resolve_carry_key,
)

# canonical_json is re-exported for the leaf adapter (L1 keeps it on the
# port's surface, never on the continuation module). resolve_carry_key is
# imported for THIS module's own collaborator (RunAudit below); its other
# core consumer, the MCP executor, imports it from agent.continuation
# directly.

__all__ = [
    "AuditVerdict",
    "RunAudit",
    "RunRecord",
    "RunStore",
    "RunStoreUnavailable",
    "RunUsageEntry",
    "ToolAuditEntry",
    "canonical_json",
]


@dataclass(frozen=True)
class RunRecord:
    """One run's START envelope (D2): the id, the start time, the plan and
    the retention bound. The terminal facts (the outcome, the completion
    time, the last ``seq``, the versions, the audit's MAC'd call count)
    travel as :meth:`RunStore.finish_run` arguments — one write owns
    them."""

    run_id: str
    started_at: float
    pipeline: str | None
    expires_at: float


@dataclass(frozen=True)
class RunUsageEntry:
    """One run's terminal usage record, persisted by its single writer
    (D5) — the counters and the truncated error, never answer text. The
    record's ``run_id`` and ``outcome`` ride INSIDE ``usage``
    (``RunUsageRecord.as_dict()``): the entry adds no second copy."""

    run_id: str
    usage: dict
    recorded_at: float
    expires_at: float


@dataclass(frozen=True)
class ToolAuditEntry:
    """One dispatched tool call's audit row (D4/R9). ``arguments`` is the
    call's canonical dispatch form handed over RAW — the adapter digests
    it (every row) and encrypts it (approval-gated writes); the port never
    keeps it. ``approved_by`` is the resuming caller's validated identity
    composite and ``approved_at`` the decision's dispatch time — both set
    exactly when an idempotency key resolved."""

    run_id: str
    call_id: str
    tool: str
    outcome: str
    error_code: str | None
    duration_ms: float
    bytes: int
    dispatched_at: float
    expires_at: float
    arguments: dict | None = None
    idempotency_key: str | None = None
    approved_by: str | None = None
    approved_at: float | None = None


@dataclass(frozen=True)
class AuditVerdict:
    """The named reader's answer (R9): ``failures`` names every red it
    found — a dispatched call without a row, a modified row, a row whose
    MAC does not verify, a broken rank sequence, a count that does not
    match the rows."""

    run_id: str
    expected_count: int | None
    rows_checked: int
    failures: tuple[str, ...] = field(default=())

    @property
    def ok(self) -> bool:
        return not self.failures


class RunStoreUnavailable(RuntimeError):
    """The store did not answer: an outage, never a swallowed write. On
    the audit path a run whose evidence cannot be written fails honestly
    (fail-closed); on the run-record path the surface maps it to the 503
    family, never to a silently unpersisted run."""


@runtime_checkable
class RunStore(Protocol):
    """The agent's per-run evidence store (D2): the run record, the usage
    ledger, the insert-only tool audit. ``record_tool_call`` returns the
    rank the adapter assigned (the per-run ordinal the integrity gate
    reads); ``finalize_audit`` returns the run's dispatched-call count
    (the MAC'd pair lands on the run record through ``finish_run``)."""

    def require_provisioned(self) -> None: ...

    async def start_run(self, record: RunRecord) -> None: ...

    async def finish_run(
        self,
        run_id: str,
        *,
        outcome: str,
        finished_at: float,
        last_seq: int | None,
        execution_versions: dict | None,
        audit_call_count: int,
    ) -> None: ...

    async def record_usage(self, entry: RunUsageEntry) -> None: ...

    async def record_tool_call(self, entry: ToolAuditEntry) -> int: ...

    async def verify_run_audit(self, run_id: str) -> AuditVerdict: ...


class RunAudit:
    """One run's audit collaborator: the core-side half of D4. It builds
    each dispatched call's row and hands it to the store, resolving the
    carried idempotency key READ-ONLY from the resume's carry — the same
    shape the MCP executor consumes, so the row's key and the dispatched
    key can never disagree. The approval facts ride exactly when a key
    resolved: an approval-gated write is the only dispatch that carries
    one. A store refusal propagates — a dispatched call without its row
    is the integrity gate's red, never a silently skipped write."""

    def __init__(
        self,
        store: RunStore,
        run_id: str,
        caller_identity: str,
        idempotency_carry: dict[str, dict[str, list[str]]] | None,
        retention_s: int,
        now: Callable[[], float] = time.time,
    ) -> None:
        self._store = store
        self._run_id = run_id
        self._caller_identity = caller_identity
        self._carry = idempotency_carry or {}
        self._retention_s = retention_s
        self._now = now

    def resolve_idempotency_key(self, tool: str, arguments: dict) -> str | None:
        """The carried key for THIS call, read-only. The caller resolves
        BEFORE the dispatch and hands the value back to :meth:`record_call`
        — the MCP executor consumes the carry's head ON SUCCESS
        (``agent/sources.py``, #2307), so a resolution taken AFTER the
        dispatch would name the NEXT sibling's key on a multi-sibling
        identity and the row would contradict the executor's ledger."""
        return resolve_carry_key(self._carry.get(tool, {}), arguments)

    async def record_call(
        self,
        request: ToolCallRequest,
        result_payload: dict,
        *,
        duration_ms: float,
        bytes: int,
        idempotency_key: str | None,
    ) -> None:
        """The dispatched call's row. ``idempotency_key`` is the value
        resolved BEFORE the dispatch (see :meth:`resolve_idempotency_key`)
        — never re-resolved here. One clock instant for the row's three
        timestamps: dispatched_at, approved_at and the expiry base are the
        SAME instant (the row documents one dispatch)."""
        error = result_payload.get("error") if isinstance(result_payload, dict) else None
        outcome = "error" if error is not None else "ok"
        error_code = error.get("code") if isinstance(error, dict) else None
        now = self._now()
        approved = idempotency_key is not None
        await self._store.record_tool_call(
            ToolAuditEntry(
                run_id=self._run_id,
                call_id=request.call_id,
                tool=request.name,
                outcome=outcome,
                error_code=error_code,
                duration_ms=duration_ms,
                bytes=bytes,
                dispatched_at=now,
                expires_at=now + self._retention_s,
                arguments=dict(request.arguments),
                idempotency_key=idempotency_key,
                approved_by=self._caller_identity if approved else None,
                approved_at=now if approved else None,
            )
        )
