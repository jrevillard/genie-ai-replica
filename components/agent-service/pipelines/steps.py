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
from typing import NoReturn

from agent.events import MESSAGE_TRUNCATION
from agent.loop import AgentLoop
from agent.registry import ApprovalRequired
from agent.runtime import OUTCOME_ANSWERED, OUTCOME_PAUSED, RunInputs, build_run_inputs

from .base import PAUSE_SLOT_MARKER


async def run_agent_step(
    base_inputs: RunInputs,
    spec,
    registry,
    model_client,
    verifier,
    *,
    instruction: str,
    question: str,
    carry_turns: bool = False,
    response_format: dict | None = None,
) -> str:
    if response_format is not None and spec.tools:
        # A response format and a toolset cannot share one request: the
        # endpoint applies the format's grammar to the WHOLE completion,
        # so the tool-call start token can never be emitted — the model
        # answers the schema instead of calling the tool, and the step
        # fabricates its output from nothing (no 400, no error anywhere).
        # A step that needs BOTH a tool loop and a shaped output splits:
        # the tool loop, then a toolless step carrying the schema.
        raise ValueError(
            f"step {spec.name!r} declares tools {tuple(spec.tools)} and a response_format: "
            "the format's grammar would suppress the tool call — split the step"
        )
    """One governed loop run for this step: the step's instruction is the
    system message, the caller's question is the user message, the
    registry is scoped to the spec's tools (refused at assembly for an
    unknown name). The step's output is the loop's DRAFT — a non-answered
    outcome raises, and the runner's required/optional contract applies.
    A PAUSED outcome is the one non-answered outcome that is not a step
    failure: the loop's approval interception (the dispatcher raised
    before any started event) is re-raised as the SAME trigger, carrying
    the recorded pending call and the result's mint-channel fields, so
    the runner converts it to the segment pause — this step's index and
    the finished steps' outputs are the runner's to add. Re-raising it as
    a plain step failure would lose the pending call: a run_error where
    the contract wants the pause pair. The verifier rides the step's
    dispatcher like the simple run's — tool results feed the SAME
    evidence ledger (a None verifier would silently change step behavior
    versus the simple run)."""
    step_inputs = build_run_inputs(
        question=question,
        instruction=instruction,
        registry=registry.scoped(spec.tools),
        monitor=base_inputs.monitor,
        token=base_inputs.token,
        emitter=base_inputs.emitter,
        model_client=model_client,
        verifier=verifier,
        turns=base_inputs.turns if carry_turns else (),
        response_format=response_format,
    )
    result = await AgentLoop().run(step_inputs)
    if result.outcome == OUTCOME_PAUSED and result.pending_calls:
        [name, arguments] = result.pending_calls[0]
        trigger = result.paused
        raise ApprovalRequired(
            name=name,
            arguments=dict(arguments),
            kind=trigger.kind,
            options=trigger.options,
            template_slot=trigger.template_slot,
            label=trigger.label,
        )
    if result.outcome != OUTCOME_ANSWERED:
        raise RuntimeError(f"step {spec.name!r} ended {result.outcome}: {str(result.error)[:MESSAGE_TRUNCATION]}")
    return result.final_text


async def run_fanout_step(
    base_inputs: RunInputs,
    spec,
    registry,
    model_client,
    verifier,
    *,
    branches: tuple[str, ...],
    branch_instruction: str,
) -> tuple[str, ...]:
    """One agent step per branch (``run_agent_step`` — the fan-out adds
    only the gather), all under the ONE monitor (AD-6: everything counts
    once — no monitor forks). A failed branch is skipped from the
    results — the fan-out's branches are optional per branch (spec
    §5.6) — and a required step whose EVERY branch failed raises, so the
    runner's contract applies to the step as a whole."""
    results = await asyncio.gather(
        *(
            run_agent_step(
                base_inputs,
                spec,
                registry,
                model_client,
                verifier,
                instruction=branch_instruction,
                question=prompt,
            )
            for prompt in branches
        ),
        return_exceptions=True,
    )
    # Both are run outcomes, never skippable branch failures, and both are
    # re-raised BEFORE the survivor filter (no fabricated all-branches-failed
    # error terminal, no sibling answer burying them).
    #
    # ApprovalRequired comes FIRST: a paused branch re-raised the SAME
    # trigger (run_agent_step) after loop._paused cancelled the run's shared
    # token, so a sibling still in flight arrives here as a CancelledError
    # the pause itself caused. Re-raising that cancellation would end the run
    # cancelled with no pause minted and no approval prompt shown. A
    # request-level cancellation (the caller cancelling this task) cancels
    # the gather itself, the await, so it still propagates untouched. A
    # token-based abort (lease loss) racing the pause is indistinguishable
    # from the pause's own cancellation — the token carries no reason — and
    # the pause is preferred as the recoverable outcome (the abort is
    # already logged by its watcher).
    for result in results:
        if isinstance(result, ApprovalRequired):
            raise result
    for result in results:
        if isinstance(result, asyncio.CancelledError):
            raise result
    survivors = tuple(r for r in results if not isinstance(r, BaseException))
    if not survivors:
        first = next((r for r in results if isinstance(r, BaseException)), None)
        raise RuntimeError(f"every branch of {spec.name!r} failed: {first}")
    return survivors


async def run_pause_step(base_inputs: RunInputs, spec, *, prior_outputs: dict) -> NoReturn:
    """The declared input pause (ADR agentic-006 §5.4): evaluate the
    pause's options callable against the prior steps' outputs, cancel the
    run's token, and raise the SAME trigger the approval interception
    raises — kind ``input``, the call's arguments AS WRITTEN (the slot
    marker still unfilled; the fill happens at resume via
    ``PendingCall.arguments_for``). The runner converts it to the paused
    segment outcome exactly as it converts an approval; the executor
    emits NOTHING — the orchestrator's ONE emit home (``agent/pause.py``)
    mints the continuation and emits the pause pair at the paused
    outcome."""
    pause = spec.pause
    if pause is None:
        raise RuntimeError(f"step {spec.name!r} declares kind 'pause' with no PauseSpec wired")
    marked = [key for key, value in pause.template.items() if value == PAUSE_SLOT_MARKER]
    if len(marked) != 1:
        raise RuntimeError(
            f"step {spec.name!r}'s pause template carries {len(marked)} slot markers "
            f"({PAUSE_SLOT_MARKER!r}): exactly ONE argument is the slot the decision fills"
        )
    options = tuple(pause.options(dict(prior_outputs)))
    if not options:
        # The generic step's guard beside each pipeline's own parse
        # refusal: an EMPTY option set is a pause no decision can ever
        # satisfy — the continuation would strand. The refusal is the
        # declaration-style error (the runner records it as the required
        # step's failure), raised BEFORE the cancellation and the
        # trigger.
        raise RuntimeError(
            f"step {spec.name!r}'s pause options evaluated to an empty set: no decision can ever "
            "satisfy the pause — declare at least one option"
        )
    base_inputs.token.cancel()
    raise ApprovalRequired(
        name=pause.tool,
        arguments=dict(pause.template),
        kind="input",
        options=options,
        template_slot=marked[0],
        label=pause.label,
    )
