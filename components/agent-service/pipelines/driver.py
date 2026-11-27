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

import json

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


def build_executors(pipeline, base_inputs, model_client, verifier, registry) -> dict:
    """The kind→executor map of the runner's wiring: closures binding the
    base inputs, the model client, the verifier (tool results feed the
    SAME evidence ledger as the simple run) and the registry at wiring
    time — ``step_input`` carries only ``question`` + ``prior_state``.

    The agent executor routes by ``spec.name``: each declared agent step
    carries its real instruction here — plan → the planning prompt, its
    output stored as the parsed bounded query list; synthesize → the
    bounded evidence block prefixed to the synthesis prompt. The fan-out
    executor derives its branches from the plan step's parsed output. An
    undeclared agent step name is a step failure — never a silent
    pass-through. The direct slot is an unused one: no shipped pipeline
    declares a direct step yet, and a spec that does is a step failure —
    never a silent pass-through."""
    # The scoped registries are built HERE, at wiring time — BEFORE the
    # handshake — so an unwired tool name (a deployment whose declared
    # sources lack web_search) is a BUILD failure through the
    # orchestrator's honest terminal, never a mid-run step refusal that
    # already spent earlier steps.
    scoped = {spec.name: registry.scoped(spec.tools) for spec in pipeline.steps}

    from .extended_research import (
        PLAN_INSTRUCTION,
        SEARCH_INSTRUCTION,
        SYNTHESIZE_INSTRUCTION_PREFIX,
        build_evidence_block,
        parse_plan_queries,
    )

    async def run_plan_queries(spec, step_input):
        raw = await run_agent_step(
            base_inputs,
            spec,
            scoped[spec.name],
            model_client,
            verifier,
            instruction=PLAN_INSTRUCTION,
            question=step_input["question"],
        )
        return json.dumps(parse_plan_queries(raw))

    async def run_synthesize(spec, step_input):
        branch_outputs = json.loads(step_input["prior_state"].get("search") or "[]")
        block = build_evidence_block(tuple(branch_outputs), question=step_input["question"])
        return await run_agent_step(
            base_inputs,
            spec,
            scoped[spec.name],
            model_client,
            verifier,
            instruction=SYNTHESIZE_INSTRUCTION_PREFIX + block,
            question=step_input["question"],
        )

    agent_by_name = {
        "plan_queries": run_plan_queries,
        "synthesize": run_synthesize,
    }

    async def run_agent(spec, step_input):
        executor = agent_by_name.get(spec.name)
        if executor is None:
            raise PipelineStepError(f"pipeline step {spec.name!r} declares an agent step with no instruction wired")
        return await executor(spec, step_input)

    async def run_search(spec, step_input):
        # The plan step is OPTIONAL (§5.6): when it was skipped, prior_state
        # lacks plan_queries and this REQUIRED step refuses honestly — the
        # runner's contract ends the run naming the chain. Searching the raw
        # question instead would be the silent fallback the contract forbids.
        queries = json.loads(step_input["prior_state"].get("plan_queries") or "[]")
        if not queries:
            raise RuntimeError("the search fan-out has no queries (the plan step was skipped and produced none)")
        branches = tuple((f"q{i}", q) for i, q in enumerate(queries))
        outputs = await run_fanout_step(
            base_inputs,
            spec,
            scoped[spec.name],
            model_client,
            verifier,
            branches=branches,
            branch_instruction=SEARCH_INSTRUCTION,
        )
        return json.dumps(outputs)

    async def run_direct(spec, step_input):
        raise PipelineStepError(f"pipeline {spec.name!r} declares a direct step with no direct executor wired")

    return {"agent": run_agent, "fanout": run_search, "direct": run_direct}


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
        # The draft comes from the last FINISHED step — a trailing
        # optional step that was skipped must not erase the answer the
        # finished steps already produced (None here would turn the
        # envelope's honest check into a wasted run_error).
        final = next((r.output for r in reversed(records) if r.status == "finished"), None)
        return RunResult.from_monitor(inputs.monitor, OUTCOME_ANSWERED, final_text=final)
