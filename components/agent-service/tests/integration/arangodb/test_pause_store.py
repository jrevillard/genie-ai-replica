# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pause store against a REAL ArangoDB: the encrypted round trip, the
single-use conditional writes and the corrupt-record refusals, over the
provisioned ``agentPauses`` collection and its TTL index.

What only the engine can prove: the consume/unconsume AQL really flips
exactly one doc under its filter (a racing pair has one winner), and the
stored envelope really carries no plaintext.
"""

import asyncio
import time

from agent.pause_store import PauseCorrupt, PauseRecord
from capabilities.adapters.arangodb.pause import ArangoPauseStore

SECRET = "integration-pause-secret"
OTHER_SECRET = "another-pause-secret"
BLOB = '{"continuation": "the pending call arguments"}'
BINDING = "https://keycloak.example/realms/genie#user-1"


def record(pause_id="pause-1", nonce="nonce-1"):
    minted = time.time()
    return PauseRecord(
        pause_id=pause_id,
        blob=BLOB,
        nonce=nonce,
        user_binding=BINDING,
        minted_at=minted,
        lifetime_s=60,
        expires_at=minted + 60 + 5,
    )


def store(db, secret=SECRET):
    return ArangoPauseStore(db, secret=secret)


def test_require_provisioned_accepts_the_provisioned_store(arango_db):
    store(arango_db).require_provisioned()


def test_round_trip_is_encrypted_at_rest(arango_db):
    adapter = store(arango_db)
    asyncio.run(adapter.save(record()))
    loaded = asyncio.run(adapter.load("pause-1"))
    assert loaded is not None
    assert loaded.blob == BLOB
    assert loaded.user_binding == BINDING
    assert loaded.nonce == "nonce-1"
    assert loaded.consumed is False
    raw = arango_db.collection("agentPauses").get("pause-1")
    # The two PII sinks are ciphertext: neither the arguments nor the identity
    # appear in the stored doc.
    assert "the pending call arguments" not in raw["blob"]
    assert "user-1" not in raw["user_binding"]


def test_consume_is_single_use(arango_db):
    adapter = store(arango_db)
    asyncio.run(adapter.save(record()))
    assert asyncio.run(adapter.consume("pause-1", "nonce-1")) is True
    assert asyncio.run(adapter.consume("pause-1", "nonce-1")) is False
    loaded = asyncio.run(adapter.load("pause-1"))
    assert loaded is not None and loaded.consumed is True


def test_a_wrong_nonce_neither_consumes_nor_rearms(arango_db):
    adapter = store(arango_db)
    asyncio.run(adapter.save(record()))
    assert asyncio.run(adapter.consume("pause-1", "other-nonce")) is False
    assert asyncio.run(adapter.consume("pause-1", "nonce-1")) is True
    assert asyncio.run(adapter.unconsume("pause-1", "other-nonce")) is False


def test_unconsume_rearms_only_a_consumed_pause(arango_db):
    adapter = store(arango_db)
    asyncio.run(adapter.save(record()))
    assert asyncio.run(adapter.unconsume("pause-1", "nonce-1")) is False
    assert asyncio.run(adapter.consume("pause-1", "nonce-1")) is True
    assert asyncio.run(adapter.unconsume("pause-1", "nonce-1")) is True
    assert asyncio.run(adapter.consume("pause-1", "nonce-1")) is True


def test_an_absent_pause_loads_as_none(arango_db):
    assert asyncio.run(store(arango_db).load("no-such-pause")) is None


def test_a_tampered_blob_is_corrupt(arango_db):
    adapter = store(arango_db)
    asyncio.run(adapter.save(record()))
    arango_db.collection("agentPauses").update({"_key": "pause-1", "blob": "not-a-fernet-token"})
    try:
        asyncio.run(adapter.load("pause-1"))
    except PauseCorrupt:
        return
    raise AssertionError("a tampered blob loaded instead of raising PauseCorrupt")


def test_a_foreign_keyed_blob_is_corrupt(arango_db):
    """A record written by another deployment's secret cannot decrypt here:
    the key is the identity of the writer, so a mismatch is a corrupt
    payload, never a silent plaintext read."""
    asyncio.run(store(arango_db, secret=OTHER_SECRET).save(record()))
    try:
        asyncio.run(store(arango_db).load("pause-1"))
    except PauseCorrupt:
        return
    raise AssertionError("a foreign-keyed blob loaded instead of raising PauseCorrupt")
