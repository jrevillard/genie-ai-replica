# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The run store adapter's pins (ADR-017 D4+D5, ADR-018 R9/T10).

Mutation-sensitive: every pin names the production line whose break turns
it red. The suite defines an aql double, so it self-asserts faithfulness -
the component's call-shape contract (``tests/test_aql_call_shapes.py``)
turns a double-carrying suite without the assert red.
"""

import asyncio
import base64
import hashlib
import hmac
import json
from pathlib import Path

import pytest
from conftest import assert_module_aql_fakes_faithful
from cryptography.fernet import Fernet

from agent.run_store import (
    AuditVerdict,
    RunRecord,
    RunStoreUnavailable,
    RunUsageEntry,
    ToolAuditEntry,
)
from capabilities.adapters.arangodb.run_store import ArangoRunStore, _row_material

assert_module_aql_fakes_faithful(Path(__file__))

SECRET = "audit-secret"
PAUSE_SECRET = "pause-secret"
RUN_ID = "run-1"


def _mac_key(secret: str) -> bytes:
    return hashlib.sha256(b"agent-audit-mac\0" + secret.encode("utf-8")).digest()


def _fernet(secret: str) -> Fernet:
    key = base64.urlsafe_b64encode(hashlib.sha256(b"agent-audit-enc\0" + secret.encode("utf-8")).digest())
    return Fernet(key)


def _row_mac(material: dict, secret: str = SECRET) -> str:
    return hmac.new(
        _mac_key(secret),
        b"row\0" + json.dumps(material, sort_keys=True, separators=(",", ":")).encode(),
        hashlib.sha256,
    ).hexdigest()


def _count_mac(run_id: str, count: int, secret: str = SECRET) -> str:
    material = f"{run_id}:{count}".encode()
    return hmac.new(_mac_key(secret), b"count\0" + material, hashlib.sha256).hexdigest()


TTL_INDEX = {"type": "ttl", "fields": ["expires_at"]}
COLLECTIONS = ("agentRuns", "agentUsage", "agentToolAudit")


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


class FakeAql:
    """The aql double, faithful to the driver's execute signature: it
    applies the adapter's UPDATE statements against the db's doc store."""

    def __init__(self, db):
        self._db = db
        self.queries: list[tuple[str, dict | None]] = []

    def execute(self, query, count=None, batch_size=None, ttl=None, bind_vars=None):
        self.queries.append((query, bind_vars))
        if self._db._driver_error is not None:
            raise self._db._driver_error
        if "UPDATE" in query and "agentRuns" in query:
            doc = self._db.docs.get(bind_vars["run_id"])
            if doc is None:
                return []
            # finish_run's patch bind object is applied verbatim.
            patch = bind_vars.get("patch") or {k: v for k, v in bind_vars.items() if k != "run_id"}
            doc.update(patch)
            return [doc["_key"]]
        if "FILTER" in query and "agentToolAudit" in query:
            run_id = bind_vars["run_id"]
            rows = [dict(d) for k, d in sorted(self._db.docs.items()) if k.startswith(f"{run_id}:")]
            return rows
        raise AssertionError(f"unexpected aql query: {query}")


class FakeDb:
    """The db double: the aql surface plus the schema surface (read-only -
    the migrate tier provisions, the store only demands)."""

    def __init__(self, *, exists=True, indexes=None, schema_error=None, driver_error=None, missing=()):
        self.docs: dict[str, dict] = {}
        self.aql = FakeAql(self)
        self.calls: list[str] = []
        self._exists = exists
        self._indexes = indexes
        self._schema_error = schema_error
        self._driver_error = driver_error
        self._missing = set(missing)

    def has_collection(self, name):
        self.calls.append(f"has_collection:{name}")
        if self._schema_error is not None:
            raise self._schema_error
        return self._exists and name not in self._missing

    def collection(self, name):
        self.calls.append(f"collection:{name}")
        if self._driver_error is not None:
            raise self._driver_error
        return FakeCollection(self.docs, self._indexes)


def _run_record(**overrides) -> RunRecord:
    defaults = dict(run_id=RUN_ID, started_at=1000.0, pipeline=None, expires_at=9999.0)
    defaults.update(overrides)
    return RunRecord(**defaults)


def _audit_entry(**overrides) -> ToolAuditEntry:
    defaults = dict(
        run_id=RUN_ID,
        call_id="c1",
        tool="search_knowledge",
        outcome="ok",
        error_code=None,
        duration_ms=10.0,
        bytes=64,
        dispatched_at=1001.0,
        expires_at=9999.0,
        arguments={"q": "x"},
    )
    defaults.update(overrides)
    return ToolAuditEntry(**defaults)


def _store(db, **overrides):
    defaults = dict(audit_key=SECRET, now=lambda: 1000.0)
    defaults.update(overrides)
    return ArangoRunStore(db, **defaults)


def _seed_run(db, *, count: int | None = 1, count_mac: str | None = None):
    db.docs[RUN_ID] = {
        "_key": RUN_ID,
        "started_at": 1000.0,
        "pipeline": None,
        "expires_at": 9999.0,
        "audit_call_count": count,
        "audit_call_count_mac": count_mac if count_mac is not None else _count_mac(RUN_ID, count or 0),
    }


def _seed_row(db, *, rank: int = 0, mutate: dict | None = None, secret: str = SECRET):
    material = {
        "run_id": RUN_ID,
        "rank": rank,
        "call_id": f"c{rank}",
        "tool": "search_knowledge",
        "outcome": "ok",
        "error_code": None,
        "duration_ms": 10.0,
        "bytes": 64,
        "dispatched_at": 1001.0,
        "args_digest": "d" * 32,
        "args_encrypted_present": False,
        "idempotency_key": None,
        "approved_by": None,
        "approved_at": None,
    }
    if mutate:
        material.update(mutate)
    doc = dict(material)
    doc["_key"] = f"{RUN_ID}:{rank}"
    # The reader normalizes integral floats to ints (ArangoDB answers a
    # written 1.0 as 1): the seeded MAC is over the same material the
    # adapter defines, or a legitimate seeded row would read red.
    doc["row_mac"] = _row_mac(_row_material(material), secret)
    db.docs[doc["_key"]] = doc


# --- provisioning -----------------------------------------------------------


@pytest.mark.parametrize("collection", COLLECTIONS)
def test_require_provisioned_demands_every_collection(collection):
    db = FakeDb(missing={collection})
    with pytest.raises(ValueError, match=collection):
        _store(db).require_provisioned()


def test_require_provisioned_demands_the_ttl_indexes():
    db = FakeDb(indexes=[])
    with pytest.raises(ValueError, match="ttl"):
        _store(db).require_provisioned()


def test_require_provisioned_passes_on_the_provisioned_schema():
    assert _store(FakeDb()).require_provisioned() is None


# --- writes -----------------------------------------------------------------


def test_start_run_inserts_the_run_record_verbatim():
    db = FakeDb()
    asyncio.run(_store(db).start_run(_run_record()))
    doc = db.docs[RUN_ID]
    assert doc["_key"] == RUN_ID
    assert doc["expires_at"] == 9999.0
    # The start envelope carries only the start facts; finish_run owns the rest.
    assert "execution_versions" not in doc
    assert "outcome" not in doc


def test_record_usage_inserts_the_ledger_row():
    db = FakeDb()
    entry = RunUsageEntry(
        run_id=RUN_ID, usage={"outcome": "answered", "steps": 3}, recorded_at=1002.0, expires_at=9999.0
    )
    asyncio.run(_store(db).record_usage(entry))
    doc = db.docs[RUN_ID]
    assert doc["usage"] == {"outcome": "answered", "steps": 3}
    assert doc["outcome"] == "answered"


def test_record_tool_call_stores_the_digest_and_mac_never_the_arguments():
    db = FakeDb()
    rank = asyncio.run(_store(db).record_tool_call(_audit_entry()))
    assert rank == 0
    doc = db.docs[f"{RUN_ID}:0"]
    assert doc["_key"] == f"{RUN_ID}:0"
    assert "arguments" not in doc
    assert len(doc["args_digest"]) == 32
    assert "args_encrypted" not in doc
    # The MAC verifies over exactly the material fields.
    from capabilities.adapters.arangodb.run_store import _ROW_MAC_FIELDS

    material = {name: doc[name] for name in _ROW_MAC_FIELDS}
    # Integral floats normalize to ints: ArangoDB answers a written 1.0 as 1,
    # so the stored MAC is over the adapter's own normalized material (the
    # same function both store sides use, never a second copy of the rule).
    assert doc["row_mac"] == _row_mac(_row_material(material))


def test_the_writer_material_is_strict_about_every_mac_field():
    """A field added to the key list but forgotten in the written doc must be
    a KeyError, never a silently MAC'd null that verifies green forever."""
    with pytest.raises(KeyError):
        _row_material({"run_id": RUN_ID}, strict=True)
    # The reader tolerates a missing field: that absence is its own finding.
    assert _row_material({"run_id": RUN_ID})["rank"] is None


