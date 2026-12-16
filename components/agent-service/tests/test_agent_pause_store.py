# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pause store port's contract: what the core may assume from ANY
implementation. The in-memory double here is the shape the orchestrator
tests drive; the store adapter's own suite (test_adapters_pause.py) proves
the real one against a fake db."""

import asyncio
from dataclasses import dataclass, replace

import pytest

from agent.pause_store import (
    PAUSE_RECORD_GRACE_S,
    PauseCorrupt,
    PauseRecord,
    PauseStore,
    PauseUnavailable,
)

BINDING = "https://id.example/realms/genie#user-1"
PAUSE_ID = "a" * 32
NONCE = "n" * 32


@dataclass
class _FakeRow:
    """The double's mutable row: the port record plus its consumed flip."""

    record: PauseRecord
    consumed: bool = False


class FakePauseStore:
    """The in-memory double of the PauseStore contract."""

    def __init__(self) -> None:
        self._rows: dict[str, _FakeRow] = {}

    def require_provisioned(self) -> None:
        return None

    async def save(self, record: PauseRecord) -> None:
        self._rows[record.pause_id] = _FakeRow(record)

    async def load(self, pause_id: str) -> PauseRecord | None:
        row = self._rows.get(pause_id)
        if row is None or row.record.expires_at < 1.0:  # the swept mark
            return None
        return replace(row.record, consumed=row.consumed)

    async def consume(self, pause_id: str, nonce: str) -> bool:
        row = self._rows.get(pause_id)
        if row is None or row.consumed or row.record.nonce != nonce:
            return False
        row.consumed = True
        return True

    async def sweep(self, now: float) -> None:
        for pause_id in [p for p, row in self._rows.items() if row.record.expires_at < now]:
            self._rows[pause_id].record = replace(self._rows[pause_id].record, expires_at=0.0)

    def row(self, pause_id: str) -> _FakeRow:
        return self._rows[pause_id]


def _record(**overrides) -> PauseRecord:
    defaults = dict(
        pause_id=PAUSE_ID,
        blob='{"version":1,"pipeline":"simple"}',
        nonce=NONCE,
        user_binding=BINDING,
        minted_at=1000.0,
        lifetime_s=3600,
        expires_at=1000.0 + 3600 + PAUSE_RECORD_GRACE_S,
    )
    defaults.update(overrides)
    return PauseRecord(**defaults)


def test_consume_flips_single_use_exactly_once():
    store = FakePauseStore()
    asyncio.run(store.save(_record()))
    assert asyncio.run(store.consume(PAUSE_ID, NONCE)) is True
    assert store.row(PAUSE_ID).consumed is True
    assert asyncio.run(store.consume(PAUSE_ID, NONCE)) is False


def test_consume_refuses_a_foreign_nonce():
    store = FakePauseStore()
    asyncio.run(store.save(_record()))
    assert asyncio.run(store.consume(PAUSE_ID, "other")) is False
    assert store.row(PAUSE_ID).consumed is False


def test_load_of_unknown_pause_answers_none():
    store = FakePauseStore()
    assert asyncio.run(store.load("missing")) is None


def test_sweep_erases_only_records_past_their_bound():
    store = FakePauseStore()
    asyncio.run(store.save(_record(pause_id="live", expires_at=2000.0)))
    asyncio.run(store.save(_record(pause_id="gone", expires_at=1999.0)))
    asyncio.run(store.sweep(2000.0))
    assert asyncio.run(store.load("gone")) is None
    assert asyncio.run(store.load("live")) is not None


def test_grace_constant_is_bounded():
    """The grace is the bounded margin over the pause lifetime (T9): a
    positive constant, never unbounded."""
    assert 0 < PAUSE_RECORD_GRACE_S <= 86400


def test_errors_are_runtime_classifications():
    assert issubclass(PauseUnavailable, RuntimeError)
    assert issubclass(PauseCorrupt, RuntimeError)


def test_protocol_is_satisfied_by_the_double():
    assert isinstance(FakePauseStore(), PauseStore)
