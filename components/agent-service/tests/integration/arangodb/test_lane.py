# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The admission lane against a REAL ArangoDB: the conditional-write claim,
the unique-constraint saturation, the lazy reclaim of an expired claim, the
lost-lease signal and the shutdown belt.

Only the engine proves the conditional writes: the UPDATE-vs-INSERT race and
the owner-keyed release are AQL semantics, and a fake that "matches" what the
query says never shows that the query says it.
"""

import asyncio
import time

import pytest

from agent.lane import LaneBusyError
from capabilities.adapters.arangodb.lane import ArangoAdmissionLane

COLLECTION = "agentLaneSlots"


def lane(db, *, slots=1):
    return ArangoAdmissionLane(db, slots=slots, heartbeat_ms=50, lease_fresh_ms=5000, replica_id="integration-replica")


def test_require_provisioned_accepts_the_provisioned_store(arango_db):
    lane(arango_db).require_provisioned()


def test_a_held_slot_refuses_the_next_claim(arango_db):
    adapter = lane(arango_db)

    async def body():
        async with adapter.acquire():
            with pytest.raises(LaneBusyError):
                async with adapter.acquire():
                    pass

    asyncio.run(body())


def test_release_frees_the_slot_for_the_next_claim(arango_db):
    adapter = lane(arango_db)

    async def body():
        async with adapter.acquire():
            pass
        async with adapter.acquire():
            pass

    asyncio.run(body())
    assert arango_db.collection(COLLECTION).count() == 0


def test_an_expired_claim_is_reclaimed(arango_db):
    now = time.time()
    arango_db.collection(COLLECTION).insert(
        {"_key": "0", "owner": "dead-replica:old", "expires_at": now - 10, "claimed_at": now - 20}
    )

    async def body():
        async with lane(arango_db).acquire():
            doc = arango_db.collection(COLLECTION).get("0")
            assert doc["owner"].startswith("integration-replica:")
            assert doc["expires_at"] > now

    asyncio.run(body())


def test_a_fresh_foreign_claim_is_respected(arango_db):
    now = time.time()
    arango_db.collection(COLLECTION).insert(
        {"_key": "0", "owner": "other-replica:live", "expires_at": now + 60, "claimed_at": now}
    )

    async def body():
        with pytest.raises(LaneBusyError):
            async with lane(arango_db).acquire():
                pass

    asyncio.run(body())
    assert arango_db.collection(COLLECTION).get("0")["owner"] == "other-replica:live"


def test_a_stolen_lease_resolves_lost(arango_db):
    adapter = lane(arango_db)

    async def body():
        async with adapter.acquire() as lease:
            # Another replica takes the slot (its clock ahead, or a manual
            # takeover): the heartbeat's next renewal matches nothing.
            arango_db.collection(COLLECTION).update(
                {"_key": "0", "owner": "thief:claim", "expires_at": time.time() + 60}
            )
            # Bounded, generous: a shared server's round trip can outlast a few
            # heartbeat ticks, and the assertion is that the loss RESOLVES.
            await asyncio.wait_for(lease.wait_lost(), timeout=15)

    asyncio.run(body())


def test_release_all_clears_every_held_claim(arango_db):
    adapter = lane(arango_db, slots=2)

    async def body():
        first = adapter.acquire()
        second = adapter.acquire()
        await first.__aenter__()
        await second.__aenter__()
        try:
            assert arango_db.collection(COLLECTION).count() == 2
            await adapter.release_all()
            assert arango_db.collection(COLLECTION).count() == 0
        finally:
            await first.__aexit__(None, None, None)
            await second.__aexit__(None, None, None)

    asyncio.run(body())
