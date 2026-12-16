# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pause store adapter's pins (ADR-017 D3, ADR-018 T9).

Mutation-sensitive: every pin names the production line whose break turns
it red (the house rule). The suite defines an aql double, so it
self-asserts faithfulness — the component's call-shape contract
(``tests/test_aql_call_shapes.py``) turns a double-carrying suite without
the assert red.
"""

import asyncio
import base64
import hashlib
import json
from pathlib import Path

import pytest
from conftest import assert_module_aql_fakes_faithful
from cryptography.fernet import Fernet

from agent.pause_store import PauseCorrupt, PauseRecord, PauseUnavailable
from capabilities.adapters.arangodb.pause import ArangoPauseStore

assert_module_aql_fakes_faithful(Path(__file__))

BINDING = "https://id.example/realms/genie#user-1"
PAUSE_ID = "a" * 32
NONCE = "n" * 32
SECRET = "pause-secret"
BLOB = '{"version":1,"pipeline":"simple","pending_calls":[]}'


def _fernet(secret: str = SECRET) -> Fernet:
    key = base64.urlsafe_b64encode(hashlib.sha256(secret.encode("utf-8")).digest())
    return Fernet(key)


class FakeAql:
    """The aql double, faithful to the driver's execute signature: it
    records (query, bind_vars) and answers BOTH conditional UPDATEs
    (consume, unconsume) against the db's doc store — the query shapes the
    adapter runs."""

    def __init__(self, db):
        self._db = db
        self.queries: list[tuple[str, dict | None]] = []

    def execute(self, query, count=None, batch_size=None, ttl=None, bind_vars=None):
        self.queries.append((query, bind_vars))
        if self._db._driver_error is not None:
            raise self._db._driver_error
        if "UPDATE" in query:
            doc = self._db.docs.get(bind_vars["pause_id"])
            consume = "consumed: true" in query
            unconsume = "consumed: false" in query
            if doc is None or doc.get("nonce") != bind_vars["nonce"]:
                return []
            if consume and doc.get("consumed"):
                return []
            if unconsume and not doc.get("consumed"):
                return []
            doc["consumed"] = consume
            doc["consumed_at"] = bind_vars["now"] if consume else None
            return [doc["_key"]]
        raise AssertionError(f"unexpected aql query: {query}")


TTL_INDEX = {"type": "ttl", "fields": ["expires_at"]}


class FakeCollection:
    def __init__(self, docs, indexes=None):
        self._docs = docs
        self._indexes = [dict(TTL_INDEX)] if indexes is None else list(indexes)

    def indexes(self):
        return list(self._indexes)

    def insert(self, doc):
        if doc["_key"] in self._docs:
            raise _DriverFailure("unique constraint")
        self._docs[doc["_key"]] = dict(doc)

    def get(self, key):
        row = self._docs.get(key)
        return dict(row) if row is not None else None


class _DriverFailure(Exception):
    """The driver's transport-class failure the store outage mapping eats."""


class FakeDb:
    """The db double: the aql surface plus the schema surface (read-only —
    the migrate tier provisions, the store only demands)."""

    def __init__(self, *, exists=True, indexes=None, schema_error=None, driver_error=None):
        self.docs: dict[str, dict] = {}
        self.aql = FakeAql(self)
        self.calls: list[str] = []
        self._exists = exists
        self._indexes = indexes
        self._schema_error = schema_error
        self._driver_error = driver_error

    def has_collection(self, name):
        self.calls.append(f"has_collection:{name}")
        if self._schema_error is not None:
            raise self._schema_error
        return self._exists

    def collection(self, name):
        self.calls.append(f"collection:{name}")
        if self._driver_error is not None:
            raise self._driver_error
        return FakeCollection(self.docs, self._indexes)


def _record(**overrides) -> PauseRecord:
    defaults = dict(
        pause_id=PAUSE_ID,
        blob=BLOB,
        nonce=NONCE,
        user_binding=BINDING,
        minted_at=1000.0,
        lifetime_s=3600,
        # Deliberately NOT minted+lifetime+grace: the adapter stores the
        # record's own expires_at verbatim (the grace arithmetic is the
        # MINT's, the adapter re-derives nothing).
        expires_at=9999.0,
    )
    defaults.update(overrides)
    return PauseRecord(**defaults)


def _store(db, **overrides):
    defaults = dict(secret=SECRET, now=lambda: 5000.0)
    defaults.update(overrides)
    return ArangoPauseStore(db, **defaults)


# ---------------------------------------------------------------------
# The schema is DEMANDED, never created (ADR-017 D2)
# ---------------------------------------------------------------------


def test_a_provisioned_store_passes_the_demand():
    db = FakeDb()
    _store(db).require_provisioned()
    assert db.calls == ["has_collection:agentPauses", "collection:agentPauses"]


def test_a_missing_collection_is_refused_by_name():
    db = FakeDb(exists=False)
    with pytest.raises(ValueError, match="agentPauses.*migrate tier"):
        _store(db).require_provisioned()


