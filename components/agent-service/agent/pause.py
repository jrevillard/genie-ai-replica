# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pause's ONE mint and emit home (ADR agentic-006 §3).

A paused segment ends with two events the CORE emits — ``pause_requested``
then ``run_paused`` — carrying the pause_id and the display-safe fields
only (ADR-017 D3: the serialized continuation rides NO event; it is the
store record's payload, encrypted at rest, keyed by the pause_id). Every
trigger routes through this module: the approval interception mints
through :func:`mint_continuation` and the orchestrator emits through
:func:`emit_pause`, and a pipeline's declared pause step reuses the same
two functions — there is no second mint or emit site for a pause.

The module reads no knob: the lifetime arrives with the call (the
orchestrator reads the deployment's TTL and passes it in), so the mint
stays a pure assembly over the values its caller owns — including the
MINT NONCE, now a parameter: the orchestrator draws it once and shares it
with the store record, whose conditional consume is keyed by it (the
idempotency keys derive from the same nonce, so one draw serves both).
The display fields are deliberately bounded — a label and a truncated
argument summary, never a raw dump that could carry a secret-sized
payload (§7: the display frame carries no raw argument).
"""

import json
import time
import uuid
from typing import Literal

from .continuation import Continuation, PendingCall, derive_idempotency_key
from .events import MESSAGE_TRUNCATION, EventEmitter, EventKind

PAUSE_PIPELINE_SIMPLE = "simple"
"""The pipeline id a simple run's continuation carries (the resume's plan
binding compares against it — a simple run names no plan)."""


def _bounded_summary(arguments: dict) -> str:
    """The pending call's display summary: the arguments' JSON, cut to the
    seam's message bound. One clamp home (``MESSAGE_TRUNCATION``), the
    same cap every event message rides."""
    return json.dumps(arguments)[:MESSAGE_TRUNCATION]


def mint_continuation(
    *,
    pipeline: str,
    step_index: int,
    pending_calls: tuple[tuple[str, dict], ...],
    question: str,
    user_id: str,
    run_id: str,
    lifetime_s: int,
    nonce: str,
    step_outputs: tuple[str, ...] = (),
    kind: Literal["approval", "input"] = "approval",
    risks: tuple[Literal["read", "write"] | None, ...] | None = None,
    options: tuple[str, ...] = (),
    template_slot: str | None = None,
    label: str | None = None,
    turn_id: str | None = None,
) -> Continuation:
    """Assemble the paused segment's continuation from the trigger's raw
    record.

    ``pending_calls`` is the (tool, arguments) pairs the runtime recorded;
    each becomes a :class:`PendingCall` whose idempotency key is DERIVED
    here from the turn, the call, ``nonce`` — the mint's per-pause
    uniqueness fact, DRAWN BY THE CALLER (the orchestrator draws it once,
    shares it with the store record whose consume is keyed by it, and
    every pending call of the pause derives from it) — and the call's
    PENDING INDEX. The nonce makes two distinct pauses over the
    same turn derive DIFFERENT keys (the pause arguments are the constant
    template plus the same question text — a shared key would make a
    conforming server replay the first booking); the index separates
    identical same-tool siblings — two identical calls are two writes
    (the rule lives on the derivation, :func:`derive_idempotency_key`);
    the §4.9 turn-retry dedupe that the
    deterministic key used to buy moves to the BFF's turn identity
    (plan-3). ``lifetime_s`` is the deployment's TTL, carried at mint — the
    resume validates against the carried value, never a re-read knob.
    ``turn_id`` is the run request's turn identity (the BFF's queryId,
    §4.9): it replaces the user in the derivation material when present.
    The turn identity is PER RUN REQUEST — a resumed segment is its own
    turn (the BFF starts a fresh queries doc and sends ITS key), so a
    resume that pauses again mints over the resumed turn's id, never the
    original doc's. ``None`` keeps the ``(user_id, question)`` identity.
    ``label`` is the pause's display text (a pipeline's declared input
    pause names one; ``None`` keeps the recorded tool name). ``risks``
    are the pending calls' DECLARED risk facts, PER CALL (#2308) — a
    tuple parallel to ``pending_calls`` (the caller reads each call's
    risk from the deployment's tool wiring); ``None`` (the default) mints
    no claim for any call. A tuple whose length does not fit the pending
    calls is a caller mis-wire, refused loudly. A ``None`` entry mints no
    claim for that call — the emitted item omits the key rather than
    display a risk nothing declared. The display fields (label, summary)
    are bounded here, the ONE place any pause's items are built.
    """
    if risks is None:
        risks = (None,) * len(pending_calls)
    elif len(risks) != len(pending_calls):
        raise ValueError(
            f"risks has {len(risks)} entries for {len(pending_calls)} pending calls: "
            "the risk facts are parallel to the pending calls"
        )
    calls = tuple(
        PendingCall(
            tool=name,
            arguments=dict(arguments),
            kind=kind,
            label=label if label is not None else name,
            argument_summary=_bounded_summary(arguments),
            risk=risk,
            idempotency_key=derive_idempotency_key(
                user_id, question, name, arguments, nonce=nonce, turn_id=turn_id, call_index=index
            ),
            options=options,
            template_slot=template_slot,
        )
        for index, ((name, arguments), risk) in enumerate(zip(pending_calls, risks, strict=True))
    )
    return Continuation(
        version=1,
        pipeline=pipeline,
        step_index=step_index,
        pending_calls=calls,
        step_outputs=step_outputs,
        user_id=user_id,
        run_id=run_id,
        minted_at=time.time(),
        lifetime_s=lifetime_s,
    )


def emit_pause(
    emitter: EventEmitter,
    *,
    pause_id: str,
    kind: str,
    pending_calls: tuple[PendingCall, ...],
    minted_at: float,
    lifetime_s: int,
) -> None:
    """Emit the pause pair on the run's own emitter, in the pinned order:
    ``pause_requested`` (the pause for display: the bounded items and the
    declared options when there are any — ADR-017 D3: NO continuation
    rides the event; the store record keyed by the pause_id IS the
    payload) then ``run_paused`` — the terminal event of the paused
    segment, the same rank as ``run_finished``/``run_error``.

    ``minted_at``/``lifetime_s`` are the minted continuation's own fields,
    passed in by the caller (they are in scope at the mint site) and
    repeated TOP-LEVEL beside ``pause_id``/``kind`` as display-safe
    scalars: a consumer bounds the pause by them without holding the
    record, and the minted_at/lifetime_s mirror the store record's own
    numbers (minted from the same mint call, never re-derived).

    The options derive from what the pause HOLDS — the first pending
    call's declared set (options are a PER-PAUSE fact: every call of the
    pause carries the same tuple). The empty case is unreachable: every
    paused producer (the loop's approval interception, the declared
    pause step) records at least one call, so the pair always has one to
    read."""
    options = pending_calls[0].options
    items = []
    for call in pending_calls:
        item = {
            "tool": call.tool,
            "label": call.label,
            "argument_summary": call.argument_summary,
        }
        if call.risk is not None:
            # The risk key rides only when the tool DECLARES one: an
            # omitted key says "no declared risk", never a wrong claim.
            item["risk"] = call.risk
        items.append(item)
    requested: dict = {
        "pause_id": pause_id,
        "kind": kind,
        "minted_at": minted_at,
        "lifetime_s": lifetime_s,
        "items": items,
    }
    if options:
        requested["options"] = list(options)
    emitter.emit(EventKind.PAUSE_REQUESTED, requested)
    emitter.emit(EventKind.RUN_PAUSED, {"pause_id": pause_id, "kind": kind})


def new_pause_id() -> str:
    """A fresh pause id (uuid4 hex) — the display payload's identity and
    the BFF's handle on the pause it stores."""
    return uuid.uuid4().hex


__all__ = [
    "PAUSE_PIPELINE_SIMPLE",
    "emit_pause",
    "mint_continuation",
    "new_pause_id",
]
