# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The tool dispatcher — the core's, not the runtime's.

The dispatcher is the one path from a model's tool call to the corpus: the
budget and token checks, the ``tool_call_started`` event, the execution
through the registry, the declared errors mapped to data, the
evidence-ledger feed, the injection scan and the ``tool_call_finished``
event.

It belongs to the core because the rules it enforces belong to the core: a
runtime that dispatched tools itself would have to re-implement the budget
check, the evidence feed and the injection scan — and a runtime that
forgot one of them would be a hole, not a runtime.

**The dispatcher never steers a run by raising.** A tool's declared error
(an authorization refusal, a transient failure) and a model-argument
validation error are DATA for the model, not run failures: they flow back
as the structured tool result, and the model reacts to them. Two refusals
to dispatch at all are the exceptions, and both fire BEFORE the
``tool_call_started`` event: the registry's refusal of an unregistered
name (it ends the run — the orchestrator's honest terminal — and no
``tool_call_finished`` reports it, because no tool ran), and the approval
interception of a registered tool whose registration carries the approval
fact (it pauses the run, ``ApprovalRequired`` — the call is recorded as
pending, never half-announced). Neither is a message the model may talk
its way past.
"""

import json
import logging
import time

from pydantic import ValidationError

import tracing
from capabilities.contract import CapabilityError
from capabilities.model import ToolCallRequest

from .budget import RunBudgetMonitor
from .cancellation import CancellationToken, run_cancellable
from .events import MESSAGE_TRUNCATION, EventEmitter, EventKind
from .registry import ApprovalRequired, ToolRegistry, UnregisteredToolError
from .run_store import RunAudit
from .taint import scan_tool_result
from .verification import VerificationPipeline

logger = logging.getLogger(__name__)


class ToolDispatcher:
    """One run's tool dispatch — the authorization surface's execution path.

    The registry is the authorization surface (it refuses an unregistered
    name before any resolution); the monitor and the token are the run's
    bounds; the emitter is the seam's voice; the verifier is the evidence
    ledger the results feed. The dispatcher holds the run's machinery
    together so a runtime only has to say WHICH tool to call.
    """

    def __init__(
        self,
        registry: ToolRegistry,
        monitor: RunBudgetMonitor,
        token: CancellationToken,
        emitter: EventEmitter,
        verifier: VerificationPipeline | None = None,
        audit: "RunAudit | None" = None,
    ) -> None:
        self._registry = registry
        self._monitor = monitor
        self._token = token
        self._emitter = emitter
        self._verifier = verifier
        # The audit collaborator (ADR-017 D4): the per-run writer of one
        # row per dispatched call. ``None`` keeps the audit dark (the
        # tests, the probe); the governed surface always wires one, and a
        # write refusal propagates fail-closed (the row IS the
        # exactly-once evidence — a dispatched call without its row is the
        # integrity gate's red).
        self.audit = audit

    def approval_required(self, name: str) -> bool:
        """The registry's static approval fact for one tool — the question
        a driver that lets the HARNESS execute tools must ask before
        declaring the harness's own pause surface (deep-agents'
        ``interrupt_on`` stops the graph BEFORE the tool runs, so the
        driver must know in advance which tools the dispatcher would
        pause)."""
        return self._registry.approval_required(name)

    async def dispatch(self, request: ToolCallRequest) -> dict:
        """One tool call: budget and token checks, lifecycle events, registry dispatch.

        The checks precede the ``tool_call_started`` event, so a refused
        dispatch (budget spent, run cancelled) never announces a tool call
        that will not run. TWO pre-emission exceptions propagate out of
        this method, never as tool data: the registry's refusal of an
        unregistered name (it ends the run, and the run's terminal is
        the error event — an unregistered name is NOT answered with a
        ``tool_call_finished``, because no tool ran), and the approval
        interception (a registered tool whose registration carries the
        approval fact raises :class:`ApprovalRequired` — the pending call
        pauses the run, and no ``tool_call_started`` is emitted for it).
        A port error or an invalid argument flows back to the model as
        the structured tool result, and THAT path emits the
        ``tool_call_finished`` event that reports what actually happened.
        """
        self._monitor.check_wall_clock()
        self._token.raise_if_cancelled()
        self._monitor.check_evidence_volume()
        if self._registry.approval_required(request.name):
            # The interception: an approved tool never announces itself.
            # The arguments are the model's, copied — the pending call the
            # pause records is exactly the call as written. The claim on
            # the tool-call budget rides BELOW this raise (#2289): an
            # intercepted call is an interception, not a call — counting
            # it inflated the paused run's usage record and the
            # counter-metrics' spend with a call that never dispatched.
            # The pause surface itself still says the call was
            # intercepted (the pending call the continuation carries).
            # The precedence is deliberate: the interception OUTRANKS the
            # tool-call budget refusal (the pause is the run's outcome),
            # so a run at max_tool_calls asking an approval-gated tool
            # PAUSES — and the resumed segment's own budget enforces the
            # executed call. The other gates (wall clock, cancellation,
            # evidence) stay ahead of the raise: a run the deployment is
            # ending never stops to ask.
            raise ApprovalRequired(name=request.name, arguments=dict(request.arguments))
        if not self._registry.carries(request.name):
            # The registry's refusal of an unregistered name, surfaced at
            # its documented place: BEFORE the budget claim and the started
            # event ("both fire BEFORE the ``tool_call_started`` event").
            # The registry.dispatch raise would strand a started frame the
            # consumer pairs with a finished one, and count a tool call
            # that never ran — the interception's rule: a call that never
            # dispatches is not a call.
            raise UnregisteredToolError(request.name)
        self._monitor.take_tool_call()
        self._emitter.emit(
            EventKind.TOOL_CALL_STARTED,
            {"name": request.name, "arguments": request.arguments},
            call_id=request.call_id,
        )
        with tracing.with_span(
            "agent.tool_call", attributes={"call_id": request.call_id, "tool": request.name}
        ) as tool_span:
            result_payload = await self._execute(request)
            # The declared-error surface flows back as data (see _execute):
            # the span records THAT fact, never the payload text.
            tool_span.set_attribute("errored", "error" in result_payload)
        # The taint scan: retrieved content is data, never instructions. An
        # instruction pattern in a retrieved text is a recorded finding — the
        # ledger, the verdict payload and the usage record — and the content
        # STILL passes as data: the same payload feeds the model's role-tool
        # message either way, no behavior change from content.
        #
        # The scan reads the tool's DECLARED text fields (the registry's
        # declaration: the definition's, or the catalog entry's for a
        # discovered tool) — the same surface the ledger's citation
        # candidates read, so the two cannot drift.
        #
        # The scan does NOT wait for a ledger: a safety scan that only runs
        # when something is there to record its findings is a scan that
        # silently does not run.
        findings = scan_tool_result(request.name, result_payload, self._registry.text_fields_of(request.name))
        if findings:
            self._monitor.record_injection_findings(len(findings))
        if self._verifier is not None:
            # Every dispatched result reaches the verification ledger —
            # success shapes contribute their citations, error envelopes
            # record the attempt (the ledger classifies both itself).
            self._verifier.record_tool_result(request.name, result_payload)
            for finding in findings:
                self._verifier.record_finding(finding)
        self._emitter.emit(EventKind.TOOL_CALL_FINISHED, result_payload, call_id=request.call_id)
        return result_payload

    async def _execute(self, request: ToolCallRequest) -> dict:
        """Run the executor through the registry; map the declared error surface to data."""
        try:
            result = await run_cancellable(self._token, self._registry.dispatch(request.name, request.arguments))
        except (CapabilityError, ValidationError) as failed:
            # The contract's declared errors (and the argument validation a
            # model can violate) are data for the model, not run failures:
            # the dispatcher never fabricates a successful result for them,
            # and never converts one into an instruction.
            if isinstance(failed, CapabilityError):
                code, operation = failed.code.value, failed.operation.value if failed.operation else None
            else:
                code, operation = "invalid_arguments", None
            detail = {"code": code, "operation": operation, "message": str(failed)[:MESSAGE_TRUNCATION]}
            logger.info(
                "tool %s reported %s: %s",
                request.name,
                detail["code"],
                detail["message"],
            )
            return {"error": detail}
        return {"result": result}


async def dispatch_measured(dispatcher: ToolDispatcher, monitor: RunBudgetMonitor, request: ToolCallRequest) -> str:
    """One dispatch, measured: the tool runs through the dispatcher (the
    budget checks, the audit pair, the evidence ledger), then the result is
    serialized ONCE and its byte size recorded as evidence. ONE
    serialization home: the evidence size and the tool message report the
    same bytes — the loop's invariant, generalized to every dispatching
    site (the resumed segment's pre-step, the pipeline executors) so none
    of them can measure one serialization and report another. Returns the
    serialized JSON the caller reports onward; an ``ApprovalRequired``
    interception propagates before any measurement (nothing ran — and no
    audit row is written: the pending call the pause carries is the record
    of it, its row is the RESUMED dispatch's, with the approval facts).

    The audit row (ADR-017 D4) rides the same measurement: tool, outcome,
    duration and the ONE serialization's bytes. A store refusal on the row
    propagates — fail-closed: the model never reads a result whose
    evidence did not land."""
    # The carried key resolves BEFORE the dispatch: the executor consumes
    # the carry's head on success (#2307), so a post-dispatch resolution
    # would name the NEXT sibling's key on a multi-sibling identity — the
    # row must record the key the dispatch actually rode. NAMED CORNER
    # (accepted, sequential dispatch is the contract): two CONCURRENT
    # identical dispatches could both resolve the head here — the
    # executor's per-identity lock (#2310) serializes the CONSUMPTION,
    # not this read — so the second row could name a key its wire call
    # did not ride. No in-tree runtime dispatches identical calls
    # concurrently (the resume paths are sequential by #2307/#2310); a
    # runtime that does must move this resolution INSIDE the executor's
    # locked section, where the consumed head is the dispatched key.
    resolved_key = (
        dispatcher.audit.resolve_idempotency_key(request.name, request.arguments)
        if dispatcher.audit is not None
        else None
    )
    started = time.perf_counter()
    result = await dispatcher.dispatch(request)
    duration_ms = (time.perf_counter() - started) * 1000
    result_json = json.dumps(result)
    result_bytes = len(result_json.encode("utf-8"))
    monitor.record_evidence(result_bytes)
    if dispatcher.audit is not None:
        await dispatcher.audit.record_call(
            request, result, duration_ms=duration_ms, bytes=result_bytes, idempotency_key=resolved_key
        )
    return result_json
