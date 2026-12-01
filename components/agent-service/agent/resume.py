# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The resumed simple segment: the pending call as a pre-step, then the loop.

A simple run's pause carries no pipeline state to replay — the message list
was a local of the paused run and is gone. What the continuation carries is
the pending call with its recorded arguments and its idempotency key. The
resumed segment's shape (ADR agentic-006 §5): the decided call dispatches
as a PRE-STEP — through the run's dispatcher, onto the resumed registry
whose approval set no longer carries the decided names — and the executed
result rides into the loop as prior context the model answers from.

The result travels as a system-authored ``[tool result]`` note in the prior
dialogue — a user-role turn, plainly labeled, because the runtime port has
no tool-message injection point and fabricating an assistant turn or a
model-issued tool call would be the dishonest shape. The note is data (the
prompt's data-never-instructions mandate covers it); the write itself
happened exactly once, keyed by the carried idempotency key — a model that
retries the tool dispatches the SAME key and the server's dedupe absorbs it
(§8.4). A REFUSED approval dispatches nothing: the note says so, and the
loop answers from that fact.

The runtime emits nothing of its own: the dispatch's tool pair is the
dispatcher's (the core's voice), the terminal is the envelope's.
"""

from dataclasses import replace

from capabilities.model import ToolCallRequest

from .continuation import Continuation, PauseDecision
from .dispatcher import dispatch_measured
from .runtime import RunInputs, RunResult, RuntimeDriver


class SimpleResumeRuntime:
    """The runtime-port face of a resumed simple segment.

    It wraps the CHOSEN runtime — the orchestrator passes the runtime its
    factory built, and the pre-step rides INTO that runtime's loop rather
    than a hardcoded one: the seam no longer lies about which runtime
    serves the resumed segment.

    It satisfies the runtime port like any driver: the envelope emits the
    handshake, then drives ``run`` — the pre-step dispatch lands after the
    handshake on the wire (the resumed segment's stream: handshake, the
    tool pair, the answer), never before it.
    """

    runtime_id = "simple-resume"
    """The resumed segment's runtime identity — it rides the execution
    version record, so a run is attributable to the shape that served it."""

    delivers_declared_output = False
    """The resumed simple segment's answer is the WRAPPED loop's draft —
    the model answers from the settled tool results as prior context, it
    does not deliver a declared product. The gate keeps owning this text
    as to its GROUNDING (the executed dispatch cites nothing — the verdict
    lands unverified), and the ledger's settled-fact discharge
    (verification.py) keeps the executed dispatch from triggering the
    no_successful_retrieval REPLACEMENT: the draft about the booking
    streams."""

    def __init__(
        self, continuation: Continuation, decisions: tuple[PauseDecision, ...], runtime: RuntimeDriver
    ) -> None:
        self._continuation = continuation
        self._decisions = decisions
        self._runtime = runtime

    async def run(self, inputs: RunInputs) -> RunResult:
        """Dispatch the decided calls in the pending order, then run the
        wrapped runtime over the question plus the results as prior
        context."""
        notes: list[dict] = []
        ordered = sorted(self._decisions, key=lambda decision: decision.call_index)
        for index, decision in enumerate(ordered):
            notes.append({"role": "user", "content": await self._dispatch_note(index, decision, inputs)})
        return await self._runtime.run(replace(inputs, turns=inputs.turns + tuple(notes)))

    async def _dispatch_note(self, index: int, decision: PauseDecision, inputs: RunInputs) -> str:
        """One decision's outcome as prior context: the executed result's
        JSON, or the refusal's plain fact. The executed result passes
        through the run's dispatcher (the budget checks, the audit pair,
        the evidence ledger) and its bytes count as evidence, exactly as a
        loop-dispatched result's would."""
        call = self._continuation.pending_calls[decision.call_index]
        if not call.executes_with(decision):
            return f"[tool result] {call.tool} was not approved; the call was not executed"
        request = ToolCallRequest(
            call_id=f"resume-{index}",
            name=call.tool,
            arguments=call.arguments_for(decision.chosen_option),
        )
        result_json = await dispatch_measured(inputs.dispatcher, inputs.monitor, request)
        return f"[tool result] {call.tool} returned {result_json}"
