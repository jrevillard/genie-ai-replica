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

from collections.abc import Mapping
from dataclasses import dataclass

from agent.runtime import OUTCOME_ANSWERED, OUTCOME_ERROR, OUTCOME_PAUSED, RunResult

from .base import PAUSE_STEP_KIND, PipelinePaused, PipelineSpec, PipelineStepError
from .runner import PipelineRunner
from .steps import run_pause_step


class UnknownPlanError(ValueError):
    """The request named a plan no pipeline module declares."""


def resolve_pipeline(plan: str | None, registry: Mapping[str, PipelineSpec]) -> PipelineSpec | None:
    """The plan registry the HOST declared. ``None`` (absent) = a simple run.

    An unknown plan raises :class:`UnknownPlanError` — the orchestrator's
    build-failure path turns it into the honest terminal. The core names
    no plan of its own: the deployment declares the plans it runs, and a
    capability that ships one adds a row to the host's registry.
    """
    if plan is None:
        return None
    pipeline = registry.get(plan)
    if pipeline is None:
        declared = ", ".join(sorted(registry)) or "none"
        raise UnknownPlanError(f"plan {plan!r} is not a declared pipeline (declared: {declared})")
    return pipeline


def build_executors(pipeline, base_inputs, model_client, verifier, registry) -> dict:
    """The wiring-time kind→executor map: the scoped registries are built
    HERE — BEFORE the handshake — so an unwired tool name (a deployment
    whose declared sources lack a step's tool) is a BUILD failure through
    the orchestrator's honest terminal, never a mid-run step refusal
    that already spent earlier steps. The per-pipeline BINDING (the
    instructions, the parse hooks, the branch building) lives with the
    pipeline module (``pipeline.binder``): the driver stays
    kind-generic, and two pipelines can never collide on a step name."""
    scoped = {spec.name: registry.scoped(spec.tools) for spec in pipeline.steps}
    executors = pipeline.binder(base_inputs, model_client, verifier, scoped)
    if any(spec.kind == PAUSE_STEP_KIND for spec in pipeline.steps):
        # The pause kind is wired GENERICALLY: everything the executor
        # needs (tool, template, slot, options callable, label) is
        # declared on the spec's PauseSpec, so no per-pipeline binding
        # exists to collide — the runner stays kind-generic, the driver
        # stays the wiring.
        async def run_pause(spec, step_input):
            await run_pause_step(base_inputs, spec, prior_outputs=dict(step_input["prior_state"]))

        executors[PAUSE_STEP_KIND] = run_pause
    return executors


@dataclass(frozen=True)
class PipelineResume:
    """A resumed pipeline segment's starting facts (ADR agentic-006 §5):
    the step index the continuation carries, and the initial state — the
    carried step outputs of the finished steps plus the resume facts the
    pipeline's resume step dispatches (``base.RESUME_PENDING_CALLS``)."""

    start_index: int
    initial_state: dict


class PipelineDriver:
    """The runtime-port face of one pipeline."""

    # The pipeline's answer is its declared final step's output — the driver
    # delivers what the steps produced (the errand's confirm verdict, a TOOL
    # fact), never a drafted RAG answer. The insufficiency gate in
    # governed_run skips on this flag — the full rationale (a resumed
    # segment's ledger holds no citable RETRIEVALS, and the gate must not
    # swallow the settled fact behind the standard message) lives at the
    # consumer. The verdict still rides the delivered text — unverified on
    # the empty ledger, the honest marking.
    delivers_declared_output = True

    def __init__(self, pipeline: PipelineSpec, executors: dict, resume: PipelineResume | None = None) -> None:
        self._pipeline = pipeline
        self._executors = executors
        self._resume = resume

    @property
    def runtime_id(self) -> str:
        return f"pipeline:{self._pipeline.name}"

    async def run(self, inputs) -> RunResult:
        runner = PipelineRunner(self._pipeline, self._executors, inputs.monitor, inputs.emitter)
        try:
            if self._resume is not None:
                records, _state = await runner.run(
                    {"question": inputs.question},
                    start_index=self._resume.start_index,
                    initial_state=self._resume.initial_state,
                )
            else:
                records, _state = await runner.run({"question": inputs.question})
        except PipelineStepError as failed:
            return RunResult.from_monitor(inputs.monitor, OUTCOME_ERROR, error=str(failed))
        except PipelinePaused as paused:
            # ADR agentic-006 §3/§5: an approved write inside a step — or a
            # declared input pause — is the SEGMENT outcome: the pending
            # call and the ONE trigger record (the resume position, the
            # mint channel) ride the paused result; the envelope (never
            # the driver) emits the pause pair. The draft is None: nothing
            # was delivered.
            return RunResult.from_monitor(
                inputs.monitor,
                OUTCOME_PAUSED,
                pending_calls=((paused.trigger.name, paused.trigger.arguments),),
                paused=paused.trigger,
            )
        # The draft comes from the last FINISHED step — a trailing
        # optional step that was skipped must not erase the answer the
        # finished steps already produced (None here would turn the
        # envelope's honest check into a wasted run_error).
        final = next((r.output for r in reversed(records) if r.status == "finished"), None)
        return RunResult.from_monitor(inputs.monitor, OUTCOME_ANSWERED, final_text=final)