def test_a_missing_ttl_index_is_refused():
    """The TTL index IS the erasure (T9): a store without it never erases,
    and the demand names the missing piece instead of half-working."""
    db = FakeDb(indexes=[])
    with pytest.raises(ValueError, match="ttl"):
        _store(db).require_provisioned()


# ---------------------------------------------------------------------
# At rest: the Fernet token is what sits in the collection (T9)
# ---------------------------------------------------------------------


def test_save_stores_an_encrypted_blob_with_the_record_envelope():
    db = FakeDb()
    asyncio.run(_store(db).save(_record()))
    doc = db.docs[PAUSE_ID]
    assert doc["_key"] == PAUSE_ID
    assert doc["nonce"] == NONCE
    assert doc["minted_at"] == 1000.0
    assert doc["lifetime_s"] == 3600
    assert doc["expires_at"] == 9999.0  # verbatim — no re-derivation
    assert doc["consumed"] is False
    assert doc["consumed_at"] is None
    # The binding is identity data (the caller's iss#sub): the at-rest
    # encryption covers it too, not just the blob — the doc stores no
    # plaintext binding.
    assert doc["user_binding"] != BINDING
    assert _fernet().decrypt(doc["user_binding"].encode()).decode() == BINDING
    # The stored blob is NOT the plaintext: it decrypts to it under the
    # same secret, and reads as garbage to a reader without one.
    assert BLOB not in doc["blob"]
    assert _fernet().decrypt(doc["blob"].encode()).decode() == BLOB


def test_save_sweeps_expense_of_nothing_when_the_secret_is_unset():
    """The dark path stays dark: an unset AGENT_PAUSE_SECRET keeps the
    adapter refusing, even when a caller skips the orchestrator's own
    check."""
    db = FakeDb()
    with pytest.raises(ValueError, match="AGENT_PAUSE_SECRET"):
        asyncio.run(_store(db, secret="").save(_record()))
    assert db.docs == {}


def test_a_driver_failure_at_save_is_the_store_outage():
    db = FakeDb(driver_error=_DriverFailure("no route"))
    with pytest.raises(PauseUnavailable):
        asyncio.run(_store(db).save(_record()))


# ---------------------------------------------------------------------
# load: decrypt or refuse, never crash
# ---------------------------------------------------------------------


def test_load_returns_the_record_with_the_decrypted_blob():
    db = FakeDb()
    asyncio.run(_store(db).save(_record()))
    loaded = asyncio.run(_store(db).load(PAUSE_ID))
    assert loaded == _record(consumed=False, consumed_at=None)


def test_load_of_unknown_pause_answers_none():
    db = FakeDb()
    assert asyncio.run(_store(db).load("missing")) is None


def test_load_of_a_tampered_blob_is_corrupt_never_a_crash():
    db = FakeDb()
    asyncio.run(_store(db).save(_record()))
    db.docs[PAUSE_ID]["blob"] = _fernet().encrypt(b'{"forged":true}').decode()[:-4] + "zzzz"
    with pytest.raises(PauseCorrupt):
        asyncio.run(_store(db).load(PAUSE_ID))


def test_load_under_a_foreign_secret_is_corrupt():
    """The key derives from THIS deployment's secret: a record written
    under another secret (a rotated-away one) reads as corrupt, not as a
    crash or a not-found."""
    db = FakeDb()
    asyncio.run(_store(db).save(_record()))
    other = FakeDb()
    other.docs.update(db.docs)
    with pytest.raises(PauseCorrupt):
        asyncio.run(_store(other, secret="another-secret").load(PAUSE_ID))


def test_load_of_a_corrupt_envelope_is_corrupt_never_a_crash():
    """The DECRYPT guards the blob; the ENVELOPE has its own guard: a doc
    whose fields are missing or mistyped (a hand-edited or half-migrated
    row) is :class:`PauseCorrupt` — the invalid-payload refusal — never a
    KeyError that reads as a 500. The numeric fields must be numbers and
    the identity fields strings: a numeric nonce would pass load and only
    surface as a consume that can never match."""
    db = FakeDb()
    asyncio.run(_store(db).save(_record()))
    db.docs[PAUSE_ID].pop("nonce")
    with pytest.raises(PauseCorrupt):
        asyncio.run(_store(db).load(PAUSE_ID))
    db.docs[PAUSE_ID]["nonce"] = NONCE
    db.docs[PAUSE_ID]["minted_at"] = "not-a-number"
    with pytest.raises(PauseCorrupt):
        asyncio.run(_store(db).load(PAUSE_ID))
    db.docs[PAUSE_ID]["minted_at"] = 1000.0
    db.docs[PAUSE_ID]["nonce"] = 42
    with pytest.raises(PauseCorrupt):
        asyncio.run(_store(db).load(PAUSE_ID))
    db.docs[PAUSE_ID]["nonce"] = NONCE
    db.docs[PAUSE_ID]["blob"] = 12345
    with pytest.raises(PauseCorrupt):
        asyncio.run(_store(db).load(PAUSE_ID))
    db.docs[PAUSE_ID]["blob"] = _fernet().encrypt(BLOB.encode()).decode()
    db.docs[PAUSE_ID]["consumed_at"] = "not-a-number"
    with pytest.raises(PauseCorrupt):
        asyncio.run(_store(db).load(PAUSE_ID))
    # `consumed` itself: a truthy mistyped value ("no", 2) would classify a
    # live pause as consumed — the gate would answer 409 until the TTL
    # erasure. Only a real bool passes.
    db.docs[PAUSE_ID]["consumed_at"] = None
    db.docs[PAUSE_ID]["consumed"] = "false"
    with pytest.raises(PauseCorrupt):
        asyncio.run(_store(db).load(PAUSE_ID))


