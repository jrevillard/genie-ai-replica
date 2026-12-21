# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The seam's event envelope and vocabulary — owned by ``agent/``.

The internal envelope is ``{run_id, call_id, seq, kind, payload}`` and the
kind vocabulary is AG-UI-SHAPED — run lifecycle, text-message lifecycle,
tool-call lifecycle — as a *pattern*: no AG-UI dependency, no protocol
import. Both are owned by this module, which is what makes a runtime swap
cheap: a runtime adapts its native events TO this vocabulary; it never
renames it (a renamed vocabulary would couple every downstream consumer to
the runtime that happened to run first).

The vocabulary deliberately carries no BFF frame name. The BFF
parses this seam stream and writes every client frame,
so the client SSE dialect named by ``BFF_FRAME_NAMES`` below must not leak
into the seam — a name shared between the two vocabularies would blur who
owns the stream. A module-level guard fails the import the day a kind value
collides, and the events suite pins the guard independently, so the
collision fails in the suite and at import instead of in the client stream.

The emitter assigns the monotonic ``seq``. Nothing downstream may derive
ordering from arrival order: the emitter stamps it, and the envelope
carries it, so a consumer that replays or reorders events can still
reconstruct the run's order.
"""

import logging
from enum import StrEnum
from typing import Protocol

from pydantic import BaseModel, ConfigDict

logger = logging.getLogger(__name__)

# The client-SSE frame names the BFF writes today (the five preserved event
# types plus the additive ones) — a snapshot, hand-maintained: the guard
# below cannot see a frame the BFF adds later, and the closed EventKind
# vocabulary plus the frozen envelope are what structurally keep the seam
# from speaking the client dialect. The vocabulary is checked against this
# set at import.
BFF_FRAME_NAMES = frozenset({"chunk", "done", "error", "metadata", "translation", "agent_activity", "agent_verdict"})

MESSAGE_TRUNCATION = 200
"""The cap on a message the seam carries — a truncated failure text, never a
whole traceback. The envelope's home: every message that rides an event
passes through this cap."""


class EventKind(StrEnum):
    """The seam's event kinds — AG-UI-shaped, seam-owned, closed.

    Run lifecycle: ``run_started``; ``run_finished``, ``run_error`` or
    ``run_paused`` terminal (``terminal_kinds()`` is the one home of that
    set; a cancelled run emits NEITHER — a cancellation has no honest
    terminal state to fabricate). Text-message lifecycle:
    ``text_message_started``, ``text_message_content``,
    ``text_message_finished``. Tool-call lifecycle: ``tool_call_started``,
    ``tool_call_finished`` (the arguments ride the started payload, the
    result the finished one — dispatch is server-side, so unlike the AG-UI
    wire shape there is no separate args-delta event to model). The
    citation verdict: ``verdict`` — the verification pipeline's tri-state
    projection, emitted on the answered path after
    ``text_message_finished`` and before ``run_finished``; the BFF projects
    it onto the client ``agent_verdict`` frame (which is why the kind
    itself must not carry that name).
    """

    RUN_STARTED = "run_started"
    RUN_FINISHED = "run_finished"
    RUN_ERROR = "run_error"
    # (ADR agentic-006 §3): the pause pair — a run awaiting approval ends
    # its segment: ``pause_requested`` carries the pause for display;
    # ``run_paused`` is the terminal event of the paused segment, the same
    # rank as ``run_finished``/``run_error``. Neither name is a BFF frame —
    # the guard below enforces that mechanically.
    PAUSE_REQUESTED = "pause_requested"
    RUN_PAUSED = "run_paused"
    TEXT_MESSAGE_STARTED = "text_message_started"
    TEXT_MESSAGE_CONTENT = "text_message_content"
    TEXT_MESSAGE_FINISHED = "text_message_finished"
    TOOL_CALL_STARTED = "tool_call_started"
    TOOL_CALL_FINISHED = "tool_call_finished"
    VERDICT = "verdict"
    # (ADR agentic-006): pipeline progress, emitted by the pipeline
    # runner (core code). Not a BFF frame name — the BFF projects both
    # onto agent_activity's optional `step` field (agent-frame-writer.js).
    # A RUNTIME'S INTERNAL MACHINERY (its sub-agents, its summarization
    # legs) reports through these SAME kinds — the payload then carries
    # the attribution (`owner`, `depth`; the builders are this module's
    # ``step_started_payload``/``step_finished_payload``), and the BFF
    # frame copies it beside step/plan. A payload without the attribution
    # is a TOP-LEVEL step and projects exactly as it always has: the
    # runner's own payloads stay without it, frozen.
    STEP_STARTED = "step_started"
    STEP_FINISHED = "step_finished"


def _vocabulary_never_carries_a_bff_frame_name() -> None:
    """The seam/BFF boundary guard: no kind value may be a BFF frame name.

    Raises at import (and is pinned by the events suite, which calls it
    directly): a collision means the seam started speaking the client
    dialect, which is the leak the seam boundary exists to prevent.
    """
    collisions = sorted(kind.value for kind in EventKind if kind.value in BFF_FRAME_NAMES)
    if collisions:
        raise ValueError(f"the seam event vocabulary may not carry a BFF frame name: {collisions}")


_vocabulary_never_carries_a_bff_frame_name()


def terminal_kinds() -> frozenset[EventKind]:
    """The kinds that end a run's stream (ADR agentic-006 §3):
    ``run_finished`` (an answer was delivered), ``run_error`` (the run
    failed) and ``run_paused`` (the run paused awaiting an approval — the
    same terminal rank). The ONE home of the terminal EVENT-kind set, and
    the app's terminal gate is its consumer: governance classifies
    OUTCOMES through its own ``_CORE_OUTCOMES`` vocabulary and the driver
    returns results — neither reads this helper."""
    return frozenset({EventKind.RUN_FINISHED, EventKind.RUN_ERROR, EventKind.RUN_PAUSED})


def substep_owner(owner: str, depth: int) -> dict:
    """The attribution half of a SUBSTEP payload — WHO ran it and HOW
    DEEP. One shape: a runtime's internal machinery (its sub-agents, its
    summarization legs) reports through the SAME step kinds the pipeline
    runner uses, with these two fields added; the BFF projects them onto
    the agent_activity frame beside `step`/`plan`, and a payload without
    them projects exactly as it always has (the frozen surface). The
    builders below refuse a substep without attribution — a misreported
    top-level step is a contract break, not a convenience."""
    if not isinstance(owner, str) or not owner:
        raise ValueError("a substep names its owner — a non-empty string (the sub-graph that ran it)")
    if isinstance(depth, bool) or not isinstance(depth, int) or depth < 1:
        # bool is an int's subclass: True is not a depth — the canonical
        # type is a plain positive int.
        raise ValueError(f"a substep's depth counts nesting from 1 as a plain int (got {depth!r})")
    return {"owner": owner, "depth": depth}


def step_started_payload(step: str, plan: str, *, owner: str, depth: int) -> dict:
    """A substep's ``step_started`` payload — the runner's shape
    (``{step, plan}``) plus the attribution."""
    payload: dict = {"step": step, "plan": plan}
    payload.update(substep_owner(owner, depth))
    return payload


def step_finished_payload(
    step: str, status: str, plan: str, *, owner: str, depth: int, reason: str | None = None
) -> dict:
    """A substep's ``step_finished`` payload — the runner's shape
    (``{step, status, plan}`` plus the optional ``reason``) plus the
    attribution."""
    payload: dict = {"step": step, "status": status, "plan": plan}
    if reason is not None:
        payload["reason"] = reason
    payload.update(substep_owner(owner, depth))
    return payload


def run_started_payload(question: str, execution_versions: dict | None) -> dict:
    """The ``run_started`` payload — ONE home for the handshake shape:
    the question plus the execution-version record
    when one was built. A ``None`` record keeps the probe-shaped
    ``{"question"}`` payload (the record key is additive)."""
    payload: dict = {"question": question}
    if execution_versions is not None:
        payload["execution_versions"] = execution_versions
    return payload


class AgentEvent(BaseModel):
    """The internal envelope of every seam event.

    ``call_id`` is the id of the tool call whose effect the event reports;
    run-level and text-message events carry ``None`` (they belong to the
    run, not to one call). ``seq`` is the emitter's monotonic per-run
    counter — the ordering contract of the stream.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    run_id: str
    call_id: str | None
    seq: int
    kind: EventKind
    payload: dict


