# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The step executors: how each declared kind actually runs.

An agent step is ONE run on the runtime port (``AgentLoop.run``) with the
step's scoped registry and instruction — the same loop the simple run
drives, re-entered per step. The runner owns the step events and the
failure contract; this module owns the HOW. A direct step is plain code
(no model), the ``noagent`` precedent. A fan-out is ONE loop run per branch,
gathered in parallel — every branch shares the run's monitor, token and
emitter (AD-6: everything counts once, no monitor forks), and a branch
that fails is skipped from the results (§5.6: the fan-out's branches are
optional per branch) unless every branch failed.
"""

import asyncio

from agent.loop import AgentLoop
from agent.runtime import OUTCOME_ANSWERED, RunInputs, build_run_inputs


async def run_agent_step(
    base_inputs: RunInputs, spec, registry, model_client, verifier, *, instruction: str, question: str
) -> str:
    """One governed loop run for this step: the step's instruction is the
    system message, the caller's question is the user message, the
    registry is scoped to the spec's tools (refused at assembly for an
    unknown name). The step's output is the loop's DRAFT — a non-answered
    outcome raises, and the runner's required/optional contract applies.
    The verifier rides the step's dispatcher like the simple run's —
    tool results feed the SAME evidence ledger (a None verifier would
    silently change step behavior versus the simple run)."""
    step_inputs = build_run_inputs(
        question=question,
        instruction=instruction,
        registry=registry.scoped(spec.tools),
        monitor=base_inputs.monitor,
        token=base_inputs.token,
        emitter=base_inputs.emitter,
        model_client=model_client,
        verifier=verifier,
        turns=(),
    )
    result = await AgentLoop().run(step_inputs)
    if result.outcome != OUTCOME_ANSWERED:
        raise RuntimeError(f"step {spec.name!r} ended {result.outcome}: {str(result.error)[:200]}")
    return result.final_text


async def run_fanout_step(
    base_inputs: RunInputs,
    spec,
    registry,
    model_client,
    verifier,
    *,
    branches,
    branch_instruction: str | None = None,
) -> tuple[str, ...]:
    """One loop run per branch, gathered; the ONE monitor serves every
    branch (AD-6). A failed branch is skipped from the results — the
    fan-out's branches are optional per branch (§5.6) — and a required
    step whose EVERY branch failed raises, so the runner's contract
    applies to the step as a whole. The cap check stays the runner's
    (the step's ``max_model_calls`` covers the SUM of its branches)."""
    instruction = branch_instruction or spec.name

    async def one(branch_prompt: str) -> str:
        step_inputs = build_run_inputs(
            question=branch_prompt,
            instruction=instruction,
            registry=registry.scoped(spec.tools),
            monitor=base_inputs.monitor,
            token=base_inputs.token,
            emitter=base_inputs.emitter,
            model_client=model_client,
            verifier=verifier,
            turns=(),
        )
        result = await AgentLoop().run(step_inputs)
        if result.outcome != OUTCOME_ANSWERED:
            raise RuntimeError(f"branch ended {result.outcome}: {str(result.error)[:200]}")
        return result.final_text

    results = await asyncio.gather(*(one(prompt) for _, prompt in branches), return_exceptions=True)
    survivors = tuple(r for r in results if not isinstance(r, BaseException))
    if not survivors:
        first = next((r for r in results if isinstance(r, BaseException)), None)
        raise RuntimeError(f"every branch of {spec.name!r} failed: {first}")
    return survivors


def make_direct_executor(fn):
    """Wrap a plain ``async fn(spec, step_input) -> str`` as an executor —
    the direct step's whole machinery."""

    async def executor(spec, step_input):
        return await fn(spec, step_input)

    return executor
