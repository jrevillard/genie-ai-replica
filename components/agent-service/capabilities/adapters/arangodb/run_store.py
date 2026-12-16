# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The run store's adapter (ADR-017 D4+D5, ADR-018 R9/T10) over the
agent's own ArangoDB store, reaching the ``agentRuns``, ``agentUsage``
and ``agentToolAudit`` collections the deployment's migrate tier
provisions.

Integrity against whoever holds the store credential (ADR-018 R9, the
#2409 bullet): every row carries a MAC under the audit key; every run's
rows carry contiguous ranks from 0; the run record carries the MAC'd call
count the finalize writes. The named reader (:meth:`ArangoRunStore.verify_run_audit`)
is red on a dispatched call without a row (a rank gap or a count
mismatch), on a modified row (its MAC no longer verifies) and on a row
keyed by a foreign secret. A whole-run erasure remains the accepted
residual (ADR-018 "NOT settled"): the rows and the run record share the
store.

The arguments rest ONLY as a keyed digest (R9: a bare hash is an
enumeration oracle — this is an HMAC under ``AGENT_AUDIT_KEY``, a key the
run store does not hold, distinct in derivation domain from
``AGENT_PAUSE_SECRET``). An approval-gated write additionally keeps its
arguments Fernet-encrypted under the audit key, for its row's retention,
beside who approved and when; the encrypted blob carries Fernet's own
HMAC, and its presence is in the row-MAC material, so a swapped blob
fails both gates. The collections' TTL indexes on ``expires_at`` — the
same retention figure for all three (T10, ``AGENT_RUN_RETENTION_DAYS``,
90 days by default) — ARE the erasure.

The per-run rank counter is in-process: one run is served by one replica
(the lane's lease), and a run that died mid-flight finalizes nothing —
its count MAC is absent and the reader answers red, the honest answer for
a truncated audit.

Every driver call runs off the event loop (``asyncio.to_thread``, the
memory adapter's discipline), and every ``aql.execute`` passes its bind
dict by keyword (the driver's second positional parameter is ``count``).
"""

import asyncio
import base64
import hashlib
import hmac
import logging
import time
from collections.abc import Callable

from cryptography.fernet import Fernet

from agent.run_store import (
    AuditVerdict,
    RunRecord,
    RunStoreUnavailable,
    RunUsageEntry,
    ToolAuditEntry,
    canonical_json,
)

logger = logging.getLogger(__name__)

_RUNS = "agentRuns"
_USAGE = "agentUsage"
_AUDIT = "agentToolAudit"
_TTL_FIELD = "expires_at"

# The finalize: ONE update carrying the terminal facts and the MAC'd call
# count. The count MAC is computed by the adapter — the only holder of the
# key material — and the reader recomputes it.
_FINISH_AQL = f"FOR d IN {_RUNS} FILTER d._key == @run_id UPDATE d WITH @patch IN {_RUNS} RETURN OLD._key"

# The audit finalize: a COUNT-ONLY patch (the MAC'd call count onto the
# run record) — never the terminal facts. A store blip between this
# update and the run's own finish_run must not strand a phantom outcome
# on the record: the count pair is the only thing this write owns.
_FINALIZE_AQL = (
    f"FOR d IN {_RUNS} FILTER d._key == @run_id "
    f"UPDATE d WITH {{ audit_call_count: @count, audit_call_count_mac: @mac }} IN {_RUNS} "
    f"RETURN OLD._key"
)

# The reader's row fetch: the run's rows, ordered by rank — the ordinal
# sequence the integrity gate judges.
_ROWS_AQL = f"FOR d IN {_AUDIT} FILTER d.run_id == @run_id SORT d.rank ASC RETURN d"

# The row-MAC material's fields, in one home — the reader recomputes over
# exactly these keys, so a field added to the row without joining this
# set fails the gate as an unkeyed field (and this list is what pins it).
_ROW_MAC_FIELDS = (
    "run_id",
    "rank",
    "call_id",
    "tool",
    "outcome",
    "error_code",
    "duration_ms",
    "bytes",
    "dispatched_at",
    "args_digest",
    "args_encrypted_present",
    "idempotency_key",
    "approved_by",
    "approved_at",
)


def _mac_key(secret: str) -> bytes:
    """The MAC key material, domain-separated from every other derivation
    of the same secret (the Fernet key below, the pause store's key)."""
    return hashlib.sha256(b"agent-audit-mac\0" + secret.encode("utf-8")).digest()


def _fernet_key(secret: str) -> str:
    """The encryption key for the approval rows' arguments — a DIFFERENT
    domain than the MAC key, so a compromise of one derivation is not a
    compromise of the other."""
    return base64.urlsafe_b64encode(hashlib.sha256(b"agent-audit-enc\0" + secret.encode("utf-8")).digest())


def _mac(secret: str, domain: bytes, material: bytes) -> str:
    return hmac.new(_mac_key(secret), domain + material, hashlib.sha256).hexdigest()


def _row_mac(secret: str, material: dict) -> str:
    return _mac(secret, b"row\0", canonical_json(material).encode("utf-8"))


def _count_mac(secret: str, run_id: str, count: int) -> str:
    return _mac(secret, b"count\0", f"{run_id}:{count}".encode())


class ArangoRunStore:
    """The runs' at-rest evidence home in the agent's store; implements
    the :class:`agent.run_store.RunStore` port. One instance per process;
    every replica points at the same collections."""

    def __init__(
        self,
        db,
        *,
        audit_key: str,
        now: Callable[[], float] = time.time,
    ) -> None:
        self._db = db
        self._now = now
        self._mac_secret = audit_key
        # An unset audit key keeps the audit path dark at the adapter too,
        # defensively — the config load refuses first (a required knob),
        # so a mis-wired assembly can never silently store unkeyed rows.
        self._fernet = Fernet(_fernet_key(audit_key)) if audit_key else None
        # The per-run rank counters: one run, one replica, one finalize.
        self._counts: dict[str, int] = {}

    def require_provisioned(self) -> None:
        """Demand every collection AND its TTL index (the erasure): a
        misprovisioned store is the honest refusal, never a silent no-op.
        Same posture and same refusal text as the other stores' demands."""
        for collection in (_RUNS, _USAGE, _AUDIT):
            self._require_collection(collection)
            self._require_ttl_index(collection)

    def _require_collection(self, name: str) -> None:
        try:
            exists = self._db.has_collection(name)
        except Exception as failure:  # noqa: BLE001 - any driver failure is the store's absence
            raise self._unusable(failure) from failure
        if not exists:
            raise ValueError(
                f"the agent run store has no {name!r} collection: "
                "the deployment's migrate tier provisions it (ADR-017 D2) - "
                "run the migrations for this deployment before starting the agent"
            )

    def _require_ttl_index(self, name: str) -> None:
        try:
            indexes = self._db.collection(name).indexes()
        except Exception as failure:  # noqa: BLE001 - any driver failure is the store's absence
            raise self._unusable(failure) from failure
        if not any(index.get("type") == "ttl" and index.get("fields") == [_TTL_FIELD] for index in indexes):
            raise ValueError(
                f"the agent run store's {name!r} collection carries no ttl index on "
                f"{_TTL_FIELD!r}: the erasure of the run's records (ADR-018 T10) depends on it - "
                "the deployment's migrate tier provisions it"
            )

    @staticmethod
    def _unusable(failure: Exception) -> ValueError:
        return ValueError(
            f"the agent run store is not usable ({type(failure).__name__}: {failure}): "
            "the deployment's migrate tier provisions the store (ADR-017 D2) - "
            "run the migrations for this deployment before starting the agent"
        )

    async def start_run(self, record: RunRecord) -> None:
        doc = {
            "_key": record.run_id,
            "started_at": record.started_at,
            "pipeline": record.pipeline,
            "runtime_id": record.runtime_id,
            "execution_versions": record.execution_versions,
            _TTL_FIELD: record.expires_at,
        }
        await self._insert(_RUNS, doc)

    async def finish_run(
        self,
        run_id: str,
        *,
        outcome: str,
        finished_at: float,
        last_seq: int | None,
        execution_versions: dict | None,
        audit_call_count: int,
    ) -> None:
        patch = {
            "outcome": outcome,
            "finished_at": finished_at,
            "last_seq": last_seq,
            "execution_versions": execution_versions,
            "audit_call_count": audit_call_count,
            "audit_call_count_mac": _count_mac(self._mac_secret, run_id, audit_call_count),
        }
        await self._aql(_FINISH_AQL, {"run_id": run_id, "patch": patch}, "the run record finish")

    async def record_usage(self, entry: RunUsageEntry) -> None:
        await self._insert(
            _USAGE,
            {
                "_key": entry.run_id,
                "outcome": entry.outcome,
                "usage": entry.usage,
                "recorded_at": entry.recorded_at,
                _TTL_FIELD: entry.expires_at,
            },
        )

    async def record_tool_call(self, entry: ToolAuditEntry) -> int:
        """Insert the row at the run's next rank; the returned rank is the
        per-run ordinal. A failed insert does NOT consume the rank: the
        retry writes the same rank, so a rank never skips."""
        if self._fernet is None:
            raise RunStoreUnavailable("AGENT_AUDIT_KEY is unset: the audit rows have no key")
        rank = self._counts.get(entry.run_id, 0)
        args_digest = _mac(self._mac_secret, b"args\0", canonical_json(entry.arguments or {}).encode("utf-8"))[:32]
        approved = entry.approved_by is not None
        args_encrypted = (
            self._fernet.encrypt(canonical_json(entry.arguments or {}).encode("utf-8")).decode("ascii")
            if approved
            else None
        )
        material = {
            "run_id": entry.run_id,
            "rank": rank,
            "call_id": entry.call_id,
            "tool": entry.tool,
            "outcome": entry.outcome,
            "error_code": entry.error_code,
            "duration_ms": entry.duration_ms,
            "bytes": entry.bytes,
            "dispatched_at": entry.dispatched_at,
            "args_digest": args_digest,
            "args_encrypted_present": args_encrypted is not None,
            "idempotency_key": entry.idempotency_key,
            "approved_by": entry.approved_by,
            "approved_at": entry.approved_at,
        }
        doc = dict(material)
        doc["_key"] = f"{entry.run_id}:{rank}"
        doc[_TTL_FIELD] = entry.expires_at
        if args_encrypted is not None:
            doc["args_encrypted"] = args_encrypted
        doc["row_mac"] = _row_mac(self._mac_secret, material)
        try:
            await asyncio.to_thread(self._db.collection(_AUDIT).insert, doc)
        except Exception as failure:  # noqa: BLE001 - classified to the outage
            raise RunStoreUnavailable(f"the audit row write failed: {type(failure).__name__}: {failure}") from failure
        self._counts[entry.run_id] = rank + 1
        return rank

    async def finalize_audit(self, run_id: str) -> int:
        """The run's MAC'd call count: the rows this process wrote, MAC'd
        onto the run record. A run that never finalized (a crash mid-run)
        leaves the record without the pair — the reader answers red, the
        honest answer for a truncated audit. The patch is COUNT-ONLY: the
        record's outcome, completion time and last seq belong to the
        run's own finish_run, never to this write."""
        count = self._counts.pop(run_id, 0)
        await self._aql(
            _FINALIZE_AQL,
            {"run_id": run_id, "count": count, "mac": _count_mac(self._mac_secret, run_id, count)},
            "the audit finalize",
        )
        return count

    async def verify_run_audit(self, run_id: str) -> AuditVerdict:
        """The named reader (R9). Red on: a run record without its MAC'd
        count pair (a run that never finalized — crash or erasure), a
        count MAC that does not verify, a row whose MAC does not verify,
        a rank gap or duplicate (a deleted or forged row), a row whose
        rank lies past the count, and a count that does not match the
        rows."""
        failures: list[str] = []
        try:
            record = await asyncio.to_thread(self._db.collection(_RUNS).get, run_id)
            rows = await asyncio.to_thread(self._db.aql.execute, _ROWS_AQL, bind_vars={"run_id": run_id})
            rows = list(rows or [])
        except Exception as failure:  # noqa: BLE001 - classified to the outage
            raise RunStoreUnavailable(f"the audit read failed: {type(failure).__name__}: {failure}") from failure
        if record is None:
            return AuditVerdict(
                run_id=run_id,
                expected_count=None,
                rows_checked=0,
                failures=("the run record is absent: nothing to verify",),
            )
        count = record.get("audit_call_count")
        count_mac = record.get("audit_call_count_mac")
        if not isinstance(count, int) or not isinstance(count_mac, str):
            failures.append("the run record carries no MAC'd call count: the run never finalized")
            expected: int | None = None
        else:
            expected = count
            if count_mac != _count_mac(self._mac_secret, run_id, count):
                failures.append("the run record's count MAC does not verify")
        ranks: list[int] = []
        for row in rows:
            material = {name: row.get(name) for name in _ROW_MAC_FIELDS}
            if row.get("row_mac") != _row_mac(self._mac_secret, material):
                failures.append(f"row rank={row.get('rank')}: its MAC does not verify (modified or foreign-keyed)")
            ranks.append(row.get("rank"))
        if ranks != list(range(len(rows))):
            failures.append(f"the rows' ranks are not contiguous from 0 (got {ranks}): a row was deleted or forged")
        if expected is not None and len(rows) != expected:
            failures.append(f"the rows ({len(rows)}) do not match the MAC'd call count ({expected})")
        return AuditVerdict(run_id=run_id, expected_count=expected, rows_checked=len(rows), failures=tuple(failures))

    async def _insert(self, collection: str, doc: dict) -> None:
        try:
            await asyncio.to_thread(self._db.collection(collection).insert, doc)
        except Exception as failure:  # noqa: BLE001 - classified to the outage
            raise RunStoreUnavailable(
                f"the {collection} write failed: {type(failure).__name__}: {failure}"
            ) from failure

    async def _aql(self, query: str, bind_vars: dict, verb: str) -> None:
        try:
            rows = await asyncio.to_thread(self._db.aql.execute, query, bind_vars=bind_vars)
        except Exception as failure:  # noqa: BLE001 - classified to the outage
            raise RunStoreUnavailable(f"the store {verb} failed: {type(failure).__name__}: {failure}") from failure
        if not list(rows or []):
            raise RunStoreUnavailable(f"the store {verb} matched nothing (the run record is absent)")
