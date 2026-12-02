# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pause continuation — a core model, serialized into the emitted events.

A paused segment ends with a continuation carrying everything the resumed
segment needs: which pipeline stopped, at which step, the pending calls with
their idempotency keys, and the step outputs needed to finish. The payload
is opaque to the BFF — serialized into the emitted events, stored, handed
back verbatim on the resume request; the core is the only validator of it.

The continuation is bound to the user who minted it and carries its own
lifetime; the resume refuses a foreign user and an expired continuation.
The payload is also SIGNED: with the deployment's pause secret the mint
appends an HMAC over the serialized body and the resume verifies it, so a
tampered or forged blob is the same unusable payload any corrupt string
is (the knob is fail-closed — an unset secret keeps the pause path dark).
The resume request's decision models (:class:`PauseDecision`,
:class:`ResumeBody`) live beside it: they are the wire's ``{continuation,
decisions[]}`` pair, validated here so the transport layer cannot widen
the shape.
"""

import hashlib
import hmac
import json
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

MAC_SEPARATOR = "#"
"""The signed continuation's separator: the wire form is
``<payload>#<hmac-sha256-hex>``. The payload is compact JSON — it never
ends with ``#`` — and the MAC is hex, so the LAST separator always bounds
the payload, even when a string inside it carries one."""


def canonical_json(value: dict) -> str:
    """The argument serialization the idempotency derivation and the
    version-record fingerprint hash: sorted keys, no insignificant
    whitespace, non-ASCII characters escaped (``ensure_ascii``) — the same
    mapping always hashes the same, whatever order its keys arrived in,
    and the bytes are the SAME definition the fingerprint has always
    hashed (the explicit ``ensure_ascii=True`` keeps it that way against a
    future default flip)."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def in_pending_order(decisions: "tuple[PauseDecision, ...]") -> "list[PauseDecision]":
    """The decisions in PENDING-CALL order — the ONE sort every resume
    surface shares. The carry builder lists the minted keys in this order
    and BOTH dispatch paths (the simple pre-step, the pipeline's resume
    step) dispatch in it, so the positional key resolution (#2307) holds
    BY CONSTRUCTION, not by three copy-pasted lambdas agreeing: a tie-break
    change lands here and nowhere else."""
    return sorted(decisions, key=lambda decision: decision.call_index)


def derive_idempotency_key(
    user_id: str,
    question: str,
    tool: str,
    arguments: dict,
    *,
    nonce: str,
    turn_id: str | None = None,
    call_index: int,
) -> str:
    """The write-call idempotency key, derived from the TURN, the call,
    the mint's nonce and the call's PENDING INDEX.

    The turn identity is ``turn_id`` when the caller names one (the BFF's
    queryId, carried on every run request — §4.9's turn identity, the
    completion of the trade-off this derivation once documented as
    outstanding), falling back to ``(user_id, question)`` when absent —
    the original identity, unchanged for a caller that does not name a
    turn. The turn id REPLACES the user in the material: the retried turn
    is one dedupe unit regardless of which account rode the requests. The
    run id is deliberately NOT an input — a run is a fresh uuid, so a key
    built on it would change when the user retries the turn. The
    ``nonce`` is a fresh value the mint draws ONCE per pause
    (``agent/pause.py``) and feeds to every pending call's derivation: it
    STAYS in the material even with a turn id, because the pause
    arguments are the constant template plus the same question text —
    without it two genuinely distinct bookings over one turn would
    derive the SAME key and a conforming server would replay the FIRST
    booking (booked:true, silently). ``call_index`` is the call's
    position in its pause's ``pending_calls`` (0 for a single-call
    pause, the mint threads ``enumerate``): two pending calls of the
    SAME tool with IDENTICAL arguments in ONE pause share every other
    input, so without the index they would mint the SAME key and a
    conforming server would dedupe the second write against the first.
    The semantics are explicit: two identical calls are TWO writes —
    each mints its own key at its own index. What the turn id buys sits
    beside that uniqueness: the derivation's identity component is the
    TURN — stable across a turn's requests and its retries — rather than
    the account; the exactly-once dispatch itself stays the carried
    key's job, backstopped by the BFF's single-use decision endpoint.

    One home: the pause mints through this function and the resume
    dispatches the carried value — nothing derives a key elsewhere.
    """
    material = "\x00".join((turn_id or user_id, question, tool, canonical_json(arguments), nonce, str(call_index)))
    return hashlib.sha256(material.encode("utf-8")).hexdigest()[:32]


