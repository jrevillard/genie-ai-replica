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
The resume request's decision models (:class:`PauseDecision`,
:class:`ResumeBody`) live beside it: they are the wire's ``{continuation,
decisions[]}`` pair, validated here so the transport layer cannot widen
the shape.
"""

import hashlib
import json
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError


def canonical_json(value: dict) -> str:
    """The argument serialization the idempotency derivation hashes: sorted
    keys, no insignificant whitespace — the same mapping always hashes the
    same, whatever order its keys arrived in."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def derive_idempotency_key(user_id: str, question: str, tool: str, arguments: dict) -> str:
    """The write-call idempotency key, derived from the TURN and the call.

    The turn identity is ``(user_id, question)``; the run id is deliberately
    NOT an input — a run is a fresh uuid, so a key built on it would change
    when the user retries the turn and the retry would land the write twice.
    Same turn + same call derives the same key, so the mock's dedupe absorbs
    the second write. One home: the pause mints through this function and
    the resume dispatches the carried value — nothing derives a key
    elsewhere.
    """
    material = "\x00".join((user_id, question, tool, canonical_json(arguments)))
    return hashlib.sha256(material.encode("utf-8")).hexdigest()[:32]


class PendingCall(BaseModel):
    """One call waiting for its decision. The idempotency key is DERIVED
    (turn + call) at pause and carried in the continuation: every resume is
    a NEW run — the key, not the run, makes the write exactly-once."""

    model_config = ConfigDict(extra="forbid")

    tool: str
    arguments: dict
    kind: Literal["approval", "input"]
    label: str
    argument_summary: str
    risk: Literal["read", "write"] | None  # the tool's DECLARED risk; None = none declared
    idempotency_key: str  # DETERMINISTIC — derive_idempotency_key, minted at pause, carried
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


def serialize_continuation(continuation: Continuation) -> str:
    """The continuation's wire form: compact JSON, opaque to the BFF."""
    return continuation.model_dump_json()


def parse_continuation(raw: str) -> Continuation | None:
    """The continuation back from its wire form, or None on any invalid
    payload — a truncated, forged or foreign-shaped string never crashes
    the resume; it is refused."""
    try:
        return Continuation.model_validate_json(raw)
    except (ValidationError, ValueError):
        return None
