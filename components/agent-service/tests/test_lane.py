# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The admission lane's store adapter (ADR-017 D7) against the fake store.

The contract under test: a claim is a conditional write (mine, or expired —
lazy reclaim), the bound is GLOBAL (two replicas over one store admit at
most N together), a lost lease is observable (``wait_lost``), release
removes the claim BY OWNER (a reclaimed slot survives a stale release),
and a misprovisioned store refuses by name. The fake store reproduces the
conditional-write semantics; its fidelity to the driver's shapes is the
fixture's own contract (see ``fixtures/store_fake.py``).
"""

import asyncio
import logging
import threading
import time
from pathlib import Path

import pytest
from conftest import assert_module_aql_fakes_faithful
from fixtures.store_fake import FakeStoreDb

from agent.lane import LaneBusyError, LaneConfigError
from capabilities.adapters.arangodb import lane as lane_module
from capabilities.adapters.arangodb.lane import ArangoAdmissionLane

assert_module_aql_fakes_faithful(Path(__file__))


def _gated_insert(db, gate, committed=None, entered=None):
    """A store whose INSERT blocks until ``gate`` opens, then commits.

    The cancellation scenarios need a claim write that is still in flight
    when the acquisition is cancelled: the gate holds the write's thread
    at the exact moment the unwind runs. ``entered`` (optional) is set
    when the write STARTS, so a scenario can cancel at the right moment
    without a sleep; ``committed`` (optional) is set once the write has
    RETURNED, so a scenario can read the store only after the thread has
    finished."""
    original_insert = db.insert

    def slow_insert(doc):
        if entered is not None:
            entered.set()
        gate.wait(timeout=5)
        original_insert(doc)
        if committed is not None:
            committed.set()

    db.insert = slow_insert
    return slow_insert


def _lane(slots=2, db=None, **kw):
    return ArangoAdmissionLane(
        db or FakeStoreDb(collection_exists=True),
        slots=slots,
        heartbeat_ms=kw.pop("heartbeat_ms", 10_000),
        lease_fresh_ms=kw.pop("lease_fresh_ms", 60_000),
        **kw,
    )


def test_claim_and_release_round_trip():
    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        lane = _lane(slots=1, db=db, replica_id="replica-a")
        async with lane.acquire() as lease:
            assert db.docs, "the claim doc exists while held"
            owner = next(iter(db.docs.values()))["owner"]
            assert owner.startswith("replica-a:"), "the owner token is replica id + claim nonce"
            try:
                await asyncio.wait_for(lease.wait_lost(), timeout=0.05)
                raise AssertionError("a held lease must not resolve wait_lost")
            except TimeoutError:
                pass
        assert db.docs == {}, "release removed the claim doc"

    asyncio.run(scenario())


def test_global_bound_across_two_replicas():
    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        replica_a = _lane(slots=2, db=db, replica_id="replica-a")
        replica_b = _lane(slots=2, db=db, replica_id="replica-b")
        ctx_a = replica_a.acquire()
        await ctx_a.__aenter__()
        ctx_b = replica_b.acquire()
        await ctx_b.__aenter__()
        with pytest.raises(LaneBusyError):
            async with replica_b.acquire():
                pass
        await ctx_a.__aexit__(None, None, None)
        await ctx_b.__aexit__(None, None, None)

    asyncio.run(scenario())


def test_lazy_reclaim_of_expired_foreign_claim():
    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        db.docs["0"] = {"_key": "0", "owner": "stale:dead", "expires_at": 1.0, "claimed_at": 0.0}
        lane = _lane(slots=1, db=db, replica_id="replica-a")  # real now() is far past expires_at
        async with lane.acquire():
            assert db.docs["0"]["owner"].startswith("replica-a:"), "the expired claim was reclaimed"

    asyncio.run(scenario())


def test_release_after_reclaim_removes_nothing():
    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        replica_a = _lane(slots=1, db=db, replica_id="replica-a")
        ctx_a = replica_a.acquire()
        await ctx_a.__aenter__()
        db.docs["0"]["expires_at"] = 1.0  # expires while held
        replica_b = _lane(slots=1, db=db, replica_id="replica-b")
        ctx_b = replica_b.acquire()
        await ctx_b.__aenter__()  # steals the expired slot
        await ctx_a.__aexit__(None, None, None)  # A's stale release
        assert db.docs["0"]["owner"].startswith("replica-b:"), "the reclaimed slot keeps its new owner"

    asyncio.run(scenario())


def test_a_lost_lease_is_observable():
    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        lane = _lane(slots=1, db=db, heartbeat_ms=10, lease_fresh_ms=30)
        async with lane.acquire() as lease:
            db.docs["0"]["owner"] = "thief:taken"  # the slot is stolen under us
            # The heartbeat renews within one tick; the renewal matches
            # nothing (a foreign owner, unexpired) — wait_lost resolves.
            await asyncio.wait_for(lease.wait_lost(), timeout=5)

    asyncio.run(scenario())


def test_a_store_outage_does_not_lose_the_lease():
    """A renewal that cannot reach the store retries: nobody can steal
    while the store cannot answer either side (ADR-017 D7's failure-mode
    consistency)."""

    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        lane = _lane(slots=1, db=db, heartbeat_ms=10, lease_fresh_ms=60_000)
        async with lane.acquire() as lease:
            original_execute = db.execute

            def flaky(query, count=None, batch_size=None, ttl=None, bind_vars=None):
                raise ConnectionError("the store is down")

            db.execute = flaky
            await asyncio.sleep(0.05)  # two heartbeat ticks fail; the lease holds
            db.execute = original_execute
            try:
                await asyncio.wait_for(lease.wait_lost(), timeout=0.05)
                raise AssertionError("retried renewals must not resolve wait_lost")
            except TimeoutError:
                pass

    asyncio.run(scenario())


def test_a_cursorless_renewal_does_not_lose_the_lease():
    """A driver that answers None instead of a cursor is an outage, not a
    zero match: the heartbeat retries and the lease holds (a zero would abort
    the run as a definitively lost lease)."""

    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        lane = _lane(slots=1, db=db, heartbeat_ms=10, lease_fresh_ms=60_000)
        async with lane.acquire() as lease:
            original_execute = db.execute
            loop = asyncio.get_running_loop()
            retried_twice = asyncio.Event()
            renewals = 0

            def cursorless(query, count=None, batch_size=None, ttl=None, bind_vars=None):
                nonlocal renewals
                if "UPDATE" in query:
                    renewals += 1
                    if renewals >= 2:
                        # Set from the worker thread on the loop, never directly.
                        loop.call_soon_threadsafe(retried_twice.set)
                    return None
                return original_execute(query, count, batch_size, ttl, bind_vars)

            db.execute = cursorless
            # TWO renewals answered no cursor: the heartbeat RETRIED, it did
            # not stop after the first failure.
            await asyncio.wait_for(retried_twice.wait(), timeout=5)
            db.execute = original_execute
            try:
                await asyncio.wait_for(lease.wait_lost(), timeout=0.05)
                raise AssertionError("a cursorless renewal must not resolve wait_lost")
            except TimeoutError:
                pass

    asyncio.run(scenario())


def test_missing_collection_demand_names_the_tier():
    db = FakeStoreDb(collection_exists=False)
    lane = _lane(slots=1, db=db)
    with pytest.raises(ValueError, match="migrate tier"):
        lane.require_provisioned()


def test_freshness_must_exceed_the_heartbeat():
    db = FakeStoreDb(collection_exists=True)
    with pytest.raises(ValueError, match="must exceed"):
        ArangoAdmissionLane(db, slots=1, heartbeat_ms=60_000, lease_fresh_ms=10_000)


def test_slots_must_be_positive():
    db = FakeStoreDb(collection_exists=True)
    with pytest.raises(ValueError, match="at least one slot"):
        ArangoAdmissionLane(db, slots=0, heartbeat_ms=1, lease_fresh_ms=2)


def test_a_cancellation_during_the_claim_releases_the_claimed_slot():
    """A cancellation delivered while the claim round-trip is in flight
    must not strand the doc the write just committed: the cancelled
    acquisition releases its claim by owner (the flock pool's
    _SlotClaim discipline, carried to the store pool)."""

    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        lane = _lane(slots=1, db=db, replica_id="replica-a")
        gate = threading.Event()
        entered = threading.Event()
        _gated_insert(db, gate, entered=entered)
        ctx = lane.acquire()
        task = asyncio.ensure_future(ctx.__aenter__())
        # The write must have STARTED: a wait that timed out would leave
        # the store untouched and the assertion below vacuously true.
        assert await asyncio.to_thread(entered.wait, 5), "the claim write started"
        task.cancel()
        gate.set()  # the write commits while the cancellation is pending
        with pytest.raises(asyncio.CancelledError):
            await task
        assert db.docs == {}, "the stranded claim doc was released by the cancelled acquisition"

    asyncio.run(scenario())


def test_a_store_failure_on_the_claim_update_is_the_typed_configuration_answer():
    """A store write failure on the claim's conditional UPDATE (the first
    leg every claim runs) is the typed configuration answer — the honest
    503, never a raw driver exception (the #2278 discipline, the same
    treatment the INSERT leg already gets)."""

    async def scenario():
        db = FakeStoreDb(collection_exists=True)

        def broken(query, count=None, batch_size=None, ttl=None, bind_vars=None):
            raise ConnectionError("the store is down")

        db.execute = broken
        lane = _lane(slots=1, db=db)
        with pytest.raises(LaneConfigError):
            async with lane.acquire():
                pass

    asyncio.run(scenario())


def test_non_positive_heartbeat_or_freshness_is_refused_by_name():
    """A zero or negative heartbeat would run the renewal in a tight loop
    (one conditional write per event-loop tick per held slot): the
    constructor refuses the value, naming both knobs (the same
    fail-closed treatment the freshness-exceeds-heartbeat pair gets)."""
    db = FakeStoreDb(collection_exists=True)
    with pytest.raises(ValueError, match="AGENT_LANE_HEARTBEAT_MS"):
        ArangoAdmissionLane(db, slots=1, heartbeat_ms=0, lease_fresh_ms=60000)
    with pytest.raises(ValueError, match="AGENT_LANE_LEASE_FRESH_MS"):
        ArangoAdmissionLane(db, slots=1, heartbeat_ms=10000, lease_fresh_ms=-1)


def test_the_unwind_release_outlives_the_dying_write():
    """The unwind's release must not race the cancelled write's own
    thread: the doc the write commits must be REMOVED by the release,
    not left behind it. The gate opens a beat after the cancel — by then
    a release that did not wait for the write has already run (and
    removed nothing), so the commit strands; a release that outlives the
    write removes what it committed."""

    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        lane = _lane(slots=1, db=db, replica_id="replica-a")
        gate = threading.Event()
        committed = threading.Event()
        entered = threading.Event()
        _gated_insert(db, gate, committed=committed, entered=entered)
        ctx = lane.acquire()
        task = asyncio.ensure_future(ctx.__aenter__())
        # The write must have STARTED: a wait that timed out would leave
        # the store untouched and the assertion below vacuously true.
        assert await asyncio.to_thread(entered.wait, 5), "the claim write started"
        task.cancel()
        await asyncio.sleep(0.2)  # a racing release has long since run by now
        gate.set()  # the write commits
        with pytest.raises(asyncio.CancelledError):
            await task
        # The write's thread finishes before the assertion reads the store:
        # a release that ran BEFORE the commit (the race) strands the doc —
        # visible here; a release that OUTLIVED the commit removed it.
        assert await asyncio.to_thread(committed.wait, 2), "the gated write completed"
        assert db.docs == {}, "the release outlived the write and removed what it committed"

    asyncio.run(scenario())


async def _claimed_lane(slots: int = 1):
    """One store, one replica and the given number of claimed slots."""

    db = FakeStoreDb(collection_exists=True)
    lane = _lane(slots=slots, db=db, replica_id="replica-a")
    contexts = []
    for _ in range(slots):
        ctx = lane.acquire()
        await ctx.__aenter__()
        contexts.append(ctx)
    return db, lane, contexts


class CursorCountError(RuntimeError):
    """The driver's own exception name (python-arango raises it from
    ``Cursor.__len__`` when the query ran without ``count=True``)."""


class _CountlessCursor:
    """A python-arango Cursor whose ``count`` was never requested.

    The real driver's ``Cursor`` raises ``CursorCountError`` from
    ``__len__`` in exactly this state, and a bare truthiness test
    (``rows or []``) calls ``__len__``: the adapter must count by
    ITERATION, never by asking the cursor its length.
    """

    def __init__(self, rows):
        self._rows = rows

    def __iter__(self):
        return iter(self._rows)

    def __len__(self):
        raise CursorCountError("cursor count not enabled")


def test_the_claim_count_never_reads_the_cursor_length():
    """A count-less cursor still yields its rows: the admission claim is
    decided by iterating, not by ``len``/truthiness of the cursor."""

    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        original = db.execute

        def execute(query, count=None, batch_size=None, ttl=None, bind_vars=None):
            result = original(query, count, batch_size, ttl, bind_vars)
            return _CountlessCursor(result) if isinstance(result, list) else result

        db.execute = execute
        lane = _lane(slots=1, db=db, replica_id="replica-a")
        async with lane.acquire() as _lease:
            pass  # the claim was taken without asking the cursor its length

    asyncio.run(scenario())


def test_a_cursorless_answer_at_the_claim_is_the_store_outage():
    """A driver that answers None instead of a cursor (a future driver, a
    double) is the store's outage: the admission answers LaneConfigError,
    never an empty match (the heartbeat reads zero as a lost lease) and
    never a bare TypeError outside the classifier."""

    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        original = db.execute

        def execute(query, count=None, batch_size=None, ttl=None, bind_vars=None):
            if "UPDATE" in query:
                return None
            return original(query, count, batch_size, ttl, bind_vars)

        db.execute = execute
        lane = _lane(slots=1, db=db, replica_id="replica-a")
        with pytest.raises(LaneConfigError):
            async with lane.acquire():
                pass

    asyncio.run(scenario())


def _breaking_store(db, *, failures: int | None = 0):
    """A store whose REMOVE (the release write) fails.

    The file's own seam: the store, not the adapter's private method —
    the belt's release is proven against the write the store actually
    sees. ``failures`` is the number of REMOVE calls that fail (0 = none,
    None = all of them).
    """

    original = db.execute
    calls: list[str] = []

    def execute(query, count=None, batch_size=None, ttl=None, bind_vars=None):
        if "REMOVE" in query:
            calls.append(bind_vars["key"])
            if failures is None or len(calls) <= failures:
                raise ConnectionError("the store is down")
        return original(query, count, batch_size, ttl, bind_vars)

    db.execute = execute
    return calls


class _FatalRelease(BaseException):
    """A release failure the belt's ``except Exception`` does not catch —
    the class of failures that reaches the belt's own warning (a
    ``CancelledError``; a ``KeyboardInterrupt`` aborts the drain before
    the warning is ever written).

    Its ``str()`` is EMPTY, like a ``CancelledError``'s: that is the case
    the belt's warning rendering has to survive — under ``%s`` it would
    print a bare colon and no reason at all. The override states the
    invariant (a no-argument ``BaseException`` happens to stringify to
    the empty string too); it keeps it true if the raise site ever gains
    an argument.
    """

    def __str__(self) -> str:
        return ""


class _FakeClock:
    """The lane module's own clock, scripted.

    Only the module's ``time`` reference is replaced — the event loop's
    own clock is untouched. The scripted monotonic values decide when the
    belt's budget runs out, without the test waiting for it.
    """

    def __init__(self, monotonic_values: list[float]):
        self._values = list(monotonic_values)
        self._last = 0.0

    def monotonic(self) -> float:
        if self._values:
            self._last = self._values.pop(0)
        return self._last

    def time(self) -> float:
        return time.time()


def test_the_shutdown_belt_keeps_a_claim_whose_release_failed(monkeypatch):
    """#2571: a release write that fails transiently stays tracked.

    The belt exists to RETRY a release the run-end path could not write
    (``acquire``'s own comment states the rule). Popping the entry before
    the write makes a failed release forget its claim: the doc stays owned
    in the store and nothing in the process can retry it. The entry must
    leave ``_held`` only when the release succeeded.
    """

    async def scenario():
        db, lane, contexts = await _claimed_lane()
        monkeypatch.setattr(lane_module, "_RELEASE_BACKOFF_S", 0)
        _breaking_store(db, failures=lane_module._RELEASE_ATTEMPTS)
        await lane.release_all()  # every release write fails
        assert "0" in lane._held, "the failed release stays tracked for a retry"
        assert db.docs, "the claim doc is still owned in the store"
        await lane.release_all()  # the belt's second chance (the store healed)
        assert lane._held == {}, "the successful retry drops the entry"
        assert db.docs == {}, "the successful retry removed the claim doc"
        for ctx in contexts:
            await ctx.__aexit__(None, None, None)  # the run's own exit: the doc is already gone

    asyncio.run(scenario())


def test_the_run_end_release_keeps_a_failed_claim_tracked():
    """The rule is the same on the run-end path: a release write that
    fails leaves the claim TRACKED, and the shutdown belt retries it.

    The run ends here, not at the drain: the claim that this path failed
    to release must still be the belt's to release, or the slot stays
    claimed in the store until the freshness window lapses.
    """

    async def scenario():
        db, lane, contexts = await _claimed_lane()
        _breaking_store(db, failures=1)  # the run-end write fails
        await contexts[0].__aexit__(None, None, None)  # the run ends
        assert "0" in lane._held, "the failed run-end release stays tracked"
        assert db.docs, "the claim doc is still owned in the store"
        await lane.release_all()  # the belt's second chance
        assert lane._held == {}, "the successful retry drops the entry"
        assert db.docs == {}, "the successful retry removed the claim doc"

    asyncio.run(scenario())


def test_the_belt_names_the_slot_it_lost(caplog):
    """A claim whose release raised (not a store error — a failure the
    belt cannot retry) is logged with its SLOT: the operator debugging
    the drain must know which claim died."""

    async def scenario():
        db, lane, contexts = await _claimed_lane()
        original = db.execute

        def execute(query, count=None, batch_size=None, ttl=None, bind_vars=None):
            if "REMOVE" in query:
                raise _FatalRelease()
            return original(query, count, batch_size, ttl, bind_vars)

        db.execute = execute
        with caplog.at_level(logging.WARNING, logger="capabilities.adapters.arangodb.lane"):
            await lane.release_all()
        # The belt's OWN warning, not any other line that happens to name
        # the slot (the failed release and the give-up name it too).
        messages = [record.getMessage() for record in caplog.records]
        assert any("the shutdown release raised for slot 0" in message for message in messages), (
            "the belt did not name the slot it lost"
        )
        # The reason is rendered from the exception itself: its ``str()`` is
        # empty, so only the type shows.
        assert any("_FatalRelease()" in message for message in messages), "the belt did not render the reason"
        db.execute = original
        for ctx in contexts:
            await ctx.__aexit__(None, None, None)

    asyncio.run(scenario())


def test_a_successful_run_end_release_drops_the_tracking_entry():
    """The other direction of the rule: a run-end release that SUCCEEDED
    leaves no tracking entry behind (the claim is released, not tracked
    for a retry that would never come)."""

    async def scenario():
        db, lane, contexts = await _claimed_lane()
        await contexts[0].__aexit__(None, None, None)  # the run ends, the release succeeds
        assert lane._held == {}, "the released claim left its tracking entry behind"
        assert db.docs == {}, "the claim doc was removed"

    asyncio.run(scenario())


def test_the_belt_retries_a_failed_release_within_the_drain(monkeypatch):
    """The drain is the LAST chance: the belt retries the failed write
    itself (bounded), so a transient store error does not leave the slot
    claimed until the freshness window lapses — the lane would be one slot
    short for a minute although the run is over."""

    async def scenario():
        db, lane, contexts = await _claimed_lane()
        monkeypatch.setattr(lane_module, "_RELEASE_BACKOFF_S", 0)
        calls = _breaking_store(db, failures=1)
        await lane.release_all()
        assert len(calls) == 2, "the belt retried the failed release"
        assert db.docs == {}, "the retry released the claim: the slot is not short for a minute"
        assert lane._held == {}, "the released claim left the tracking entry"
        for ctx in contexts:
            await ctx.__aexit__(None, None, None)  # the run's own exit: the doc is already gone

    asyncio.run(scenario())


def test_the_belt_releases_the_claims_together():
    """The claims are independent writes on distinct slots: released
    together, the drain's wall time is the slowest claim's, not the sum —
    the drain must stay inside the pod's stop grace whatever the number
    of claims."""

    async def scenario():
        db, lane, contexts = await _claimed_lane(slots=2)
        original = db.execute
        state = {"in_flight": 0, "peak": 0}

        def execute(query, count=None, batch_size=None, ttl=None, bind_vars=None):
            if "REMOVE" in query:
                state["in_flight"] += 1
                state["peak"] = max(state["peak"], state["in_flight"])
                time.sleep(0.1)
                state["in_flight"] -= 1
            return original(query, count, batch_size, ttl, bind_vars)

        db.execute = execute
        await lane.release_all()
        assert state["peak"] == 2, "the claims were NOT released together"
        assert db.docs == {}, "both claims were released"
        for ctx in contexts:
            await ctx.__aexit__(None, None, None)

    asyncio.run(scenario())


def test_the_belt_stops_retrying_when_its_budget_is_spent(monkeypatch):
    """The belt's budget bounds the retries: a claim whose write keeps
    failing is given its first attempt and then left to the lazy
    reclaim — the drain must not outlast the pod's stop grace."""

    async def scenario():
        db, lane, contexts = await _claimed_lane()
        monkeypatch.setattr(lane_module, "_RELEASE_BACKOFF_S", 0)
        # The scripted clock: the belt's deadline is computed from the
        # first reading, and the retry check reads a clock already past it.
        monkeypatch.setattr(lane_module, "time", _FakeClock([0.0, 100.0]))
        calls = _breaking_store(db, failures=None)
        await lane.release_all()
        assert len(calls) == 1, "the belt did not retry past its budget"
        assert "0" in lane._held, "the claim stays tracked for the lazy reclaim"
        for ctx in contexts:
            await ctx.__aexit__(None, None, None)

    asyncio.run(scenario())


def test_the_belt_budget_is_one_deadline_for_the_whole_belt(monkeypatch):
    """The budget is computed ONCE for the whole belt: the deadline is
    shared by every claim, not recomputed per claim (a per-claim budget
    would hand a late claim a fresh one, and the belt's guarantee would
    depend on how many claims it holds).

    The shared deadline is observable in the retries: with a per-claim
    deadline the second claim would compute its own (from a clock already
    past the first one's) and would retry.
    """

    async def scenario():
        db, lane, contexts = await _claimed_lane(slots=2)
        monkeypatch.setattr(lane_module, "_RELEASE_BACKOFF_S", 0)
        clock = _FakeClock([0.0, 100.0, 100.0])  # the deadline, then the two checks
        monkeypatch.setattr(lane_module, "time", clock)
        calls = _breaking_store(db, failures=None)
        await lane.release_all()
        assert len(calls) == 2, "the budget was recomputed per claim: a claim retried past it"
        for ctx in contexts:
            await ctx.__aexit__(None, None, None)

    asyncio.run(scenario())


@pytest.mark.parametrize("trigger", ["belt", "run-end"])
def test_a_claim_that_replaced_the_released_one_keeps_its_tracking_entry(trigger):
    """A claim that took the slot DURING the release await is not the
    claim that was released: dropping the tracking entry by key alone
    would lose the live claim, and nothing could retry it. The entry
    leaves ``_held`` only when it is still the one that was released.

    Both release paths carry the rule (the run-end release and the
    shutdown belt), so both are covered here.
    """

    async def scenario():
        db, lane, contexts = await _claimed_lane()
        original = db.execute

        def execute(query, count=None, batch_size=None, ttl=None, bind_vars=None):
            if "REMOVE" in query:
                lane._held[bind_vars["key"]] = "replica-b:other-claim"  # taken over mid-await
            return original(query, count, batch_size, ttl, bind_vars)

        db.execute = execute
        if trigger == "belt":
            await lane.release_all()
        else:
            await contexts[0].__aexit__(None, None, None)
        assert lane._held.get("0") == "replica-b:other-claim", "the release dropped a claim it did not release"

    asyncio.run(scenario())
