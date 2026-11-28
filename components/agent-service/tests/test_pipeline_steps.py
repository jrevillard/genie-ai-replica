# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The step executors' pins: an agent step is ONE run on the runtime port
(``AgentLoop``) with the step's scoped registry and instruction, a
non-answered outcome raises (the runner's failure contract applies), and a
direct step is plain code wrapped as an executor (ADR agentic-006 §5.2)."""

import asyncio
import json
from dataclasses import replace
from types import SimpleNamespace

import pytest
from conftest import (
    FakeConceptSource,
    FakeMetadataSource,
    ScriptedLoopModel,
    document_source_factory,
    fake_port,
    orchestrator_config,
    run_budget,
)

from agent.budget import RunBudgetMonitor
from agent.cancellation import CancellationToken
from agent.continuation import derive_idempotency_key, parse_continuation
from agent.events import EventEmitter
from agent.loop import AgentLoop
from agent.orchestrator import AgentRunRequest, RequestOrchestrator
from agent.registry import ApprovalRequired, ToolDefinition, ToolRegistry
from agent.runtime import OUTCOME_ERROR, OUTCOME_PAUSED, RunResult, build_run_inputs
from capabilities.contract import CallerContext
from capabilities.model import ModelTurn
from lane import AdmissionLane
from pipelines.base import (
    PAUSE_SLOT_MARKER,
    PAUSE_STEP_KIND,
    PauseSpec,
    PipelineSpec,
    StepBudget,
    StepSpec,
)
from pipelines.driver import PipelineDriver, build_executors
from pipelines.steps import run_agent_step, run_fanout_step, run_pause_step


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


# ---------------------------------------------------------------------
# The pause step (§5.4 input kind): a declared input pause through the
# ONE mint/emit home
# ---------------------------------------------------------------------


def _pause_probe_pipeline():
    """The probe pipeline (find → pause): the pause's options callable
    parses the slot ids out of the find step's JSON output — the errand's
    declared shape (§5.6), kept minimal here."""
    find_output = json.dumps(["s1", "s2"])

    def slot_options(prior_outputs):
        return tuple(json.loads(prior_outputs.get("find") or "[]"))

    def binder(base_inputs, model_client, verifier, scoped):
        async def run_find(spec, step_input):
            return await run_agent_step(
                base_inputs,
                spec,
                scoped[spec.name],
                model_client,
                verifier,
                instruction="FIND",
                question=step_input["question"],
            )

        return {"agent": run_find}

    return (
        PipelineSpec(
            name="pause_probe",
            binder=binder,
            steps=(
                StepSpec(
                    name="find",
                    kind="agent",
                    tools=(),
                    required=True,
                    budget=StepBudget(max_model_calls=1, wall_clock_share=0.1),
                ),
                StepSpec(
                    name="ask",
                    kind=PAUSE_STEP_KIND,
                    tools=(),
                    required=True,
                    budget=StepBudget(max_model_calls=0, wall_clock_share=0.1),
                    pause=PauseSpec(
                        tool="scheduler.book_slot",
                        template={"slot_id": PAUSE_SLOT_MARKER, "patient_name": "Ann"},
                        slot="slot_id",
                        options=slot_options,
                        label="book a slot",
                    ),
                ),
            ),
        ),
        find_output,
    )


def test_the_pause_step_raises_the_input_trigger_and_cancels_without_emitting():
    """§5.4 input kind: the pause step evaluates the options callable
    against the prior steps' outputs, cancels the run's token and raises
    the SAME trigger the approval interception raises — carrying the
    input metadata beside the call as written (the slot marker still
    unfilled; the fill happens at resume via ``arguments_for``). The
    executor emits NOTHING: the step pair is the runner's, the pause pair
    is the orchestrator's (C4)."""

    async def _scenario():
        seen: dict = {}

        def slot_options(prior_outputs):
            seen["prior"] = dict(prior_outputs)
            return tuple(json.loads(prior_outputs["find"]))

        events = []
        base = replace(
            _base_inputs(ScriptedModel([])),
            emitter=EventEmitter(run_id="run-pause", sink=events.append),
            token=CancellationToken(),
        )
        spec = StepSpec(
            name="ask",
            kind=PAUSE_STEP_KIND,
            tools=(),
            required=True,
            budget=StepBudget(max_model_calls=0, wall_clock_share=0.1),
            pause=PauseSpec(
                tool="scheduler.book_slot",
                template={"slot_id": PAUSE_SLOT_MARKER, "patient_name": "Ann"},
                slot="slot_id",
                options=slot_options,
                label="book a slot",
            ),
        )
        with pytest.raises(ApprovalRequired) as triggered:
            await run_pause_step(base, spec, prior_outputs={"find": '["s1", "s2"]'})
        paused = triggered.value
        assert paused.name == "scheduler.book_slot"
        assert paused.arguments == {"slot_id": "{slot}", "patient_name": "Ann"}
        assert paused.kind == "input"
        assert paused.options == ("s1", "s2")
        assert paused.template_slot == "slot_id"
        assert paused.label == "book a slot"
        assert seen["prior"] == {"find": '["s1", "s2"]'}
        assert base.token.cancelled
        assert events == []  # the executor emits nothing (C4)

    asyncio.run(_scenario())


def test_the_pause_step_refuses_a_template_without_exactly_one_slot_marker():
    """ONE template value is the slot marker: zero markers means the
    decision has nothing to fill (the call would dispatch half-written);
    several markers means one decision fills two arguments. Either is a
    declaration error the pause step refuses — never a silent call."""

    async def _scenario():
        base = _base_inputs(ScriptedModel([]))
        spec = StepSpec(
            name="ask",
            kind=PAUSE_STEP_KIND,
            tools=(),
            required=True,
            budget=StepBudget(max_model_calls=0, wall_clock_share=0.1),
            pause=PauseSpec(
                tool="scheduler.book_slot",
                template={"patient_name": "Ann"},
                slot="patient_name",
                options=lambda prior_outputs: (),
                label="book a slot",
            ),
        )
        with pytest.raises(RuntimeError, match="slot marker"):
            await run_pause_step(base, spec, prior_outputs={})

    asyncio.run(_scenario())


def test_a_pause_step_pipeline_ends_the_segment_paused_through_the_driver():
    """ADR agentic-006 §5: the declared input pause is the SEGMENT
    outcome — the runner dispatches the pause kind to the pause executor,
    the step pair lands with the ``paused`` status, and the paused
    RunResult carries the call as written, the resume position, the input
    metadata and the finished steps' outputs (the mint channel) — never
    the OUTCOME_ERROR a required-step failure takes, and never a pause
    event (the runner emits only the step pair — C4)."""

    async def _scenario():
        pipeline, find_output = _pause_probe_pipeline()
        events = []
        model = ScriptedModel([ModelTurn(content=find_output, tool_calls=(), prompt_tokens=10, completion_tokens=5)])
        base = replace(_base_inputs(model), emitter=EventEmitter(run_id="run-p", sink=events.append))
        executors = build_executors(pipeline, base, model, None, ToolRegistry())
        driver = PipelineDriver(pipeline, executors)
        result = await driver.run(
            SimpleNamespace(monitor=base.monitor, token=base.token, emitter=base.emitter, question="q")
        )
        assert result.outcome == OUTCOME_PAUSED
        assert result.pending_calls == (("scheduler.book_slot", {"slot_id": "{slot}", "patient_name": "Ann"}),)
        assert result.paused_step_index == 1  # the SECOND step paused
        assert result.paused_kind == "input"
        assert result.paused_options == ("s1", "s2")
        assert result.paused_template_slot == "slot_id"
        assert result.paused_label == "book a slot"
        assert result.paused_step_outputs == (find_output,)
        statuses = [e.payload["status"] for e in events if e.kind.value == "step_finished"]
        assert statuses == ["finished", "paused"]
        assert not {"pause_requested", "run_paused"} & {e.kind.value for e in events}

    asyncio.run(_scenario())


def test_a_pause_step_pipeline_pauses_through_the_core_home(tmp_path, monkeypatch):
    """The FULL input-pause path: the pipeline's pause step ends the
    segment paused, and the CORE's ONE emit home mints the continuation —
    kind input, the evaluated options, the slot, the DERIVED idempotency
    key, the finished steps' outputs — then emits pause_requested and
    run_paused (terminal), the same home the approval trigger rides."""
    pipeline, find_output = _pause_probe_pipeline()
    model = ScriptedLoopModel((ModelTurn(content=find_output, tool_calls=(), prompt_tokens=10, completion_tokens=5),))

    from agent import orchestrator as orchestrator_module

    monkeypatch.setattr(orchestrator_module, "resolve_pipeline", lambda plan: pipeline)

    def port_factory(context, bearer):
        return fake_port()

    orchestrator = RequestOrchestrator(
        config=orchestrator_config(),
        lane=AdmissionLane(1, str(tmp_path)),
        model_client=model,
        tool_source_factory=document_source_factory(port_factory),
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
        approval_tool_names=frozenset(),
    )
    events = []
    context = CallerContext(user_id="u-1", authorized_graph_names=("GRAPH",))
    request = AgentRunRequest(
        question="book a slot", deadline_ms=5000, context=context, bearer="tok-1", plan="pause_probe"
    )
    record = asyncio.run(orchestrator.run(request, sink=events.append))

    assert record.outcome == OUTCOME_PAUSED
    assert record.error is None
    kinds = [e.kind.value for e in events]
    assert kinds.count("pause_requested") == 1
    assert kinds.index("pause_requested") < kinds.index("run_paused")
    assert kinds[-1] == "run_paused"
    payload = next(e.payload for e in events if e.kind.value == "pause_requested")
    assert payload["kind"] == "input"
    assert payload["options"] == ["s1", "s2"]
    assert payload["items"] == [
        {
            "tool": "scheduler.book_slot",
            "label": "book a slot",
            "argument_summary": '{"slot_id": "{slot}", "patient_name": "Ann"}',
            "risk": "write",
        }
    ]
    continuation = parse_continuation(payload["continuation"])
    assert continuation is not None
    assert continuation.pipeline == "pause_probe"
    assert continuation.step_index == 1
    assert continuation.step_outputs == (find_output,)
    call = continuation.pending_calls[0]
    assert call.kind == "input"
    assert call.tool == "scheduler.book_slot"
    assert call.arguments == {"slot_id": "{slot}", "patient_name": "Ann"}
    assert call.options == ("s1", "s2")
    assert call.template_slot == "slot_id"
    assert call.label == "book a slot"
    assert call.idempotency_key == derive_idempotency_key(
        "u-1", "book a slot", "scheduler.book_slot", {"slot_id": "{slot}", "patient_name": "Ann"}
    )
