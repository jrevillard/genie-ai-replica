# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pipeline driver's pins: the runtime-port face of one pipeline.

Mutation-sensitive pins: the driver satisfies the port (``runtime_id``
names the pipeline, ``run(inputs)`` executes it), the pipeline's steps
run through the ONE monitor the inputs carry (no fork), and the FINAL
step's output is the draft the core delivers (a zero-step pipeline ends
``answered`` with no text — the core's own honest terminal for it).
"""

import asyncio
from types import SimpleNamespace

import pytest
from conftest import run_budget

from agent.budget import RunBudgetMonitor
from agent.events import EventEmitter
from agent.registry import ApprovalRequired, ToolDefinition, ToolRegistry, UnregisteredToolError
from agent.runtime import OUTCOME_PAUSED
from pipelines.base import PipelineSpec, StepBudget, StepSpec
from pipelines.driver import PipelineDriver, PipelineResume, build_executors
from pipelines.extended_research import EXTENDED_RESEARCH


def test_driver_implements_the_port_and_runs_the_pipeline_once():
    async def _scenario():
        ran = []

        async def executor(spec, step_input):
            ran.append(spec.name)
            return f"out:{spec.name}"

        spec = PipelineSpec(
            name="p",
            binder=lambda base_inputs, model_client, verifier, scoped: {"agent": executor},
            steps=(
                StepSpec(
                    name="a",
                    kind="agent",
                    tools=(),
                    required=True,
                    budget=StepBudget(max_model_calls=1, wall_clock_share=0.1),
                ),
            ),
        )
        driver = PipelineDriver(spec, {"agent": executor})
        assert driver.runtime_id == "pipeline:p"

        # The port's run(inputs) — the driver reads monitor/token/emitter/
        # question FROM the inputs; a real RunBudgetMonitor over a real
        # RunBudget (from_monitor reads the counters off it).
        budget = run_budget(
            max_steps=8, max_model_calls=8, max_tool_calls=8, max_evidence_bytes=100000, max_total_tokens=200000
        )

        class InputsLike:
            monitor = RunBudgetMonitor(budget)
            token = None
            emitter = EventEmitter(run_id="run-d", sink=None)
            question = "q"

        result = await driver.run(InputsLike())
        assert result.outcome == "answered"
        assert result.final_text == "out:a"
        assert ran == ["a"]

    asyncio.run(_scenario())


def test_the_wiring_refuses_an_unwired_tool_at_build():
    """The scoped registries are built at WIRING time (build_executors —
    before the handshake): a pipeline step naming a tool the registry
    does not carry is a BUILD failure (UnregisteredToolError, the
    orchestrator's honest terminal), never a mid-run step refusal that
    already spent earlier steps (the r1 review's scoping-ownership
    contract)."""

    async def binder(base_inputs, model_client, verifier, scoped):
        return {}

    spec = PipelineSpec(
        name="p",
        binder=binder,
        steps=(
            StepSpec(
                name="search",
                kind="fanout",
                tools=("web_search",),
                required=True,
                budget=StepBudget(max_model_calls=1, wall_clock_share=0.1),
            ),
        ),
    )
    with pytest.raises(UnregisteredToolError):
        build_executors(spec, None, None, None, ToolRegistry())


def test_the_binder_wiring_yields_the_executor_map_for_the_real_spec():
    """build_executors drives the REAL pipeline's binder end to end: the
    returned map carries both kinds the spec declares. This is the pin
    the simplify refactor's slipped dedent needed — bind_executors
    returning None stayed suite-green until this drove the real
    binder (2026-11-27 audit)."""

    async def binder(base_inputs, model_client, verifier, scoped):
        return {}

    full_registry = ToolRegistry()

    def _make(name):
        async def executor(arguments):
            return {"name": name}

        return executor

    full_registry.register(
        ToolDefinition(name="web_search", description="w", parameters={"type": "object", "properties": {}}),
        _make("web_search"),
    )
    full_registry.register(
        ToolDefinition(name="search_knowledge", description="k", parameters={"type": "object", "properties": {}}),
        _make("search_knowledge"),
    )
    executors = build_executors(EXTENDED_RESEARCH, None, None, None, full_registry)
    assert sorted(executors.keys()) == ["agent", "fanout"]


def test_the_draft_is_the_last_finished_step_not_the_last_record():
    """The driver drafts from the last FINISHED record: a trailing
    optional step that was skipped must not erase the answer the
    finished steps produced (the r1 review's rule — unpinned until the
    audit; the records[-1].output mutation stayed green without this)."""

    async def finished_first(spec, step_input):
        return "the answer"

    async def skipped_tail(spec, step_input):
        raise RuntimeError("the tail died")

    spec = PipelineSpec(
        name="p",
        binder=lambda base_inputs, model_client, verifier, scoped: {"agent": finished_first, "direct": skipped_tail},
        steps=(
            StepSpec(
                name="a",
                kind="agent",
                tools=(),
                required=True,
                budget=StepBudget(max_model_calls=1, wall_clock_share=0.1),
            ),
            StepSpec(
                name="tail",
                kind="direct",
                tools=(),
                required=False,
                budget=StepBudget(max_model_calls=0, wall_clock_share=0.1),
            ),
        ),
    )
    driver = PipelineDriver(spec, {"agent": finished_first, "direct": skipped_tail})
    inputs_like = _inputs_like()
    result = asyncio.run(driver.run(inputs_like))
    assert result.outcome == "answered"
    assert result.final_text == "the answer"


def _inputs_like():
    inputs = SimpleNamespace(
        monitor=RunBudgetMonitor(run_budget()),
        token=None,
        emitter=EventEmitter(run_id="run-draft", sink=None),
        question="q",
    )
    return inputs


# ---------------------------------------------------------------------
# The pause: an approval inside a step is the segment outcome
# ---------------------------------------------------------------------


def test_an_approval_inside_a_step_ends_the_pipeline_paused_not_errored():
    """ADR agentic-006 §3/§5: the dispatcher's interception inside a step
    propagates as the segment outcome — the paused RunResult carrying the
    pending call and the resume position — never the OUTCOME_ERROR a
    required-step failure takes. The driver drafts nothing."""

    async def _scenario():
        async def executor(spec, step_input):
            if spec.name == "book":
                raise ApprovalRequired(name="book_slot", arguments={"slot": "s2"})
            return "the found slots"

        spec = PipelineSpec(
            name="p",
            binder=lambda base_inputs, model_client, verifier, scoped: {"agent": executor},
            steps=(
                StepSpec(
                    name="find",
                    kind="agent",
                    tools=(),
                    required=True,
                    budget=StepBudget(max_model_calls=1, wall_clock_share=0.1),
                ),
                StepSpec(
                    name="book",
                    kind="agent",
                    tools=(),
                    required=True,
                    budget=StepBudget(max_model_calls=1, wall_clock_share=0.1),
                ),
            ),
        )
        driver = PipelineDriver(spec, {"agent": executor})
        result = await driver.run(_inputs_like())
        assert result.outcome == OUTCOME_PAUSED
        assert result.pending_calls == (("book_slot", {"slot": "s2"}),)
        assert result.paused_step_index == 1  # the SECOND step paused
        assert result.final_text is None

    asyncio.run(_scenario())


def test_the_driver_resumes_at_the_carried_index_with_the_carried_state():
    """ADR agentic-006 §5: the driver passes the resume to the runner — the
    segment starts AT the carried index, the carried state rides, and the
    final FINISHED step of the resumed records is still the draft."""

    async def _scenario():
        ran: list[str] = []

        async def executor(spec, step_input):
            ran.append(spec.name)
            return f"out:{spec.name}"

        spec = PipelineSpec(
            name="p",
            binder=lambda base_inputs, model_client, verifier, scoped: {"agent": executor},
            steps=(
                StepSpec(
                    name="a",
                    kind="agent",
                    tools=(),
                    required=True,
                    budget=StepBudget(max_model_calls=1, wall_clock_share=0.1),
                ),
                StepSpec(
                    name="execute",
                    kind="agent",
                    tools=(),
                    required=True,
                    budget=StepBudget(max_model_calls=1, wall_clock_share=0.1),
                ),
            ),
        )
        resume = PipelineResume(start_index=1, initial_state={"a": "carried"})
        driver = PipelineDriver(spec, {"agent": executor}, resume=resume)
        result = await driver.run(_inputs_like())
        assert ran == ["execute"]  # the finished step did not re-run
        assert result.outcome == "answered"
        assert result.final_text == "out:execute"

    asyncio.run(_scenario())
