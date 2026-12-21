# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pipeline runner: ordered steps, one event pair each, the failure
contract of ADR agentic-006 §1.

The runner is core code and the ONLY emitter of the step events; the
executors it calls (one per step kind) never emit them. The runner never
knows HOW a kind runs — the executor map is the pipeline's wiring — and
never touches the model, the dispatcher or the registry: a step's run ON
the runtime port is its executor's business (``pipelines.steps``).
"""

import time
from collections.abc import Callable

import tracing
from agent.events import MESSAGE_TRUNCATION, EventKind
from agent.registry import ApprovalRequired
from agent.runtime import PauseTrigger

from .base import PipelinePaused, PipelineSpec, PipelineStepError, StepRecord, StepSpec

# The step failure's reason rides the record and the events — never raw
# tool or model text. The seam's own truncation bound is the ONE clamp
# (agent.events.MESSAGE_TRUNCATION); no private copy here.


class PipelineRunner:
    """Executes a :class:`PipelineSpec` step by step under the segment's
    ONE monitor (AD-6: everything counts once — the runner forks no
    counters). The caps are checked BETWEEN phases: a step's model-call
    delta over its declared cap is that step's failure (the required/
    optional contract applies); the wall-clock share is checked the same
    way, and the monitor's own ``check_wall_clock`` still governs every
    dispatch inside a step."""

    def __init__(self, spec: PipelineSpec, executors: dict[str, Callable], monitor, emitter) -> None:
        self._spec = spec
        self._executors = executors
        self._monitor = monitor
        self._emitter = emitter

    async def run(
        self,
        step_input: dict,
        *,
        start_index: int = 0,
        initial_state: dict | None = None,
    ) -> tuple[list[StepRecord], dict]:
        """The whole pipeline to its records and its state (step name →
        output). A required failure raises :class:`PipelineStepError`; an
        approved-write interception raises :class:`PipelinePaused` (the
        segment ends paused, never failed).

        ``start_index`` is the resume position (ADR agentic-006 §5): the
        steps before it do not re-run — their outputs arrive as
        ``initial_state``, the state the paused segment carried — and the
        resumed records start at the resumed step."""
        state: dict = dict(initial_state) if initial_state else {}
        records: list[StepRecord] = []
        for index, spec in enumerate(self._spec.steps):
            if index < start_index:
                continue
            try:
                records.append(await self._run_one(spec, step_input, state))
            except ApprovalRequired as paused:
                # The dispatcher intercepted an approved write inside this
                # step — or the step is a declared input pause that raised
                # the same trigger: the pipeline stops here — the typed
                # raise carries the pending call, THIS step's index (the
                # resume position), the trigger's metadata (an input
                # pause's kind/options/slot/label) and the finished steps'
                # outputs (the mint channel) to the driver. The outputs
                # are POSITIONAL over the steps before the pause: the
                # carried state (a resumed segment's initial state) seeds
                # the positions AHEAD of this segment's own records, so a
                # second pause mints a continuation whose outputs still
                # align with the pipeline's steps — this segment's records
                # alone would drop every output the paused segment
                # carried.
                raise PipelinePaused(
                    PauseTrigger(
                        name=paused.name,
                        arguments=dict(paused.arguments),
                        kind=paused.kind,
                        options=paused.options,
                        template_slot=paused.template_slot,
                        label=paused.label,
                        step_index=index,
                        step_outputs=tuple(state.get(step.name) for step in self._spec.steps[:index]),
                    )
                ) from paused
        return records, state

    async def _run_one(self, spec: StepSpec, step_input: dict, state: dict) -> StepRecord:
        executor = self._executors.get(spec.kind)
        if executor is None:
            raise PipelineStepError(
                f"pipeline {self._spec.name!r} step {spec.name!r} declares kind {spec.kind!r} with no executor wired"
            )
        self._emitter.emit(EventKind.STEP_STARTED, {"step": spec.name, "plan": self._spec.name})
        calls_before = self._monitor.model_calls
        step_started = time.monotonic()
        # The span covers the step's WHOLE bookkeeping (execution, cap
        # check, terminal emission) — attributes are set on a LIVE span.
        with tracing.with_span(
            "agent.pipeline_step", attributes={"step": spec.name, "plan": self._spec.name}
        ) as step_span:
            try:
                output = await executor(spec, dict(step_input, prior_state=dict(state)))
            except ApprovalRequired:
                # The approved write never ran: the step's own pair still
                # lands (no started without a finished — the additive
                # ``paused`` status), then the trigger continues to the
                # driver. ``ApprovalRequired`` is a BaseException, so the
                # ``except Exception`` below never swallows it.
                self._emitter.emit(
                    EventKind.STEP_FINISHED, {"step": spec.name, "status": "paused", "plan": self._spec.name}
                )
                raise
            except Exception as failed:  # noqa: BLE001 — the failure IS the recorded outcome
                reason = f"{type(failed).__name__}: {str(failed)[:MESSAGE_TRUNCATION]}"
                return self._finish(step_span, spec, failed=True, reason=reason, output=None, error=failed)
            spent = self._monitor.model_calls - calls_before
            if spent > spec.budget.max_model_calls:
                reason = f"step {spec.name!r} breached its model-call cap ({spent} > {spec.budget.max_model_calls})"
                return self._finish(step_span, spec, failed=True, reason=reason, output=None)
            step_elapsed = time.monotonic() - step_started
            allowed = spec.budget.wall_clock_share * self._monitor.clock_seconds
            if step_elapsed > allowed:
                reason = f"step {spec.name!r} breached its wall-clock share ({step_elapsed:.1f}s > {allowed:.1f}s)"
                return self._finish(step_span, spec, failed=True, reason=reason, output=None)
            state[spec.name] = output
            return self._finish(step_span, spec, failed=False, reason=None, output=output)

    def _finish(
        self,
        step_span,
        spec: StepSpec,
        *,
        failed: bool,
        reason: str | None,
        output,
        error: Exception | None = None,
    ) -> StepRecord:
        """One terminal path: the span's attribute, the step_finished
        event, the record — and for a REQUIRED failure the raise, before
        any record is built (a required failure's record is the terminal
        event, not a returned value)."""
        status = "finished" if not failed else ("failed" if spec.required else "skipped")
        step_span.set_attribute("errored", "true" if failed else "false")
        payload: dict = {"step": spec.name, "status": status, "plan": self._spec.name}
        if reason is not None:
            payload["reason"] = reason
        self._emitter.emit(EventKind.STEP_FINISHED, payload)
        if status == "failed":
            raise PipelineStepError(
                f"pipeline {self._spec.name!r} required step {spec.name!r} failed: {reason}"
            ) from error
        return StepRecord(name=spec.name, status=status, output=output, reason=reason)
