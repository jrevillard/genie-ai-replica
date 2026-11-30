# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The step executors' pins: an agent step is ONE run on the runtime port
(``AgentLoop``) with the step's scoped registry and instruction, a
non-answered outcome raises (the runner's failure contract applies), and a
direct step is plain code wrapped as an executor (ADR agentic-006 §5.2)."""

import asyncio
from dataclasses import replace

import pytest
from conftest import run_budget

from agent.budget import RunBudgetMonitor
from agent.cancellation import CancellationToken
from agent.events import EventEmitter
from agent.loop import AgentLoop
from agent.registry import ToolDefinition, ToolRegistry
from agent.runtime import OUTCOME_ERROR, RunResult, build_run_inputs
from capabilities.model import ModelTurn
from pipelines.base import StepBudget, StepSpec
from pipelines.steps import run_agent_step, run_fanout_step


class ScriptedModel:
    """Returns one scripted assistant turn, then a final text turn. The
    signature matches the loop's real call surface — the bounded client
    always passes ``max_output_tokens`` (keyword-only, required on
    LoopModelClient.complete, capabilities/model.py) — so the stub takes
    it and ignores it. tests/test_agent_loop.py carries the existing
    stub to mirror."""

    def __init__(self, turns):
        self._turns = list(turns)

    async def complete(self, messages, tools, *, max_output_tokens=None):
        return self._turns.pop(0)


def _registry_with_two_tools():
    registry = ToolRegistry()

    def _make(name):
        async def executor(arguments):
            return {"name": name}

        return executor

    registry.register(
        ToolDefinition(name="web_search", description="w", parameters={"type": "object", "properties": {}}),
        _make("web_search"),
    )
    registry.register(
        ToolDefinition(name="search_knowledge", description="k", parameters={"type": "object", "properties": {}}),
        _make("search_knowledge"),
    )
    return registry


def _base_inputs(model):
    """The run-level inputs a pipeline inherits — assembled by the ONE
    wiring (build_run_inputs), exactly as the orchestrator does."""
    return build_run_inputs(
        question="q",
        instruction="base",
        registry=ToolRegistry(),
        monitor=RunBudgetMonitor(run_budget(max_steps=8, max_model_calls=8, max_tool_calls=8)),
        token=CancellationToken(),
        emitter=EventEmitter(run_id="run-test", sink=None),
        model_client=model,
    )


def test_agent_step_drives_the_loop_with_the_scoped_registry_and_instruction():
    async def _scenario():
        # The step's loop must see ONLY the scoped definitions and the step's
        # instruction — pinned on what the stub model RECEIVED.
        seen = {}

        class RecordingModel(ScriptedModel):
            async def complete(self, messages, tools, *, max_output_tokens=None):
                seen["tools"] = [t["function"]["name"] for t in tools]
                seen["system"] = messages[0]["content"]
                seen["user"] = messages[-1]["content"]
                return await super().complete(messages, tools, max_output_tokens=max_output_tokens)

        final = ModelTurn(content="the synthesized answer", tool_calls=(), prompt_tokens=10, completion_tokens=5)
        model = RecordingModel([final])
        base = _base_inputs(model)
        registry = _registry_with_two_tools()
        spec = StepSpec(
            name="synth",
            kind="agent",
            tools=(),
            required=True,
            budget=StepBudget(max_model_calls=1, wall_clock_share=0.1),
        )
        text = await run_agent_step(
            base, spec, registry, model, None, instruction="SYNTH INSTRUCTION", question="the question"
        )
        assert text == "the synthesized answer"
        assert seen["tools"] == []
        assert seen["system"] == "SYNTH INSTRUCTION"
        assert seen["user"] == "the question"

    asyncio.run(_scenario())


def test_agent_step_dispatches_only_what_the_delivered_registry_carries():
    """The registry arrives PRE-SCOPED from the wiring (the build-time
    refusal owns the filtering): the step consumes it as given — what
    the model sees is exactly the delivered registry's definitions."""

    async def _scenario():
        seen = {}

        class RecordingModel(ScriptedModel):
            async def complete(self, messages, tools, *, max_output_tokens=None):
                seen["tools"] = [t["function"]["name"] for t in tools]
                return ModelTurn(content="done", tool_calls=(), prompt_tokens=1, completion_tokens=1)

        model = RecordingModel([])
        base = _base_inputs(model)
        registry = _registry_with_two_tools().scoped(("web_search",))
        spec = StepSpec(
            name="search",
            kind="agent",
            tools=("web_search",),
            required=True,
            budget=StepBudget(max_model_calls=1, wall_clock_share=0.1),
        )
        await run_agent_step(base, spec, registry, model, None, instruction="I", question="q")
        assert seen["tools"] == ["web_search"]

    asyncio.run(_scenario())


def test_agent_step_raises_on_a_non_answered_outcome():
    async def _scenario():
        final_turn = ModelTurn(content="x", tool_calls=(), prompt_tokens=1, completion_tokens=1)
        base = _base_inputs(ScriptedModel([final_turn]))
        spec = StepSpec(
            name="a",
            kind="agent",
            tools=(),
            required=True,
            budget=StepBudget(max_model_calls=1, wall_clock_share=0.1),
        )

        class ErrorLoop(AgentLoop):
            async def run(self, inputs):
                return RunResult(
                    outcome=OUTCOME_ERROR,
                    final_text=None,
                    steps=1,
                    model_calls=1,
                    aux_model_calls=0,
                    tool_calls=0,
                    evidence_bytes=0,
                    wall_clock_seconds=0.0,
                    prompt_tokens=1,
                    completion_tokens=1,
                    error="boom",
                )

        import pipelines.steps as steps

        original = steps.AgentLoop
        steps.AgentLoop = ErrorLoop
        try:
            # The executor translates a non-answered outcome into an exception
            # so the runner's required/optional contract applies to loop
            # failures.
            with pytest.raises(RuntimeError, match="boom"):
                await run_agent_step(base, spec, _registry_with_two_tools(), None, None, instruction="I", question="q")
        finally:
            steps.AgentLoop = original

    asyncio.run(_scenario())


def test_fanout_runs_one_loop_per_branch_and_returns_surviving_outputs():
    async def _scenario():
        queries = ("query one", "query two", "query three")
        seen_prompts = []

        class RecordingModel(ScriptedModel):
            async def complete(self, messages, tools, *, max_output_tokens=None):
                seen_prompts.append(messages[-1]["content"])
                return ModelTurn(
                    content=f"hits:{messages[-1]['content']}", tool_calls=(), prompt_tokens=1, completion_tokens=1
                )

        model = RecordingModel([])
        base = _base_inputs(model)
        spec = StepSpec(
            name="search",
            kind="agent",
            tools=("search_knowledge",),
            required=True,
            budget=StepBudget(max_model_calls=4, wall_clock_share=0.3),
        )
        outputs = await run_fanout_step(
            base, spec, _registry_with_two_tools(), model, None, branches=queries, branch_instruction="SEARCH"
        )
        assert outputs == ("hits:query one", "hits:query two", "hits:query three")
        assert sorted(seen_prompts) == ["query one", "query three", "query two"]

    asyncio.run(_scenario())


def test_fanout_branch_failure_is_skipped_and_survivors_return():
    async def _scenario():
        queries = ("fine", "explode")

        class HalfFailingModel(ScriptedModel):
            async def complete(self, messages, tools, *, max_output_tokens=None):
                if messages[-1]["content"] == "explode":
                    raise RuntimeError("branch died")
                return ModelTurn(content="good", tool_calls=(), prompt_tokens=1, completion_tokens=1)

        model = HalfFailingModel([])
        base = _base_inputs(model)
        spec = StepSpec(
            name="search",
            kind="agent",
            tools=(),
            required=True,
            budget=StepBudget(max_model_calls=4, wall_clock_share=0.3),
        )
        outputs = await run_fanout_step(
            base, spec, _registry_with_two_tools(), model, None, branches=queries, branch_instruction="SEARCH"
        )
        assert outputs == ("good",)

    asyncio.run(_scenario())


def test_fanout_required_with_every_branch_failed_raises():
    async def _scenario():

        class AlwaysFailingModel(ScriptedModel):
            async def complete(self, messages, tools, *, max_output_tokens=None):
                raise RuntimeError("all dead")

        model = AlwaysFailingModel([])
        base = _base_inputs(model)
        spec = StepSpec(
            name="search",
            kind="agent",
            tools=(),
            required=True,
            budget=StepBudget(max_model_calls=4, wall_clock_share=0.3),
        )
        with pytest.raises(RuntimeError, match="all dead"):
            await run_fanout_step(
                base, spec, _registry_with_two_tools(), model, None, branches=("x",), branch_instruction="SEARCH"
            )

    asyncio.run(_scenario())


def test_fanout_shares_the_monitor_no_forks():
    async def _scenario():

        class CountingModel(ScriptedModel):
            async def complete(self, messages, tools, *, max_output_tokens=None):
                return ModelTurn(content="t", tool_calls=(), prompt_tokens=1, completion_tokens=1)

        model = CountingModel([])
        base = _base_inputs(model)
        spec = StepSpec(
            name="search",
            kind="agent",
            tools=(),
            required=True,
            budget=StepBudget(max_model_calls=4, wall_clock_share=0.3),
        )
        await run_fanout_step(
            base,
            spec,
            _registry_with_two_tools(),
            model,
            None,
            branches=("p1", "p2"),
            branch_instruction="SEARCH",
        )
        # ONE monitor, counted by the loop through the bounded client: the
        # base monitor saw BOTH branches' calls (2), not 2 copies of 1.
        assert base.monitor.model_calls == 2

    asyncio.run(_scenario())


def test_a_cancelled_branch_propagates_cancellederror_never_an_error_terminal():
    """Cancellation is never a result (the seam's contract): a
    token.cancel() landing mid-gather re-raises CancelledError out of
    the fan-out — the runner/orchestrator record a CANCELLED run, never
    the fabricated 'every branch failed' error terminal (the r2
    review)."""

    async def _scenario():
        class CancellingModel(ScriptedModel):
            async def complete(self, messages, tools, *, max_output_tokens=None):
                raise asyncio.CancelledError()

        model = CancellingModel([])
        base = _base_inputs(model)
        spec = StepSpec(
            name="search",
            kind="fanout",
            tools=(),
            required=True,
            budget=StepBudget(max_model_calls=4, wall_clock_share=0.3),
        )
        with pytest.raises(asyncio.CancelledError):
            await run_fanout_step(
                base, spec, _registry_with_two_tools(), model, None, branches=("p1", "p2"), branch_instruction="SEARCH"
            )

    asyncio.run(_scenario())


def test_the_plan_step_carries_the_conversation_turns():
    """A pipeline step declared with carry_turns drives the loop with the
    run's re-bounded turns — the simple run carries the conversation; a
    plan run must not silently drop it (the r2 review)."""

    async def _scenario():
        seen = {}

        class RecordingModel(ScriptedModel):
            async def complete(self, messages, tools, *, max_output_tokens=None):
                seen["turns"] = messages[1:-1]
                return ModelTurn(content="q2", tool_calls=(), prompt_tokens=1, completion_tokens=1)

        model = RecordingModel([])
        base = replace(
            _base_inputs(model),
            turns=({"role": "user", "content": "first question"}, {"role": "assistant", "content": "first answer"}),
        )
        spec = StepSpec(
            name="plan",
            kind="agent",
            tools=(),
            required=True,
            budget=StepBudget(max_model_calls=1, wall_clock_share=0.1),
        )
        await run_agent_step(
            base, spec, ToolRegistry(), model, None, instruction="PLAN", question="follow-up?", carry_turns=True
        )
        assert [m["content"] for m in seen["turns"]] == ["first question", "first answer"]
        # and the default stays off (the search branches run per-query, context-free)
        seen.clear()
        await run_agent_step(base, spec, ToolRegistry(), model, None, instruction="SEARCH", question="q")
        assert seen["turns"] == []

    asyncio.run(_scenario())