class EventSink(Protocol):
    """Where a run's events go (a collector in tests, a stream later)."""

    def __call__(self, event: AgentEvent) -> None: ...


def tee_sinks(*sinks: EventSink | None) -> EventSink:
    """One event, several sinks, in argument order — the run-event trace
    rides BESIDE the stream sink (ADR-018 R2), and a ``None`` side drops
    out (a run surface without a stream still traces; a probe without a
    trace still streams)."""
    live = [sink for sink in sinks if sink is not None]

    def emit_to_all(event: AgentEvent) -> None:
        for sink in live:
            sink(event)

    return emit_to_all


class EventEmitter:
    """Stamps the envelope and assigns the monotonic ``seq``.

    One emitter per run — the ``run_id`` is fixed at construction, ``seq``
    counts from 0 and advances by one per event. The sink (when given)
    receives every event as it is emitted; the event is also returned, so a
    caller that needs the last event does not have to reach into the sink.
    """

    def __init__(self, run_id: str, sink: EventSink | None = None) -> None:
        self._run_id = run_id
        self._sink = sink
        self._seq = 0
        self._started_event: AgentEvent | None = None

    @property
    def last_seq(self) -> int | None:
        """The seq of the LAST event this emitter stamped (``None`` when no
        event was emitted) — the run record keeps it, so a lost trace does
        not read as an empty one (ADR-018 R2)."""
        return self._seq - 1 if self._seq > 0 else None

    def emit(self, kind: EventKind, payload: dict | None = None, *, call_id: str | None = None) -> AgentEvent:
        """Stamp one event and hand it to the sink.

        RUN_STARTED is a once-per-run handshake: the CORE announces it when
        it drives the runtime, and the orchestrator's build-failure path
        announces it too, so a plumbing raise that escapes the core's own
        handler would make the orchestrator re-announce — and the BFF's
        captureRunStart would overwrite the real started_at with the
        duplicate's fresh one. The
        second announcement is dropped; the first is what the sink carries
        (and what this method returns).
        """
        if kind is EventKind.RUN_STARTED and self._started_event is not None:
            logger.warning(
                "duplicate run_started dropped on run %s (the handshake was already announced)",
                self._run_id,
            )
            return self._started_event
        event = AgentEvent(run_id=self._run_id, call_id=call_id, seq=self._seq, kind=kind, payload=payload or {})
        self._seq += 1
        if kind is EventKind.RUN_STARTED:
            self._started_event = event
        if self._sink is not None:
            self._sink(event)
        return event
