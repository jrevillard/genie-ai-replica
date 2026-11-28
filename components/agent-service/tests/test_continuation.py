# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The continuation contract: user-bound, expiring, carrying a derived key.

Every assertion here is a contract obligation. A test that cannot fail is a
test that proves nothing, so each one states the behaviour it pins.
"""

import pytest
from pydantic import ValidationError

from agent.continuation import (
    Continuation,
    PendingCall,
    derive_idempotency_key,
    parse_continuation,
    serialize_continuation,
)


def a_pending_call(**overrides) -> PendingCall:
    fields: dict = {
        "tool": "scheduler.book_slot",
        "arguments": {"slot_id": "slot-7", "patient_name": "Ada"},
        "kind": "approval",
        "label": "Book the slot",
        "argument_summary": "slot_id=slot-7, patient_name=Ada",
        "risk": "write",
        "idempotency_key": "k" * 32,
        "options": ("slot-7", "slot-9"),
    }
    fields.update(overrides)
    return PendingCall(**fields)


def a_continuation(**overrides) -> Continuation:
    fields: dict = {
        "version": 1,
        "pipeline": "errand",
        "step_index": 1,
        "pending_calls": (a_pending_call(),),
        "step_outputs": ("slots: slot-7, slot-9",),
        "user_id": "u-1",
        "run_id": "run-1",
        "minted_at": 1000.0,
        "lifetime_s": 86400,
    }
    fields.update(overrides)
    return Continuation(**fields)


def test_a_continuation_refuses_a_foreign_user():
    """The continuation is bound to the user who minted it: a mismatch is a
    refusal reason naming the user, the owner passes. This is the binding
    the resume checks before any dispatch."""
    continuation = a_continuation(user_id="u-1")
    reason = continuation.refuses_user("u-2")
    assert reason is not None
    assert "u-2" in reason
    assert continuation.refuses_user("u-1") is None


def test_an_expired_continuation_is_expired():
    """The lifetime is carried at mint: once `now` passes minted_at plus
    the carried lifetime the continuation is expired, just before it the
    pause is still resumable."""
    continuation = a_continuation(minted_at=1000.0, lifetime_s=86400)
    assert continuation.expired(1000.0 + 86400 + 1) is True
    assert continuation.expired(1000.0 + 86400 - 1) is False


def test_a_corrupt_payload_parses_to_none():
    """A truncated or forged continuation parses to None — never a crash,
    and never a payload through whose version the core does not speak."""
    assert parse_continuation("not json") is None
    assert parse_continuation('{"version": 2, "pipeline": "errand"}') is None


def test_the_round_trip_preserves_everything():
    """serialize then parse is lossless — including the pending calls'
    idempotency keys and options (the resume dispatches exactly what the
    pause minted)."""
    continuation = a_continuation()
    parsed = parse_continuation(serialize_continuation(continuation))
    assert parsed == continuation
    assert parsed is not None
    assert parsed.pending_calls[0].idempotency_key == "k" * 32
    assert parsed.pending_calls[0].options == ("slot-7", "slot-9")


def test_the_models_forbid_unknown_fields():
    """The repo's contract style: an unknown field is a constructor error,
    not silently carried data."""
    with pytest.raises(ValidationError):
        a_continuation(surprise=1)
    with pytest.raises(ValidationError):
        a_pending_call(surprise=1)


def test_the_idempotency_key_is_derived_from_the_turn_and_the_call():
    """The key is DETERMINISTIC: the same (user, question, tool, arguments)
    derive the same key, so a user retrying the TURN derives the same key
    and the mock's dedupe absorbs the second write — swapping the
    derivation for uuid4 reds the same-inputs assert. A changed argument
    derives a different key, and the canonical JSON makes the derivation
    insensitive to the arguments' dict key order."""
    base = {
        "user_id": "u-1",
        "question": "book the first slot",
        "tool": "scheduler.book_slot",
        "arguments": {"slot_id": "slot-7", "patient_name": "Ada"},
    }
    first = derive_idempotency_key(**base)
    assert first == derive_idempotency_key(**base)
    assert len(first) == 32
    changed_arguments = {**base, "arguments": {"slot_id": "slot-9", "patient_name": "Ada"}}
    assert derive_idempotency_key(**changed_arguments) != first
    assert derive_idempotency_key(
        user_id="u-1",
        question="book the first slot",
        tool="scheduler.book_slot",
        arguments={"b": 2, "a": 1},
    ) == derive_idempotency_key(
        user_id="u-1",
        question="book the first slot",
        tool="scheduler.book_slot",
        arguments={"a": 1, "b": 2},
    )
