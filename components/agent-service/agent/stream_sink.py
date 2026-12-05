# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The answer stream sink — the delta side-channel's delivery policy.

The vLLM adapter streams a completion's text deltas through ``on_delta``
while the run's loop executes; this module is where those deltas become
wire events, and where the insufficiency gate's reach is decided. The
contract:

* an UNGATED sink streams every delta live — ``text_message_started``
  once, then one ``text_message_content`` per delta. The BFF frame
  writer is already delta-shaped (each content event maps to a ``chunk``
  frame the client accumulates), so the client sees the answer
  token-by-token like the legacy ChatQNA relay.
* a GATED sink re-reads the gate on EVERY delta and HOLDS the deltas of
  a run whose ledger state requires the insufficiency response: no event
  fires, the model call completes normally (no abort — the budget, the
  tool flow and the run's shape stay exactly today's), and governance
  delivers the standard message on its own whole-text path. Zero
  characters of the replaced draft ever reach the client.

The re-read is per delta on purpose. The ledger is frozen across a text
turn — no tool runs inside one — so within a turn the decision cannot
flip; across turns it can (a retrieval lands, or a degradation fires),
and the fresh read is what keeps a hold from outliving the evidence it
was based on. The reads are pure counter checks — the per-delta cost is
a dict lookup.

The sink is a DELIVERY filter, not a turn tracker: it carries no
per-turn state. ``started`` and ``delivered`` are the only lifecycle it
owns — governance reads ``delivered`` after the run to suppress its own
whole-text emission.
"""

from collections.abc import Callable

from .events import EventEmitter, EventKind


class AnswerStreamSink:
    """The run's delta sink: stream what may be shown, hold what may not.

    ``gate`` is the insufficiency decision callable (the verifier's
    ``insufficiency_decision``) — ``None`` arms the ungated shape (a
    probe-shaped run with no pipeline streams everything).

    The lifecycle governance reads: ``started`` (the wire's
    ``text_message_started`` already fired — a second one would duplicate
    it) and ``turn_streamed`` (the EXACT text of the CURRENT model call
    that the client received, joined). Suppression is a comparison
    against ``turn_streamed``, never a run-lifetime flag and never a
    run-lifetime join: the run's delivered text is its LAST model call's
    text, and an earlier turn may have streamed a preamble beside its
    tool calls — comparing a run-wide join would re-emit the whole final
    answer on top of its own fragments. The bounded client calls
    ``begin_turn`` before every model call; what the client saw of the
    run stays available as ``streamed`` for the record.
    """

    def __init__(self, emitter: EventEmitter, gate: Callable[[], dict] | None = None):
        self._emitter = emitter
        self._gate = gate
        self.started = False
        self._parts: list[str] = []
        self._turn_parts: list[str] = []

    def begin_turn(self) -> None:
        """The per-turn boundary the bounded client signals: the deltas
        after this call belong to a NEW model call, so ``turn_streamed``
        starts empty. (A turn that streams nothing leaves it empty —
        a held turn compares unequal, exactly as intended.)"""
        self._turn_parts = []

    @property
    def streamed(self) -> str:
        """The text the client received on this sink, joined."""
        return "".join(self._parts)

    @property
    def turn_streamed(self) -> str:
        """The text the client received from the CURRENT model call."""
        return "".join(self._turn_parts)

    def on_delta(self, text: str) -> None:
        """One text delta from the model call's side-channel.

        Synchronous by contract (the adapter fires it inline in its
        stream loop). A held delta returns silently — the caller's loop
        continues, the call completes, the run stays today-shaped.
        """
        if self._gate is not None and self._gate().get("required"):
            return
        if not self.started:
            self._emitter.emit(EventKind.TEXT_MESSAGE_STARTED, {"role": "assistant"})
            self.started = True
        self._parts.append(text)
        self._turn_parts.append(text)
        self._emitter.emit(EventKind.TEXT_MESSAGE_CONTENT, {"text": text})


def answer_stream_sink(emitter: EventEmitter, verifier) -> AnswerStreamSink:
    """The run's sink, gated by the verifier's own insufficiency decision.

    ONE home for the assembly rule the orchestrator and the test harness
    both follow: the gate is the verifier's ``insufficiency_decision``
    when a pipeline is wired, ungated when none is (the probe-shaped
    run). A second copy of that conditional is a second place for the
    two to drift.
    """
    gate = verifier.insufficiency_decision if verifier is not None else None
    return AnswerStreamSink(emitter, gate=gate)