def test_second_call_takes_the_next_rank():
    db = FakeDb()
    store = _store(db)
    asyncio.run(store.record_tool_call(_audit_entry()))
    rank = asyncio.run(store.record_tool_call(_audit_entry(call_id="c2")))
    assert rank == 1


def test_failed_insert_does_not_consume_a_rank():
    db = FakeDb(driver_error=_DriverFailure("boom"))
    store = _store(db)
    with pytest.raises(RunStoreUnavailable):
        asyncio.run(store.record_tool_call(_audit_entry()))
    db._driver_error = None
    rank = asyncio.run(store.record_tool_call(_audit_entry(call_id="c2")))
    assert rank == 0


def test_approval_row_keeps_arguments_encrypted_under_the_audit_key():
    db = FakeDb()
    entry = _audit_entry(
        tool="book_slot",
        arguments={"slot": "am", "date": "2027-01-02"},
        idempotency_key="idem-1",
        approved_by="https://id.example/realms/genie#u-1",
        approved_at=1001.5,
    )
    asyncio.run(_store(db).record_tool_call(entry))
    doc = db.docs[f"{RUN_ID}:0"]
    assert "arguments" not in doc
    plain = _fernet(SECRET).decrypt(doc["args_encrypted"].encode()).decode()
    assert json.loads(plain) == {"slot": "am", "date": "2027-01-02"}
    assert doc["approved_by"] == "https://id.example/realms/genie#u-1"
    assert doc["approved_at"] == 1001.5


