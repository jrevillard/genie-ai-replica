# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pipeline driver: a pipeline that satisfies the runtime port.

The core's envelope (``governed_run``) drives EXACTLY ONE runtime per
run. A pipeline is that runtime: the driver implements the port (a
``runtime_id`` and ``run(inputs)``), runs the steps through the runner,
and returns the FINAL step's output as the draft — the delivery, the
verification and the terminal stay the envelope's, unchanged, which is
what makes pipelines runtime-agnostic by construction (ADR agentic-006).
"""

from agent.runtime import OUTCOME_ANSWERED, OUTCOME_ERROR, RunResult

from .base import PipelineSpec, PipelineStepError
from .runner import PipelineRunner
from .steps import run_agent_step, run_fanout_step


class UnknownPlanError(ValueError):
    """The request named a plan no pipeline module declares."""


def resolve_pipeline(plan: str | None) -> PipelineSpec | None:
    """The plan registry. ``None`` (absent) = a simple run. An unknown
    plan raises :class:`UnknownPlanError` — the orchestrator's build-
    failure path turns it into the honest terminal."""
    if plan is None:
        return None
    from .extended_research import EXTENDED_RESEARCH

    if plan == EXTENDED_RESEARCH.name:
        return EXTENDED_RESEARCH
    raise UnknownPlanError(f"plan {plan!r} is not a declared pipeline (declared: {EXTENDED_RESEARCH.name})")


def build_executors(base_inputs, model_client, verifier, registry) -> dict:
    """The kind→executor map of the runner's wiring: closures binding the
    base inputs, the model client, the verifier (tool results feed the
    SAME evidence ledger as the simple run) and the registry at wiring
    time — ``step_input`` carries only ``question`` + ``prior_state``.

    The agent executor routes the step's instruction by ``spec.name``
    (the pipelines that carry real instructions supply them at their own
    assembly). The direct slot is an unused one: no shipped pipeline
    declares a direct step yet, and a spec that does is a step failure —
    never a silent pass-through."""

    async def run_agent(spec, step_input):
        return await run_agent_step(
            base_inputs,
            spec,
            registry,
            model_client,
            verifier,
            instruction=spec.name,
            question=step_input["question"],
        )

    async def run_fanout(spec, step_input):
        # The branch builder derives the branches from prior_state (the
        # planning step's output) and lands with the pipeline that
        # declares the fan-out; until then no shipped pipeline reaches
        # this slot.
        return await run_fanout_step(base_inputs, spec, registry, model_client, verifier, branches=())

    async def run_direct(spec, step_input):
        raise PipelineStepError(f"pipeline {spec.name!r} declares a direct step with no direct executor wired")

    return {"agent": run_agent, "fanout": run_fanout, "direct": run_direct}


class PipelineDriver:
    """The runtime-port face of one pipeline."""

    def __init__(self, pipeline: PipelineSpec, executors: dict) -> None:
        self._pipeline = pipeline
        self._executors = executors

    @property
    def runtime_id(self) -> str:
        return f"pipeline:{self._pipeline.name}"

    async def run(self, inputs) -> RunResult:
        runner = PipelineRunner(self._pipeline, self._executors, inputs.monitor, inputs.emitter)
        try:
            records, _state = await runner.run({"question": inputs.question})
        except PipelineStepError as failed:
            return RunResult.from_monitor(inputs.monitor, OUTCOME_ERROR, error=str(failed)[:500])
        final = records[-1].output if records else None
        return RunResult.from_monitor(inputs.monitor, OUTCOME_ANSWERED, final_text=final)
