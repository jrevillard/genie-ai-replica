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
    canonical_json,
    derive_idempotency_key,
    parse_continuation,
    serialize_continuation,
)

# The signing secret the suite's round-trips use — the same value the
# conftest's orchestrator config carries, so a mint→resume round-trip
# verifies end to end.
PAUSE_SECRET = "the-tests-pause-signing-secret"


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


def test_a_signed_continuation_round_trips_and_an_unsigned_one_refuses():
    """The continuation is an UNAUTHENTICATED client-held blob — the BFF
    stores it opaque and hands it back verbatim — so the mint signs it and
    the resume verifies the signature: the honest mint→resume round-trip
    still parses losslessly under the secret, while a payload forged from
    scratch (any well-formed continuation JSON) carries no verifying MAC
    and parses to None. Swapping the MAC check for a pass-through reds
    THIS pin."""
    continuation = a_continuation()
    signed = serialize_continuation(continuation, secret=PAUSE_SECRET)
    assert signed != serialize_continuation(continuation)
    parsed = parse_continuation(signed, secret=PAUSE_SECRET)
    assert parsed == continuation
    # A forged-from-scratch payload: valid JSON, no MAC appended.
    assert parse_continuation(continuation.model_dump_json(), secret=PAUSE_SECRET) is None
    # Unset secret (the None default) keeps reading the raw payload.
    assert parse_continuation(serialize_continuation(continuation)) == continuation


def test_a_tampered_signed_payload_parses_to_none():
    """A MAC over the payload makes the blob tamper-evident: flipping one
    character of the serialized body (here a step_index digit) breaks the
    signature and the payload parses to None — the same unusable-never-
    crash contract as a corrupt payload. Verifying against the UNtampered
    bytes, or appending the MAC after the tamper, reds THIS pin."""
    signed = serialize_continuation(a_continuation(step_index=1), secret=PAUSE_SECRET)
    tampered = signed.replace('"step_index":1', '"step_index":9')
    assert tampered != signed
    assert parse_continuation(tampered, secret=PAUSE_SECRET) is None


def test_canonical_json_keeps_the_ascii_form_the_fingerprint_hashed():
    """The canonical form escapes non-ASCII characters (``ensure_ascii``):
    the version-record fingerprint's bytes were defined with it, so the
    shared helper hashes the SAME bytes the fingerprint always did — a
    dropped ``ensure_ascii`` changes the definition for non-ASCII values
    and reds THIS pin."""
    assert canonical_json({"label": "café"}) == '{"label":"caf\\u00e9"}'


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


def test_the_idempotency_key_is_derived_from_the_turn_the_call_and_the_nonce():
    """The key is DETERMINISTIC per mint: the same (user, question, tool,
    arguments, nonce, call_index) derive the same key, and the canonical
    JSON makes the derivation insensitive to the arguments' dict key
    order. The ``nonce`` is the mint's per-pause uniqueness fact — the
    pause arguments are the constant template plus the same question
    text, so two genuinely distinct bookings over one turn MUST derive
    different keys (a shared key would make a conforming server replay
    the FIRST booking); dropping the nonce from the material reds THIS
    pin. The trade-off is documented on the derivation: the §4.9
    turn-retry dedupe needs the BFF's turn identity (plan-3)."""
    base = {
        "user_id": "u-1",
        "question": "book the first slot",
        "tool": "scheduler.book_slot",
        "arguments": {"slot_id": "slot-7", "patient_name": "Ada"},
        "nonce": "nonce-1",
        "call_index": 0,
    }
    first = derive_idempotency_key(**base)
    assert first == derive_idempotency_key(**base)
    assert len(first) == 32
    # Two DISTINCT mints over identical turns: different nonce, different
    # key — the collision the per-mint nonce exists to prevent.
    assert derive_idempotency_key(**{**base, "nonce": "nonce-2"}) != first
    changed_arguments = {**base, "arguments": {"slot_id": "slot-9", "patient_name": "Ada"}}
    assert derive_idempotency_key(**changed_arguments) != first
    assert derive_idempotency_key(
        user_id="u-1",
        question="book the first slot",
        tool="scheduler.book_slot",
        arguments={"b": 2, "a": 1},
        nonce="nonce-1",
        call_index=0,
    ) == derive_idempotency_key(
        user_id="u-1",
        question="book the first slot",
        tool="scheduler.book_slot",
        arguments={"a": 1, "b": 2},
        nonce="nonce-1",
        call_index=0,
    )


def test_the_turn_id_replaces_the_user_as_the_turn_identity():
    """When the caller names a turn id (the BFF's queryId, §4.9's turn
    identity), it REPLACES the user in the derivation material: two calls
    that share the turn id derive the SAME key even over DIFFERENT users
    — the turn, not the account, is the dedupe unit the caller retries —
    and two different turn ids derive different keys. The nonce keeps its
    role unchanged: distinct pauses over one turn still collide on
    nothing. Dropping the turn id from the material reds THIS pin; the
    no-turn-id calls keep the ``(user_id, question)`` identity — the
    pre-turn-id behavior, pinned by the derivation test above."""
    common = {
        "question": "book the first slot",
        "tool": "scheduler.book_slot",
        "arguments": {"slot_id": "slot-7", "patient_name": "Ada"},
        "nonce": "nonce-1",
        "call_index": 0,
    }
    # Same turn id, same everything: the same key, deterministically.
    first = derive_idempotency_key(user_id="u-1", **common, turn_id="q-1")
    assert first == derive_idempotency_key(user_id="u-1", **common, turn_id="q-1")
    assert len(first) == 32
    # The turn id REPLACES the user: a different account on the same
    # turn derives the SAME key — the retried turn is one dedupe unit.
    assert first == derive_idempotency_key(user_id="u-2", **common, turn_id="q-1")
    # Two different turn ids: different keys.
    assert derive_idempotency_key(user_id="u-1", **common, turn_id="q-2") != first
    # A None turn id keeps the user identity: it derives exactly what the
    # no-turn-id derivation derives (the material falls back to user_id).
    assert derive_idempotency_key(user_id="u-1", **common, turn_id=None) == derive_idempotency_key(
        user_id="u-1", **common
    )
    assert derive_idempotency_key(user_id="u-1", **common, turn_id="q-1") != derive_idempotency_key(
        user_id="u-1", **common
    )


def test_the_call_index_separates_two_identical_calls_of_one_pause():
    """Two pending calls of the SAME tool with IDENTICAL arguments in one
    pause share every derivation input except the call's PENDING INDEX —
    without that index they mint the SAME key, and a conforming server
    silently dedupes the second write against the first (the issue-2304
    gap). The semantics are decided explicitly: two identical calls are
    TWO writes, so the index enters the material — derivations differing
    ONLY by the index derive different keys, and the same index derives
    the same key (the determinism pin above keeps holding). Dropping the
    index from the material reds THIS pin."""
    base = {
        "user_id": "u-1",
        "question": "book the first slot",
        "tool": "scheduler.book_slot",
        "arguments": {"slot_id": "slot-7", "patient_name": "Ada"},
        "nonce": "nonce-1",
    }
    first = derive_idempotency_key(**base, call_index=0)
    assert first == derive_idempotency_key(**base, call_index=0)
    assert len(first) == 32
    # The identical sibling — same turn, same tool, same arguments, same
    # pause nonce — derives a DIFFERENT key at its own pending index.
    assert derive_idempotency_key(**base, call_index=1) != first
