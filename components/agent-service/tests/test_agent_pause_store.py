# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pause store port's contract: what the core may assume from ANY
implementation. The in-memory double here is conftest's FakePauseStore —
the same shape the orchestrator suites drive; the store adapter's own
suite (test_adapters_pause.py) proves the real one against a fake db."""

import asyncio

from conftest import FakePauseStore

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
    assert PAUSE_ID in store.consumed
    assert asyncio.run(store.consume(PAUSE_ID, NONCE)) is False


def test_consume_refuses_a_foreign_nonce():
    store = FakePauseStore()
    asyncio.run(store.save(_record()))
    assert asyncio.run(store.consume(PAUSE_ID, "other")) is False
    assert PAUSE_ID not in store.consumed


def test_unconsume_re_arms_the_consumed_pause_under_its_own_nonce():
    """The cancellation re-arm (global-review fix): a run cancelled after
    the gate consumed its pause leaves the pause DECIDABLE — the re-arm
    flips ``consumed`` back, keyed by the mint nonce, so the user can still
    decide. A foreign nonce cannot re-arm."""
    store = FakePauseStore()
    asyncio.run(store.save(_record()))
    assert asyncio.run(store.consume(PAUSE_ID, NONCE)) is True
    assert asyncio.run(store.unconsume(PAUSE_ID, "other")) is False
    assert PAUSE_ID in store.consumed
    assert asyncio.run(store.unconsume(PAUSE_ID, NONCE)) is True
    assert PAUSE_ID not in store.consumed
    assert asyncio.run(store.load(PAUSE_ID)).consumed is False


def test_load_of_unknown_pause_answers_none():
    store = FakePauseStore()
    assert asyncio.run(store.load("missing")) is None


def test_the_grace_constant_is_bounded():
    """The grace is the bounded margin over the pause lifetime (T9): a
    positive constant, never unbounded."""
    assert 0 < PAUSE_RECORD_GRACE_S <= 86400


def test_errors_are_runtime_classifications():
    assert issubclass(PauseUnavailable, RuntimeError)
    assert issubclass(PauseCorrupt, RuntimeError)


def test_protocol_is_satisfied_by_the_double():
    assert isinstance(FakePauseStore(), PauseStore)