# ---------------------------------------------------------------------
# consume: the conditional single-use flip (ADR-017 D3)
# ---------------------------------------------------------------------


def test_consume_flips_once_on_the_nonce():
    db = FakeDb()
    store = _store(db)
    asyncio.run(store.save(_record()))
    assert asyncio.run(store.consume(PAUSE_ID, NONCE)) is True
    assert db.docs[PAUSE_ID]["consumed"] is True
    assert db.docs[PAUSE_ID]["consumed_at"] == 5000.0
    assert asyncio.run(store.consume(PAUSE_ID, NONCE)) is False


def test_consume_refuses_a_foreign_nonce_and_consumes_nothing():
    db = FakeDb()
    asyncio.run(_store(db).save(_record()))
    assert asyncio.run(_store(db).consume(PAUSE_ID, "other")) is False
    assert db.docs[PAUSE_ID]["consumed"] is False


def test_consume_of_unknown_pause_answers_false():
    db = FakeDb()
    assert asyncio.run(_store(db).consume("missing", NONCE)) is False


def test_a_driver_failure_at_consume_is_the_store_outage():
    db = FakeDb(driver_error=_DriverFailure("no route"))
    with pytest.raises(PauseUnavailable):
        asyncio.run(_store(db).consume(PAUSE_ID, NONCE))


# ---------------------------------------------------------------------
# unconsume: the cancellation re-arm (ADR-017 D3, one conditional flip)
# ---------------------------------------------------------------------


def test_unconsume_re_arms_the_consumed_record_under_its_own_nonce():
    """The re-arm behind the cancellation handler: a run cancelled after
    the gate consumed its pause leaves the pause DECIDABLE — the user can
    still answer it. The flip is conditional on the SAME mint nonce (only
    the holder of the nonce can re-arm) and answers ``False`` when nothing
    matched (already re-armed, foreign nonce, unknown id)."""
    db = FakeDb()
    store = _store(db)
    asyncio.run(store.save(_record()))
    assert asyncio.run(store.consume(PAUSE_ID, NONCE)) is True
    assert asyncio.run(store.unconsume(PAUSE_ID, "other")) is False
    assert db.docs[PAUSE_ID]["consumed"] is True  # the foreign try changed nothing
    assert asyncio.run(store.unconsume(PAUSE_ID, NONCE)) is True
    assert db.docs[PAUSE_ID]["consumed"] is False
    assert db.docs[PAUSE_ID]["consumed_at"] is None
    assert asyncio.run(store.unconsume(PAUSE_ID, NONCE)) is False
    loaded = asyncio.run(store.load(PAUSE_ID))
    assert loaded.consumed is False


def test_unconsume_of_unknown_pause_answers_false():
    db = FakeDb()
    assert asyncio.run(_store(db).unconsume("missing", NONCE)) is False


def test_a_driver_failure_at_unconsume_is_the_store_outage():
    db = FakeDb(driver_error=_DriverFailure("no route"))
    with pytest.raises(PauseUnavailable):
        asyncio.run(_store(db).unconsume(PAUSE_ID, NONCE))


# ---------------------------------------------------------------------
# The house guard: keyword binds on every driver call
# ---------------------------------------------------------------------


def test_every_aql_call_binds_by_keyword():
    db = FakeDb()
    store = _store(db)
    asyncio.run(store.save(_record()))
    asyncio.run(store.consume(PAUSE_ID, NONCE))
    for query, bind_vars in db.aql.queries:
        assert "@pause_id" in query or "@nonce" in query
        assert isinstance(bind_vars, dict)
        assert bind_vars["pause_id"] == PAUSE_ID


def test_the_record_round_trips_through_json():
    """The stored envelope is the handed-over record, byte for byte, once
    decrypted: the adapter adds no field and drops none."""
    db = FakeDb()
    asyncio.run(_store(db).save(_record()))
    doc = db.docs[PAUSE_ID]
    payload = json.loads(_fernet().decrypt(doc["blob"].encode()))
    assert payload == json.loads(BLOB)
