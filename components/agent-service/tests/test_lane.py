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
import threading

import pytest
from fixtures.store_fake import FakeStoreDb

from agent.lane import LaneBusyError, LaneConfigError
from capabilities.adapters import lane as lane_module
from capabilities.adapters.lane import ArangoAdmissionLane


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


def test_the_shutdown_belt_keeps_a_claim_whose_release_failed():
    """#2571: a release write that fails transiently stays tracked.

    The belt exists to RETRY a release the run-end path could not write
    (``acquire``'s own comment states the rule). Popping the entry before
    the write makes a failed release forget its claim: the doc stays owned
    in the store and nothing in the process can retry it. The entry must
    leave ``_held`` only when the release succeeded.
    """

    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        lane = _lane(slots=1, db=db, replica_id="replica-a")
        ctx = lane.acquire()
        await ctx.__aenter__()
        original_release = lane._release

        async def failing_release(key, owner):
            raise RuntimeError("transient store write failure")

        lane._release = failing_release
        await lane.release_all()  # every release write fails
        assert "0" in lane._held, "the failed release stays tracked for a retry"
        assert db.docs, "the claim doc is still owned in the store"
        lane._release = original_release
        await lane.release_all()  # the belt's second chance
        assert lane._held == {}, "the successful retry drops the entry"
        assert db.docs == {}, "the successful retry removed the claim doc"
        await ctx.__aexit__(None, None, None)  # the run's own exit: the doc is already gone

    asyncio.run(scenario())


def test_the_belt_retries_a_failed_release_within_the_drain():
    """The drain is the LAST chance: the belt retries the failed write
    itself (bounded), so a transient store error does not leave the slot
    claimed until the freshness window lapses — the lane would be one slot
    short for a minute although the run is over."""

    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        lane = _lane(slots=1, db=db, replica_id="replica-a")
        ctx = lane.acquire()
        await ctx.__aenter__()
        original_release = lane._release
        attempts = {"count": 0}

        async def flaky_release(key, owner):
            attempts["count"] += 1
            if attempts["count"] == 1:
                raise RuntimeError("transient store write failure")
            await original_release(key, owner)

        lane._release = flaky_release
        await lane.release_all()
        assert attempts["count"] == 2, "the belt retried the failed release"
        assert db.docs == {}, "the retry released the claim: the slot is not short for a minute"
        assert lane._held == {}, "the released claim left the tracking entry"
        await ctx.__aexit__(None, None, None)  # the run's own exit: the doc is already gone

    asyncio.run(scenario())


def test_the_belt_does_not_drop_a_claim_that_replaced_the_one_it_released():
    """A claim that took the slot DURING the belt's release await is not
    the claim the belt released: popping by key alone would drop the live
    claim's tracking entry, and the belt could never retry it. The entry
    leaves ``_held`` only when it is still the one that was released.
    """

    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        lane = _lane(slots=1, db=db, replica_id="replica-a")
        ctx = lane.acquire()
        await ctx.__aenter__()
        original_release = lane._release

        async def reclaiming_release(key, owner):
            lane._held[key] = "replica-b:other-claim"  # the slot is taken over mid-await
            await original_release(key, owner)

        lane._release = reclaiming_release
        await lane.release_all()
        assert lane._held.get("0") == "replica-b:other-claim", "the belt dropped a claim it did not release"
        await ctx.__aexit__(None, None, None)

    asyncio.run(scenario())


def test_the_run_end_release_does_not_drop_a_claim_that_replaced_its_own():
    """The same invariant on the run-end path: the claim that took the
    slot while the release was in flight keeps its tracking entry."""

    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        lane = _lane(slots=1, db=db, replica_id="replica-a")
        ctx = lane.acquire()
        await ctx.__aenter__()
        original_release = lane._release

        async def reclaiming_release(key, owner):
            lane._held[key] = "replica-b:other-claim"
            await original_release(key, owner)

        lane._release = reclaiming_release
        await ctx.__aexit__(None, None, None)
        assert lane._held.get("0") == "replica-b:other-claim", "the run-end release dropped a claim it did not release"

    asyncio.run(scenario())


def test_the_belt_stops_retrying_when_its_budget_is_spent(monkeypatch):
    """The belt's budget bounds the WHOLE belt, not each claim.

    The store's own call bound (10 s) times the attempts times the number
    of claims would outlast the pod's stop grace: a drain that is
    SIGKILLed leaves exactly the state the belt exists to prevent. The
    budget bounds the RETRIES — every claim still gets its first attempt.
    """

    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        lane = _lane(slots=1, db=db, replica_id="replica-a")
        ctx = lane.acquire()
        await ctx.__aenter__()
        original_release = lane._release
        attempts = {"count": 0}

        async def failing_release(key, owner):
            attempts["count"] += 1
            raise RuntimeError("transient store write failure")

        lane._release = failing_release
        monkeypatch.setattr(lane_module, "_RELEASE_BUDGET_S", 0)  # the budget is spent
        await lane.release_all()
        assert attempts["count"] == 1, "the belt did not retry past its budget"
        assert "0" in lane._held, "the claim stays tracked for the lazy reclaim"
        lane._release = original_release
        await ctx.__aexit__(None, None, None)

    asyncio.run(scenario())


def test_the_belt_budget_bounds_the_whole_belt_not_each_claim(monkeypatch):
    """The budget is for the WHOLE belt: a claim that comes after the
    budget is spent gets its FIRST attempt and no retry.

    A budget recomputed per claim would give every claim a fresh one, so
    a store that keeps failing would hold the drain for attempts x claims
    x the store's own call bound — past the pod's stop grace, and a
    SIGKILLed drain leaves exactly the state the belt exists to prevent.
    """

    async def scenario():
        db = FakeStoreDb(collection_exists=True)
        lane = _lane(slots=2, db=db, replica_id="replica-a")
        ctx_a = lane.acquire()
        await ctx_a.__aenter__()
        ctx_b = lane.acquire()
        await ctx_b.__aenter__()
        attempts: dict[str, int] = {}

        async def slow_first_release(key, owner):
            attempts[key] = attempts.get(key, 0) + 1
            if key == "0":
                await asyncio.sleep(1.0)  # the first claim's release burns the budget
            raise RuntimeError("transient store write failure")

        lane._release = slow_first_release
        monkeypatch.setattr(lane_module, "_RELEASE_BUDGET_S", 0.5)
        await lane.release_all()
        assert attempts.get("0") == 1, "the first claim was retried past the budget"
        assert attempts.get("1") == 1, "the budget was recomputed per claim: the second claim was retried"
        await ctx_a.__aexit__(None, None, None)
        await ctx_b.__aexit__(None, None, None)

    asyncio.run(scenario())