def test_driver_failure_is_the_store_outage():
    db = FakeDb(driver_error=_DriverFailure("boom"))
    with pytest.raises(RunStoreUnavailable):
        asyncio.run(_store(db).record_tool_call(_audit_entry()))


def test_a_cursorless_answer_at_finish_is_the_store_outage():
    """A driver that answers None instead of a cursor (a future driver, a
    double) is classified as the store outage: finish_run answers
    RunStoreUnavailable, never a bare TypeError escaping the classifier."""
    db = FakeDb()
    store = _store(db)
    asyncio.run(store.start_run(_run_record()))
    db.aql.execute = lambda *args, **kwargs: None
    with pytest.raises(RunStoreUnavailable):
        asyncio.run(
            store.finish_run(
                RUN_ID,
                outcome="answered",
                finished_at=1010.0,
                last_seq=4,
                execution_versions={"runtime": "loop"},
                audit_call_count=0,
            )
        )


class _SinglePassRows:
    """A cursor-shaped answer iterable ONCE: a real driver cursor is
    consumed, so a second iteration yields nothing."""

    def __init__(self, rows):
        self._rows = list(rows)
        self._consumed = False

    def __iter__(self):
        if self._consumed:
            return iter(())
        self._consumed = True
        return iter(self._rows)


def test_the_run_record_match_is_read_once_from_the_cursor():
    """finish_run reads the matched count ONCE: re-iterating the consumed
    cursor would read empty and raise a false store outage."""
    db = FakeDb()
    store = _store(db)
    asyncio.run(store.start_run(_run_record()))
    execute = db.aql.execute
    db.aql.execute = lambda *args, **kwargs: _SinglePassRows(execute(*args, **kwargs))
    asyncio.run(
        store.finish_run(
            RUN_ID,
            outcome="answered",
            finished_at=1010.0,
            last_seq=4,
            execution_versions={"runtime": "loop"},
            audit_call_count=0,
        )
    )


# --- finalize + the named reader -------------------------------------------


def test_finalize_returns_the_count_and_writes_nothing():
    db = FakeDb()
    store = _store(db)
    asyncio.run(store.start_run(_run_record()))
    asyncio.run(store.record_tool_call(_audit_entry()))
    count = asyncio.run(store.finalize_audit(RUN_ID))
    assert count == 1
    # Count-only finalize: the count pair lands via finish_run, not here.
    assert "audit_call_count" not in db.docs[RUN_ID]


def test_finish_run_writes_the_maced_count_onto_the_run_record():
    db = FakeDb()
    store = _store(db)
    asyncio.run(store.start_run(_run_record()))
    asyncio.run(store.record_tool_call(_audit_entry()))
    count = asyncio.run(store.finalize_audit(RUN_ID))
    asyncio.run(
        store.finish_run(
            RUN_ID,
            outcome="answered",
            finished_at=1010.0,
            last_seq=4,
            execution_versions={"runtime": "loop"},
            audit_call_count=count,
        )
    )
    doc = db.docs[RUN_ID]
    assert doc["audit_call_count"] == 1
    assert doc["audit_call_count_mac"] == _count_mac(RUN_ID, 1)
    assert doc["outcome"] == "answered" and doc["finished_at"] == 1010.0