class PendingCall(BaseModel):
    """One call waiting for its decision. The idempotency key is DERIVED
    (turn + call + the mint's nonce + the call's pending index) at pause
    and carried in the continuation: every resume is a NEW run — the
    key, not the run, makes the write exactly-once."""

    model_config = ConfigDict(extra="forbid")

    tool: str
    arguments: dict
    kind: Literal["approval", "input"]
    label: str
    argument_summary: str
    risk: Literal["read", "write"] | None  # the tool's DECLARED risk; None = none declared
    idempotency_key: str  # derive_idempotency_key — minted at pause (with the mint's nonce), carried
    options: tuple[str, ...] = ()
    template_slot: str | None = None

    def arguments_for(self, chosen_option: str | None) -> dict:
        """The dispatch arguments: the recorded ones, with the template slot
        filled from the decision — an input call's option is what the
        pending arguments were waiting for (§5.4: the pending call's
        arguments are built from that option). An approval call carries no
        slot: the arguments return as recorded."""
        arguments = dict(self.arguments)
        if self.template_slot is not None:
            arguments[self.template_slot] = chosen_option
        return arguments

    def executes_with(self, decision: "PauseDecision") -> bool:
        """Whether THIS decision executes this call — the exactly-once
        hinge: an input call executes whatever option the caller chose (the
        option IS the decision), an approval call executes only an explicit
        ``approve is True``. ONE home: the resume's validation, the seeded
        resume facts and the resumed runtime's pre-step all read this same
        predicate, so a refused call can never mean "dispatch" on one path
        and "skip" on another."""
        return self.kind == "input" or decision.approve is True


class PauseDecision(BaseModel):
    """One caller decision for ONE pending call (§5.4): an approval call
    takes ``approve``; an input call takes ``chosen_option`` — a value
    outside the pending call's declared options is refused by the resume's
    validation and never reaches the tool's arguments."""

    model_config = ConfigDict(extra="forbid")

    call_index: int = Field(ge=0)
    approve: bool | None = None
    chosen_option: str | None = None


class ResumeBody(BaseModel):
    """The resume request's body (§6.1, verbatim): the continuation the BFF
    stored verbatim and one decision per pending call. The core is the only
    validator of the continuation — the BFF never opens it (AD-12)."""

    model_config = ConfigDict(extra="forbid")

    continuation: str
    decisions: tuple[PauseDecision, ...]


class Continuation(BaseModel):
    """The paused segment's resume payload: user-bound, expiring, carrying
    the derived idempotency keys."""

    model_config = ConfigDict(extra="forbid")

    version: Literal[1]
    pipeline: str  # the pipeline id that paused ("simple" for a simple run's pause)
    step_index: int
    pending_calls: tuple[PendingCall, ...]
    # POSITIONAL over the pipeline's steps before the pause index — a
    # skipped optional step holds None (its slot exists, its output does
    # not), so a second pause's mint keeps the alignment the next resume
    # maps back onto the steps by position.
    step_outputs: tuple[str | None, ...]
    user_id: str
    run_id: str  # audit data — the resume does NOT check it
    minted_at: float
    lifetime_s: int  # the deployment's pause TTL, carried at mint

    def expired(self, now: float) -> bool:
        """True once ``now`` has passed the carried lifetime: the resume
        validates against the CONTINUATION's carried value, so a knob
        change never strands a live pause."""
        return now >= self.minted_at + self.lifetime_s

    def refuses_user(self, user_id: str) -> str | None:
        """The user-mismatch reason, or None when the user owns it. The
        plan binding — the resume's request naming this continuation's
        pipeline — is the other replay guard, checked beside this one."""
        if user_id != self.user_id:
            return f"continuation is bound to user {self.user_id!r}, refusing user {user_id!r}"
        return None


def sign_continuation(raw: str, secret: str) -> str:
    """The continuation's signed wire form: HMAC-SHA256 (hex) over the raw
    payload bytes, appended after the separator. The continuation is an
    UNAUTHENTICATED client-held blob — the BFF stores it opaque and hands
    it back verbatim — so an unsigned payload lets a forger craft step
    indices, pending calls and options and book an arbitrary slot. The
    MAC is the deployment's integrity fact: only payloads this service
    serialized verify, because only it holds the secret."""
    mac = hmac.new(secret.encode("utf-8"), raw.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{raw}{MAC_SEPARATOR}{mac}"


def serialize_continuation(continuation: Continuation, *, secret: str | None = None) -> str:
    """The continuation's wire form: compact JSON, opaque to the BFF. With
    a ``secret`` the payload is signed (:func:`sign_continuation`) — the
    orchestrator's mint signs and its resume verifies, passing the same
    deployment knob through both."""
    raw = continuation.model_dump_json()
    return sign_continuation(raw, secret) if secret else raw


def parse_continuation(raw: str, *, secret: str | None = None) -> Continuation | None:
    """The continuation back from its wire form, or None on any invalid
    payload — a truncated, forged or foreign-shaped string never crashes
    the resume; it is refused. With a ``secret`` the payload MUST carry a
    verifying MAC: a missing or mismatched one is the same unusable-
    never-crash refusal as any invalid payload."""
    if secret:
        payload, separator, mac = raw.rpartition(MAC_SEPARATOR)
        if not payload or not separator or not mac:
            return None
        expected = hmac.new(secret.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(mac, expected):
            return None
        raw = payload
    try:
        return Continuation.model_validate_json(raw)
    except (ValidationError, ValueError):
        return None
