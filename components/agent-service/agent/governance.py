# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The core's governed run — the one place a runtime is driven.

The port (:mod:`agent.runtime`) says what a runtime may do. This module is
what the core does with it: the handshake, the runtime call, the delivered
text, the verdict, the terminal — and the honest failures.

Every event of a governed run is emitted HERE or by the dispatcher. The
runtime emits none — the loop runtime, that is (the pipeline runner emits
the step pair per ADR agentic-006; both are the core's voice). That is the point of the seam: a second runtime plugs
onto the port and inherits the whole vocabulary, the whole verdict and the
whole failure policy, instead of re-implementing them.

The failures are the core's policy, and they are honest:

* the runtime's exceptions become the terminal event they deserve — the
  registry's refusal of an unregistered name is an ``error``, an exhausted
  budget is ``budget_exhausted``, and neither ever fabricates an answer;
* ``CancelledError`` propagates untouched. A cancelled run has no honest
  terminal state, so it gets no terminal event — and the caller (the
  orchestrator) records the partial counters.
"""

import asyncio
import logging
from dataclasses import replace

import tracing

from .budget import BudgetExhausted
from .events import MESSAGE_TRUNCATION, EventKind, run_started_payload
from .registry import UnregisteredToolError
from .runtime import (
    OUTCOME_ANSWERED,
    OUTCOME_BUDGET_EXHAUSTED,
    OUTCOME_CANCELLED,
    OUTCOME_ERROR,
    OUTCOME_PAUSED,
    RunInputs,
    RunResult,
    RuntimeDriver,
)
from .verification import INSUFFICIENCY_RESPONSE, VerificationPipeline

logger = logging.getLogger(__name__)

# The core's outcome vocabulary — the ONLY outcomes the seam's terminals
# carry (ADR-005: the vocabulary is closed and seam-owned). A runtime's own
# string never reaches the wire as a code.
_CORE_OUTCOMES = frozenset({OUTCOME_ERROR, OUTCOME_BUDGET_EXHAUSTED, OUTCOME_PAUSED})


async def governed_run(
    runtime: RuntimeDriver,
    inputs: RunInputs,
    *,
    verifier: VerificationPipeline | None = None,
    execution_versions: dict | None = None,
    stream_sink=None,
) -> RunResult:
    """Drive one runtime to its terminal, with the governance around it.

    ``verifier`` is the run's citation verification pipeline — ``None``
    keeps the probe-shaped run (the smoke harness measures the runtime, not
    the verdict). ``execution_versions`` is the record the handshake
    carries; ``None`` keeps the probe-shaped ``{"question"}`` payload.
    ``stream_sink`` is the run's :class:`agent.stream_sink.AnswerStreamSink`
    — ``None`` keeps the whole-text seam. When armed, the sink may have
    streamed text deltas to the client DURING the runtime call (started
    once, one content event per delta); the whole-text emission below then
    fires only when the delivered text differs from what the sink carried
    (a replaced draft after a streamed turn, say) — a second whole-text
    ``content`` of the SAME text would duplicate the answer on the wire. A
    run whose deltas the gate held delivered nothing streamed, and the
    whole-text trio below runs exactly as before.

    The order on the wire is pinned: ``run_started`` → the tool events →
    ``text_message_started``, the ``text_message_content`` events (whole
    text, or the streamed deltas), ``text_message_finished`` →
    ``verdict`` → ``run_finished``.

    EVERY path out of this function ends with a terminal event — the
    runtime's failure, the delivery's failure, the refusal, the exhausted
    budget: the core owns the terminal, so a runtime that breaks its side
    of the port still gets an honest ending (and the caller keeps its
    usage record). The one exception is the PAUSED outcome: the envelope
    emits nothing there — the orchestrator emits the pause pair the moment
    the result comes back.
    """

    # The run-path span uses the ACTIVATING helper deliberately: the
    # per-model-call and per-tool-call children the runtime opens (and the
    # verification/judge spans below) are opened with ``tracing.with_span``,
    # which parents them to the ACTIVE span — the activation is what makes
    # ``agent.run`` their parent, and what the outbound model / doc-repo
    # hops inherit for traceparent propagation. Attributes are counters/ids
    # only (the record and the events carry the facts).
    with tracing.background_span("agent.run"):
        try:
            # The handshake is INSIDE the try: a sink that refuses it must
            # not take the run's ending away from the caller — the failure
            # becomes the honest terminal (and the result still carries the
            # outcome).
            inputs.emitter.emit(EventKind.RUN_STARTED, run_started_payload(inputs.question, execution_versions))
            result = await runtime.run(inputs)

            if result.outcome == OUTCOME_CANCELLED:
                # A cancelled run has NO honest terminal state: the
                # cancellation propagates untouched (the wire contract — the
                # BFF's own teardown finalizes the turn). ``CancelledError``
                # is a BaseException, so it crosses the ``except Exception``
                # below untouched.
                raise asyncio.CancelledError()

            if result.outcome == OUTCOME_PAUSED:
                # The paused segment (ADR agentic-006 §3): the runtime
                # recorded the pending call and cancelled the token; the
                # failure terminal is NOT taken. The pause pair
                # (``pause_requested`` then ``run_paused``) is the
                # orchestrator's emission at this outcome (design §3.2: a
                # runtime never emits run_paused); the envelope returns the
                # result untouched.
                return result

            if result.outcome != OUTCOME_ANSWERED:
                # The runtime reported the failure itself (a protocol anomaly
                # it detected); the core owns the terminal — and the code it
                # writes is the CORE's outcome, never the runtime's string.
                message = result.error or "the run failed"
                if result.outcome not in _CORE_OUTCOMES:
                    # The outcome suffix is the ONLY record of the runtime's
                    # own axis (its string is never a wire code), so the
                    # error text yields to it: the note is reserved its
                    # room BEFORE the message cap cuts, and the terminal
                    # always ends with it.
                    note = f"; the runtime reported the outcome {result.outcome!r}"
                    message = f"{message[: MESSAGE_TRUNCATION - len(note)]}{note}"
                return _fail(inputs, result.outcome, message)

            text = result.final_text
            if not isinstance(text, str) or not text.strip():
                # An answered run with no text is a protocol anomaly: the
                # core does NOT emit a null chunk (no BFF consumer accepts
                # one) — the run ends with the honest terminal instead.
                return _fail(inputs, OUTCOME_ERROR, "the runtime delivered no answer text")

            # The CHEAP mechanical insufficiency decision (pure ledger reads, no
            # judge) — its verdict owns the delivered text, so when the ledger's
            # state requires the insufficiency response (no retrieval that grew
            # the citations, no settled fact served, or a degraded one), the
            # drafted text is discarded and the standard explicit message is
            # what streams. The gate is the SIMPLE run's rule: a runtime that
            # delivers its pipeline's declared output (the errand's confirm
            # verdict — a TOOL fact the steps produced, not a drafted RAG
            # answer) is skipped entirely by this flag. The resumed SIMPLE
            # segment stays gated here — its ledger's settled-fact discharge
            # (the ledger's own accounting) is what keeps the executed write
            # from triggering the replacement.
            # Time-to-first-chunk never absorbs the judge latency.
            if (
                verifier is not None
                and not runtime.delivers_declared_output
                and verifier.insufficiency_decision()["required"]
            ):
                text = INSUFFICIENCY_RESPONSE
            # The streamed run's suppression: when the sink ALREADY carried
            # exactly this text to the client DURING the runtime call
            # (started once, one content per delta), the whole-text content
            # would duplicate it. The comparison is PER TURN — the run's
            # delivered text is its last model call's text, and an earlier
            # turn may have streamed a preamble beside its tool calls, so
            # a run-lifetime join would re-emit the whole answer on top of
            # its own fragments. A mid-run gate flip stays honest: a run
            # that streamed a preamble and then had its draft replaced by
            # the insufficiency response still delivers the replacement
            # here (the client saw the preamble, and sees the standard
            # message after it; only a ``started`` event is withheld — it
            # already fired). A fully held run streams nothing, compares
            # unequal, and takes the whole-text trio unchanged.
            streamed_this_text = stream_sink is not None and stream_sink.turn_streamed == text
            if not streamed_this_text:
                if stream_sink is None or not stream_sink.started:
                    inputs.emitter.emit(EventKind.TEXT_MESSAGE_STARTED, {"role": "assistant"})
                inputs.emitter.emit(EventKind.TEXT_MESSAGE_CONTENT, {"text": text})
            inputs.emitter.emit(EventKind.TEXT_MESSAGE_FINISHED, {})
            if verifier is not None:
                # The validity check and the judged grounding over the EMITTED
                # text — the verdict event lands after the last text event and
                # before the terminal, exactly the pinned position. The
                # finalize is the pipeline's own budgeted scope: its failures
                # degrade to unverified inside it, never into the run's
                # terminal state.
                verdict = await verifier.finalize(text)
                inputs.emitter.emit(EventKind.VERDICT, verdict.payload())
            inputs.emitter.emit(EventKind.RUN_FINISHED, {"outcome": OUTCOME_ANSWERED})
            # The run's record carries the DELIVERED text — the runtime returned
            # its draft, and the delivery is the core's decision (the
            # insufficiency rule may replace it). A consumer that reads the
            # record must read what the user received.
            return replace(result, final_text=text)
        except UnregisteredToolError as refused:
            # The registry refused before any resolution; the run ends
            # honestly with the refusal — no tool result is invented.
            return _fail(inputs, OUTCOME_ERROR, str(refused))
        except BudgetExhausted as exhausted:
            return _fail(inputs, OUTCOME_BUDGET_EXHAUSTED, str(exhausted))
        except Exception as failed:  # noqa: BLE001 — a failed run still gets its terminal event
            logger.warning("agent run failed: %s: %s", type(failed).__name__, str(failed)[:MESSAGE_TRUNCATION])
            return _fail(inputs, OUTCOME_ERROR, f"{type(failed).__name__}: {str(failed)[:MESSAGE_TRUNCATION]}")


def _emit_terminal(inputs: RunInputs, kind: EventKind, payload: dict) -> None:
    """Emit the run's terminal event — and survive a sink that refuses it.

    The terminal is the run's last word. A sink that raises while it is
    written has nowhere left to deliver it to, but the RESULT must still
    come back: the caller (the probe, the orchestrator) records it, and the
    run must not die with a traceback that loses the evidence record. The
    refusal is logged; the outcome travels on the result.
    """

    try:
        inputs.emitter.emit(kind, payload)
    except Exception as broken:  # noqa: BLE001 — the sink is the failing part
        logger.warning(
            "the event sink refused the %s event: %s: %s",
            kind.value,
            type(broken).__name__,
            str(broken)[:MESSAGE_TRUNCATION],
        )


def _fail(inputs: RunInputs, outcome: str, message: str) -> RunResult:
    """End the run honestly: the terminal ``run_error``, no answer text.

    The code written on the wire is the CORE's outcome — a runtime's own
    outcome string is never a code (the vocabulary is closed and
    seam-owned), so an outcome the core does not accept degrades to
    ``error``.
    """

    code = outcome if outcome in _CORE_OUTCOMES else OUTCOME_ERROR
    truncated = message[:MESSAGE_TRUNCATION]
    _emit_terminal(inputs, EventKind.RUN_ERROR, {"code": code, "message": truncated})
    return RunResult.from_monitor(inputs.monitor, code, final_text=None, error=truncated)
