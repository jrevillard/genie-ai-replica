# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The admission lane's store adapter (ADR-017 D7): the slot pool lives in
the agent's own ArangoDB store, claimed by conditional write.

The pool is the ``agentLaneSlots`` collection the deployment's migrate tier
provisions (one doc per slot, keyed ``"0".."N-1"``); the adapter DEMANDS it
at construction and never creates schema. A claim is a conditional UPDATE —
it matches a doc this process owns, or one past its freshness window (lazy
reclaim; no reaper) — with an INSERT fallback for the never-claimed slot;
the INSERT's unique-constraint failure is the held-slot signal. Renewal is
the same conditional write keyed on the owner token (replica id + claim
nonce), re-run by a heartbeat task every ``AGENT_LANE_HEARTBEAT_MS``; a
renewal matching nothing resolves the lease's ``wait_lost`` and the run
aborts through its own cancellation path — never continuing on a stolen
slot. Release removes the doc by owner only, so a reclaimed slot survives
a stale release. The freshness window (``AGENT_LANE_LEASE_FRESH_MS``)
must exceed the heartbeat: a live holder's claim never expires — under
SYNCHRONIZED clocks. The expiry comparison reads each claimant's own
``time.time()``, so the replicas' clocks are a deployment assumption
(the fleet's NTP discipline): a clock ahead by the freshness window can
reclaim a live slot, and the victim aborts through the lease-loss path.
The shipped window (60 s) is far above ordinary NTP skew.

The store being down already disables the agent (the assembly demands the
collection at build); a renewal that cannot REACH the store retries on the
next tick — nobody can steal while the store cannot answer either side.
Every driver call runs off the event loop (``asyncio.to_thread``, the
memory adapter's discipline), and every ``aql.execute`` passes its bind
dict by keyword (the driver's second positional parameter is ``count``).
"""

import asyncio
import logging
import socket
import threading
import time
import uuid
from collections.abc import Callable
from contextlib import asynccontextmanager

from agent.lane import LaneBusyError, LaneConfigError

logger = logging.getLogger(__name__)

_COLLECTION = "agentLaneSlots"

# The claim/renew conditional write, ONE query for both: a doc this
# process owns, or a doc past its freshness window (lazy reclaim).
# Answers the matched keys — an empty answer means every live slot is
# someone else's.
_CLAIM_RENEW_AQL = (
    "FOR d IN {collection} "
    "FILTER d._key == @key AND (d.owner == @owner OR d.expires_at <= @now) "
    "UPDATE d WITH {{ owner: @owner, expires_at: @expires, claimed_at: @now }} "
    "IN {collection} "
    "RETURN NEW._key"
)

# The release: REMOVE by owner, never touching a slot another replica
# reclaimed.
_RELEASE_AQL = "FOR d IN {collection} FILTER d._key == @key AND d.owner == @owner REMOVE d IN {collection}"

# ArangoDB's unique-constraint violation — the INSERT onto an existing
# slot's _key. The driver carries the server's error code on its
# exceptions as ``error_code``.
_UNIQUE_CONSTRAINT_ERROR_CODE = 1210

# How long the cancellation unwind waits for a dying write to settle
# before it releases anyway. The store's own client bounds a call at
# ARANGO_REQUEST_TIMEOUT_S (10 s); the wait starts AFTER the write did,
# so it must not be SHORTER than that call's own bound — a write still
# in flight past it falls to lazy reclaim.
_SETTLE_WAIT_S = 10

# The shutdown belt's retry budget: the drain is the LAST chance to
# release a claim (the process exits right after it), so a transient store
# error is retried HERE rather than left to the freshness window. The
# attempts and the backoff are the belt's; the budget bounds the RETRIES.
# It is BELOW the attempts' worst case (the store bounds one call at 10 s,
# so three attempts would take 30 s): the budget must be able to cut the
# retries with the shipped configuration, not only in theory. A store that
# does not answer is bounded by the pod's stop grace, and the claim it kept
# falls to the lazy reclaim.
_RELEASE_ATTEMPTS = 3
_RELEASE_BACKOFF_S = 0.2
_RELEASE_BUDGET_S = 20


def _unique_constraint(exc: Exception) -> bool:
    """The INSERT hit an existing slot: the held-slot answer, not a
    defect."""
    return getattr(exc, "error_code", None) == _UNIQUE_CONSTRAINT_ERROR_CODE


class _StoreLease:
    """The claim handle: resolves ``wait_lost`` when the heartbeat loses."""

    def __init__(self, lost: asyncio.Event) -> None:
        self._lost = lost

    async def wait_lost(self) -> None:
        await self._lost.wait()


class ArangoAdmissionLane:
    """The N-slot admission pool in the agent's store; implements the
    ``Lane`` port. One instance per process; every replica points at the
    same collection, so the bound is global."""

    def __init__(
        self,
        db,
        *,
        slots: int,
        heartbeat_ms: int,
        lease_fresh_ms: int,
        replica_id: str | None = None,
        now: Callable[[], float] = time.time,
    ) -> None:
        if slots < 1:
            raise ValueError("the lane needs at least one slot")
        # A zero or negative heartbeat would run the renewal in a tight
        # loop (one conditional write per event-loop tick per held slot):
        # the pair is refused by name, the fail-closed treatment the
        # freshness-exceeds-heartbeat rule below already gives.
        if heartbeat_ms < 1:
            raise ValueError(f"AGENT_LANE_HEARTBEAT_MS must be at least 1: got {heartbeat_ms}")
        if lease_fresh_ms < 1:
            raise ValueError(f"AGENT_LANE_LEASE_FRESH_MS must be at least 1: got {lease_fresh_ms}")
        if lease_fresh_ms <= heartbeat_ms:
            raise ValueError(
                "AGENT_LANE_LEASE_FRESH_MS must exceed AGENT_LANE_HEARTBEAT_MS: "
                f"fresh={lease_fresh_ms}ms, heartbeat={heartbeat_ms}ms"
            )
        self._db = db
        self._slots = slots
        self._heartbeat_s = heartbeat_ms / 1000.0
        self._fresh_s = lease_fresh_ms / 1000.0
        # The replica id: the pod name in the deployed shape (the
        # container's HOSTNAME), the dev checkout's host name, one stable
        # token either way — the claim nonce is per claim.
        self._replica = replica_id or socket.gethostname() or "agent-replica"
        self._now = now
        # The claims this process holds: slot key -> owner token (the
        # shutdown release's belt needs the exact token, a prefix is not a
        # match).
        self._held: dict[str, str] = {}

    def require_provisioned(self) -> None:
        """Demand the lane's collection (the migrate tier creates it); a
        misprovisioned store is the honest 503, never a silent no-op pool.
        Same posture and same refusal text as the memory store's demand."""
        try:
            exists = self._db.has_collection(_COLLECTION)
        except Exception as failure:  # noqa: BLE001 - any driver failure is the store's absence
            raise ValueError(
                f"the agent run store is not usable ({type(failure).__name__}: {failure}): "
                "the deployment's migrate tier provisions the store (ADR-017 D2) - "
                "run the migrations for this deployment before starting the agent"
            ) from failure
        if not exists:
            raise ValueError(
                f"the agent run store has no {_COLLECTION!r} collection: "
                "the deployment's migrate tier provisions it (ADR-017 D2) - "
                "run the migrations for this deployment before starting the agent"
            )

    def _owner_token(self) -> str:
        return f"{self._replica}:{uuid.uuid4().hex}"

    @staticmethod
    def _run_and_settle(fn, settled: threading.Event | None, *args, **kwargs):
        """Run one store write IN ITS THREAD and set its settle event when
        the call has RETURNED (committed, refused or failed — the event
        says the write is no longer in flight, which is the fact the
        cancellation unwind needs before it releases). A write with no
        settle event (the heartbeat's renewals — nothing is waiting on
        them) signals nothing: one call shape, one place."""
        try:
            return fn(*args, **kwargs)
        finally:
            if settled is not None:
                settled.set()

    async def _claim_renew(self, key: str, owner: str, settled: threading.Event | None = None) -> int:
        """The conditional write: renew mine, or take an expired one.
        Answers the matched-document count (0 = not mine to take)."""
        now = self._now()
        # The query and the bind dict ride as KEYWORDS into the wrapper
        # and on to the driver (the house guard: aql.execute binds its
        # second positional parameter to `count`).
        rows = await asyncio.to_thread(
            self._run_and_settle,
            self._db.aql.execute,
            settled,
            query=_CLAIM_RENEW_AQL.format(collection=_COLLECTION),
            bind_vars={"key": key, "owner": owner, "now": now, "expires": now + self._fresh_s},
        )
        try:
            # Iteration, never len: a count-less Cursor raises from __len__.
            # Classified here: a page fetch can fail, and a driver answering
            # no cursor at all (None) is never an empty MATCH - the heartbeat
            # reads a zero as a definitively lost lease and aborts the run.
            return sum(1 for _ in rows)
        except Exception as exc:  # noqa: BLE001 - classified to the typed answer
            raise LaneConfigError(
                f"the admission lane store read failed: {type(exc).__name__}: {exc}",
                None,
                f"{type(exc).__name__}",
            ) from exc

    async def _insert_claim(self, key: str, owner: str, settled: threading.Event | None = None) -> bool:
        """The never-claimed slot's INSERT; False = the slot is held (the
        unique-constraint answer). Any other failure is the store's, and
        it surfaces as the typed configuration answer — an admission that
        cannot write is never answered as saturation."""
        now = self._now()
        doc = {"_key": key, "owner": owner, "expires_at": now + self._fresh_s, "claimed_at": now}
        try:
            await asyncio.to_thread(self._run_and_settle, self._db.collection(_COLLECTION).insert, settled, doc)
            return True
        except Exception as exc:  # noqa: BLE001 - classified below
            if _unique_constraint(exc):
                return False
            raise LaneConfigError(
                f"the admission lane store write failed: {type(exc).__name__}: {exc}",
                None,
                f"{type(exc).__name__}",
            ) from exc

    async def _release(self, key: str, owner: str) -> None:
        """Remove the claim doc BY OWNER — a slot another replica
        reclaimed keeps its new owner's doc."""
        await asyncio.to_thread(
            self._db.aql.execute,
            _RELEASE_AQL.format(collection=_COLLECTION),
            bind_vars={"key": key, "owner": owner},
        )

    async def _scan(self, owner: str, claimed: dict[str, tuple[str, threading.Event]]) -> str:
        """One non-blocking pass over the slots: the claimed key, or the
        typed saturation refusal before any stage runs. Each slot's write
        is PRE-RECORDED into ``claimed`` (key -> (owner, settle event))
        before its await — a cancellation delivered mid-round-trip cannot
        register anything after the fact, and a write that commits while
        its await was dying is exactly what the record must name (the
        store pool's carry of the deleted flock pool's _SlotClaim
        discipline). A write that ANSWERED with nothing committed (held,
        refused) leaves nothing unresolved: the record is popped the
        moment the await returns, so the saturation path raises with an
        empty record and no release round-trips. The CLAIMED slot's
        record deliberately STAYS: the doc is owned from the moment the
        write commits until the caller takes it into ``_held`` — the
        window between the scan's return and that handover (the
        checkpoint) is covered by the same record."""
        for index in range(self._slots):
            key = str(index)
            try:
                settled = threading.Event()
                claimed[key] = (owner, settled)
                renewed = await self._claim_renew(key, owner, settled)
            except LaneConfigError:
                raise
            except Exception as exc:  # noqa: BLE001 - classified to the typed answer
                # The UPDATE leg is the first write every claim runs: a
                # store failure on it is the same honest 503 the INSERT
                # leg answers — an admission that cannot write is never
                # answered as saturation, and never as a raw 500. The
                # claim stays recorded (the write may have committed
                # behind the dying await); acquire's unwind releases it.
                raise LaneConfigError(
                    f"the admission lane store write failed: {type(exc).__name__}: {exc}",
                    None,
                    f"{type(exc).__name__}",
                ) from exc
            if renewed:
                return key
            claimed.pop(key, None)
            settled = threading.Event()
            claimed[key] = (owner, settled)
            inserted = await self._insert_claim(key, owner, settled)
            if inserted:
                return key
            claimed.pop(key, None)
        raise LaneBusyError(f"the admission lane is saturated: all {self._slots} slots are held; the run is refused")

    @asynccontextmanager
    async def acquire(self):
        """Claim one slot for the duration of the block, yielding the
        claim handle.

        The claim runs off the loop (one conditional write per slot, the
        INSERT fallback only on the never-claimed slot); when every slot
        is held the run raises :class:`LaneBusyError` — before any stage
        of the run has started. A store write failure of any other class
        raises :class:`LaneConfigError` — the honest 503, never a
        saturation report. The heartbeat task lives exactly as long as
        the claim; release removes the doc by owner on every exit path —
        return, exception and cancellation alike. A cancellation delivered
        while the claim round-trip is in flight releases every claim the
        record names — and it OUTLIVES the dying write first (the unwind
        waits each write's settle event, bounded at ten seconds, so the
        release cannot run before the write it must undo has finished
        committing); a write still in flight past that bound falls to
        lazy reclaim."""
        owner = self._owner_token()
        claimed: dict[str, tuple[str, threading.Event]] = {}
        try:
            key = await self._scan(owner, claimed)
            # A cancel requested while the scan ran but not yet delivered
            # would otherwise strand the claim past this point (the raise
            # below is synchronous): the checkpoint hands the event loop
            # the delivery chance before the claim becomes the caller's.
            # The claimed slot's record still stands here — the doc is
            # owned until the handover below.
            await asyncio.sleep(0)
        except BaseException:
            # Outlive every recorded write BEFORE releasing: a release
            # that runs while the write it must undo is still in its
            # thread commits AFTER the release and strands the doc —
            # the strand the flock pool's discipline never had. The wait
            # runs OFF the loop (a blocking threading wait on the loop
            # would park every coroutine, the test's own gate-setter
            # included).
            for stranded_key, (_, settled) in claimed.items():
                if not settled.is_set() and not await asyncio.to_thread(settled.wait, _SETTLE_WAIT_S):
                    logger.warning(
                        "the cancelled admission's write for slot %s never settled; lazy reclaim covers it",
                        stranded_key,
                    )
            for stranded_key, (stranded_owner, _) in claimed.items():
                try:
                    await self._release(stranded_key, stranded_owner)
                except Exception:  # noqa: BLE001 - best-effort; lazy reclaim covers it
                    logger.warning(
                        "the cancelled admission released nothing for slot %s; lazy reclaim covers it",
                        stranded_key,
                    )
            raise
        # The handover: the claim's record (the unwind's strand ledger)
        # becomes the run's held entry — from here the run-end release and
        # the shutdown belt own it.
        claimed.pop(key, None)
        self._held[key] = owner
        lost = asyncio.Event()
        renew_task = asyncio.ensure_future(self._heartbeat(key, owner, lost))
        try:
            yield _StoreLease(lost)
        finally:
            renew_task.cancel()
            try:
                await renew_task
            except asyncio.CancelledError:
                pass
            except Exception:  # noqa: BLE001 - the heartbeat's own death never masks the run
                logger.exception("the admission lane heartbeat task failed")
            try:
                await self._release_tracked(key, owner)
            except Exception:  # noqa: BLE001 - release is best-effort; lazy reclaim covers it
                logger.warning("the admission lane release failed for slot %s; lazy reclaim covers it", key)

    async def _release_tracked(self, key: str, owner: str) -> None:
        """Release the claim and, only on a SUCCESSFUL write, drop its
        tracking entry.

        One home for the rule, because two paths release a claim (the
        run-end and the shutdown belt) and the rule has two clauses: the
        entry leaves ``_held`` only when the write that released the
        claim SUCCEEDED (a write that failed transiently stays tracked,
        so the belt can still see and retry it — the second chance the
        drain promises), and only when the entry is STILL this claim's (a
        claim that took the slot while the write awaited keeps its own
        tracking — the belt must not drop a live claim it did not
        release). A failed write raises and leaves the entry in place.
        """

        await self._release(key, owner)
        if self._held.get(key) == owner:
            self._held.pop(key, None)

    async def _heartbeat(self, key: str, owner: str, lost: asyncio.Event) -> None:
        """Renew every heartbeat (ADR-017 D7's lease pair). A renewal that
        matches NOTHING is the definitive lost lease — stolen or expired
        past claim — and resolves the lease; the run aborts. A renewal
        that cannot REACH the store retries on the next tick: nobody can
        steal while the store cannot answer either side, and an outage
        must not abort a run the store still owes."""
        while True:
            await asyncio.sleep(self._heartbeat_s)
            try:
                matched = await self._claim_renew(key, owner)
            except Exception:  # noqa: BLE001 - transient outage: retry, don't abort
                logger.warning(
                    "the admission lane renewal failed; retrying (the lease holds until the freshness window)"
                )
                continue
            if matched == 0:
                logger.error(
                    "the admission lease on slot %s was lost (stolen or expired); the run aborts",
                    key,
                )
                lost.set()
                return

    async def release_all(self) -> None:
        """Best-effort release of every claim the process still holds —
        the SIGTERM drain's belt (ADR-018). A run that ended between the
        signal and the shutdown released through its own context exit; a
        claim left here (a release write that failed transiently) gets
        this second chance. The drain is the LAST chance — the process
        exits right after it — so the belt retries a failed write ITSELF,
        a bounded number of times: a claim left claimed would keep the
        slot unusable until the freshness window lapses, and the lane
        would be one slot short for a minute although the run is over.
        The claims are released TOGETHER (independent writes on distinct
        slots): the drain's wall time is the slowest claim's, not the
        sum, and the drain must stay inside the pod's stop grace. The
        retries are bounded by a budget for the WHOLE belt. A pod killed
        past its grace leaves its docs to lazy reclaim."""
        deadline = time.monotonic() + _RELEASE_BUDGET_S
        claims = list(self._held.items())
        # ``return_exceptions``: one claim's failure must never abandon the
        # other claims' releases — the belt releases EVERY claim it holds.
        results = await asyncio.gather(
            *(self._release_claim(key, owner, deadline) for key, owner in claims), return_exceptions=True
        )
        for (key, _), result in zip(claims, results, strict=True):
            if isinstance(result, BaseException):
                logger.warning("the shutdown release raised for slot %s: %r", key, result)

    async def _release_claim(self, key: str, owner: str, deadline: float) -> None:
        """Release one claim, retrying a failed write within the belt's
        budget.

        A claim the belt could not release keeps its tracking entry: the
        doc stays owned until the freshness window lapses, and the entry
        is what a later drain (or an operator) can act on.

        The budget is a wall-clock deadline of this belt's own, not the
        component's ``run_within_deadline``: that helper CANCELS the work
        it bounds, and the belt must let every claim's first attempt
        finish before it gives up on the retries.
        """

        for attempt in range(1, _RELEASE_ATTEMPTS + 1):
            try:
                await self._release_tracked(key, owner)
            except Exception:  # noqa: BLE001 - best-effort; the drain never masks the stop
                logger.warning("the shutdown release failed for slot %s (attempt %s)", key, attempt)
                if attempt < _RELEASE_ATTEMPTS and time.monotonic() < deadline:
                    await asyncio.sleep(_RELEASE_BACKOFF_S)
                    continue
                # The claim waits for the lazy reclaim. Every claim still got
                # its FIRST attempt — the budget bounds the RETRIES. The
                # reason names which of the two ran out, so a reader
                # debugging the drain is pointed at the right knob.
                exhausted = "the attempts ran out" if attempt >= _RELEASE_ATTEMPTS else "the budget is spent"
                logger.warning("the shutdown release gave up on slot %s (%s)", key, exhausted)
                return
            return