def test_verify_is_green_on_a_clean_run():
    db = FakeDb()
    store = _store(db)
    asyncio.run(store.start_run(_run_record()))
    asyncio.run(store.record_tool_call(_audit_entry()))
    count = asyncio.run(store.finalize_audit(RUN_ID))
    asyncio.run(
        store.finish_run(
            RUN_ID,
            outcome="answered",
            finished_at=1010.0,
            last_seq=4,
            execution_versions={"runtime": "loop"},
            audit_call_count=count,
        )
    )
    verdict = asyncio.run(store.verify_run_audit(RUN_ID))
    assert isinstance(verdict, AuditVerdict)
    assert verdict.ok, verdict.failures
    assert verdict.rows_checked == 1 and verdict.expected_count == 1


def test_verify_accepts_an_integral_double_count():
    """The engine may answer the stored count as 1.0: it is the same number,
    normalized before the MAC check - not "the run never finalized"."""
    db = FakeDb()
    _seed_run(db, count=1.0, count_mac=_count_mac(RUN_ID, 1))
    _seed_row(db, rank=0)
    verdict = asyncio.run(_store(db).verify_run_audit(RUN_ID))
    assert verdict.ok, verdict.failures
    assert verdict.expected_count == 1


def test_verify_is_red_on_a_deleted_row():
    db = FakeDb()
    _seed_run(db, count=2)
    _seed_row(db, rank=0)
    _seed_row(db, rank=1)
    del db.docs[f"{RUN_ID}:1"]
    verdict = asyncio.run(_store(db).verify_run_audit(RUN_ID))
    assert not verdict.ok
    # A deleted row answers red twice over: the ranks break OR the count
    # stops matching — deleting the LAST row leaves the ranks contiguous
    # and reds on the count instead. Either red is the honest answer.
    assert any(("rank" in failure) or ("count" in failure) for failure in verdict.failures)


def test_verify_is_red_on_a_modified_row():
    db = FakeDb()
    _seed_run(db, count=1)
    _seed_row(db, rank=0)
    db.docs[f"{RUN_ID}:0"]["bytes"] = 9999
    verdict = asyncio.run(_store(db).verify_run_audit(RUN_ID))
    assert not verdict.ok
    assert any("MAC" in failure for failure in verdict.failures)


def test_verify_is_red_on_a_forged_row():
    db = FakeDb()
    _seed_run(db, count=1)
    _seed_row(db, rank=0)
    _seed_row(db, rank=1)
    verdict = asyncio.run(_store(db).verify_run_audit(RUN_ID))
    assert not verdict.ok
    assert any("count" in failure for failure in verdict.failures)


def test_verify_is_red_on_a_count_mac_mismatch():
    db = FakeDb()
    _seed_run(db, count=1, count_mac=_count_mac(RUN_ID, 7))
    _seed_row(db, rank=0)
    verdict = asyncio.run(_store(db).verify_run_audit(RUN_ID))
    assert not verdict.ok
    assert any("count MAC" in failure for failure in verdict.failures)


def test_verify_is_red_without_a_run_record():
    db = FakeDb()
    _seed_row(db, rank=0)
    verdict = asyncio.run(_store(db).verify_run_audit(RUN_ID))
    assert not verdict.ok


def test_verify_is_red_on_a_row_keyed_by_a_foreign_secret():
    db = FakeDb()
    _seed_run(db, count=1)
    _seed_row(db, rank=0, secret="other-venue-key")
    verdict = asyncio.run(_store(db).verify_run_audit(RUN_ID))
    assert not verdict.ok


def test_verify_is_green_on_a_run_that_dispatched_nothing():
    db = FakeDb()
    _seed_run(db, count=0)
    verdict = asyncio.run(_store(db).verify_run_audit(RUN_ID))
    assert verdict.ok and verdict.rows_checked == 0


# --- key domain separation --------------------------------------------------


def test_the_audit_key_is_domain_separated_from_the_pause_secret():
    from capabilities.adapters.arangodb.pause import _key_from_secret

    audit_fernet = base64.urlsafe_b64encode(hashlib.sha256(b"agent-audit-enc\0" + SECRET.encode()).digest())
    pause_fernet = _key_from_secret(PAUSE_SECRET)
    same_secret_pause = base64.urlsafe_b64encode(hashlib.sha256(PAUSE_SECRET.encode()).digest())
    assert audit_fernet != pause_fernet
    assert audit_fernet != same_secret_pause
