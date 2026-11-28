# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pipeline runner's pins: ordered steps, one event pair each, and the
failure contract of ADR agentic-006 §1 (a required step's failure raises,
an optional step's failure is skipped and recorded, a step over its budget
is that step's failure)."""

import asyncio

import pytest

from agent.registry import ApprovalRequired
from pipelines.base import (
    RESUME_PENDING_CALLS,
    PipelinePaused,
    PipelineSpec,
    PipelineStepError,
    StepBudget,
    StepSpec,
)
from pipelines.runner import PipelineRunner


class RecorderEmitter:
    """A real EventEmitter over a recording sink — the runner calls
    emitter.emit(kind, payload), so the recorder IS the sink of a real
    EventEmitter, and the assertions read (kind.value, payload) pairs."""

    def __init__(self):
        self.events = []

    def __call__(self, event):
        self.events.append((event.kind.value, dict(event.payload or {})))

    def as_emitter(self):
        from agent.events import EventEmitter

        return EventEmitter(run_id="run-test", sink=self)


class CountingMonitor:
    """A stand-in for RunBudgetMonitor exposing ONLY what the runner
    reads: the model-call count and the effective clock (the runner's
    wall-clock share check reads `clock_seconds` unconditionally after a
    successful step — the fake pins a fixed clock so the 0.1-share tests
    never trip it: 0.1 x 30.0 = 3 s of allowance)."""

    clock_seconds = 30.0

    def __init__(self):
        self.calls = 0

    @property
    def model_calls(self):
        return self.calls


def _noop_binder(base_inputs, model_client, verifier, scoped):
    raise AssertionError("the runner tests wire executors directly; the binder is never called")


def _spec(*steps, name="p1"):
    return PipelineSpec(name=name, steps=steps, binder=_noop_binder)


AGENT = "agent"
DIRECT = "direct"


def _agent_step(name, *, required=True, calls=1, max_calls=2):
    return StepSpec(
        name=name,
        kind=AGENT,
        tools=(),
        required=required,
        budget=StepBudget(max_model_calls=max_calls, wall_clock_share=0.1),
    ), calls


def test_steps_run_in_order_with_one_event_pair_each():
    async def _scenario():
        spec = _spec(_agent_step("a")[0], _agent_step("b")[0])
        recorder = RecorderEmitter()
        emitter = recorder.as_emitter()
        monitor = CountingMonitor()

        async def executor(step_spec, step_input):
            return f"out:{step_spec.name}"

        runner = PipelineRunner(spec, {AGENT: executor, DIRECT: None}, monitor, emitter)
        records, state = await runner.run({"question": "q"})
        assert [r.name for r in records] == ["a", "b"]
        assert all(r.status == "finished" for r in records)
        assert state == {"a": "out:a", "b": "out:b"}
        kinds = [k for k, _ in recorder.events]
        assert kinds == ["step_started", "step_finished", "step_started", "step_finished"]
        assert recorder.events[0][1] == {"step": "a", "plan": "p1"}
        assert recorder.events[1][1] == {"step": "a", "status": "finished", "plan": "p1"}

    asyncio.run(_scenario())


def test_required_failure_raises_and_stops_the_pipeline():
    async def _scenario():
        spec = _spec(_agent_step("a")[0], _agent_step("b")[0])

        async def executor(step_spec, step_input):
            if step_spec.name == "a":
                raise RuntimeError("the model refused")
            return "out:b"

        runner = PipelineRunner(
            spec, {AGENT: executor, DIRECT: None}, CountingMonitor(), RecorderEmitter().as_emitter()
        )
        with pytest.raises(PipelineStepError, match="the model refused"):
            await runner.run({"question": "q"})

    asyncio.run(_scenario())


def test_optional_failure_is_skipped_and_recorded_and_the_run_continues():
    async def _scenario():
        failing = StepSpec(
            name="plan_queries",
            kind=AGENT,
            tools=(),
            required=False,
            budget=StepBudget(max_model_calls=2, wall_clock_share=0.1),
        )
        after = StepSpec(
            name="synthesize",
            kind=AGENT,
            tools=(),
            required=True,
            budget=StepBudget(max_model_calls=2, wall_clock_share=0.1),
        )
        spec = _spec(failing, after)

        async def executor(step_spec, step_input):
            if step_spec.name == "plan_queries":
                raise RuntimeError("transient")
            return "out:syn"

        runner = PipelineRunner(
            spec, {AGENT: executor, DIRECT: None}, CountingMonitor(), RecorderEmitter().as_emitter()
        )
        records, state = await runner.run({"question": "q"})
        assert records[0].status == "skipped"
        assert "transient" in records[0].reason
        assert records[1].status == "finished"
        assert state["synthesize"] == "out:syn"
        assert state.get("plan_queries") is None

    asyncio.run(_scenario())


def test_a_step_over_its_model_call_cap_is_a_step_failure():
    async def _scenario():
        step, _ = _agent_step("a", required=True, max_calls=1)
        spec = _spec(step)

        class ThreeCallMonitor(CountingMonitor):
            @property
            def model_calls(self):
                return self.calls  # the delta over the cap 1 is what breaches

        monitor = ThreeCallMonitor()

        async def executor(step_spec, step_input):
            monitor.calls += 3  # the step spends 3 model calls
            return "out:a"

        runner = PipelineRunner(spec, {AGENT: executor, DIRECT: None}, monitor, RecorderEmitter().as_emitter())
        with pytest.raises(PipelineStepError, match="model-call cap"):
            await runner.run({"question": "q"})

    asyncio.run(_scenario())


def test_a_direct_step_receives_the_state_and_returns_its_output():
    async def _scenario():
        step = StepSpec(
            name="count",
            kind=DIRECT,
            tools=(),
            required=True,
            budget=StepBudget(max_model_calls=0, wall_clock_share=0.1),
        )
        spec = _spec(step)

        async def executor(step_spec, step_input):
            return f"direct:{step_input['question']}"

        runner = PipelineRunner(
            spec, {AGENT: None, DIRECT: executor}, CountingMonitor(), RecorderEmitter().as_emitter()
        )
        records, state = await runner.run({"question": "q"})
        assert state["count"] == "direct:q"

    asyncio.run(_scenario())


# ---------------------------------------------------------------------
# The approval pause: the step's pair still lands, the pipeline stops
# ---------------------------------------------------------------------


def test_an_approval_pause_finishes_the_step_pair_and_stops_the_pipeline():
    """ADR agentic-006 §3 + contract C4's shape: the intercepted call never
    leaves a started without its finished — the paused step's step_finished
    carries the additive `paused` status — and the pipeline STOPS: the
    typed raise carries the pending call and the resume position to the
    driver (the runner is the only emitter; it emits no pause kind)."""

    async def _scenario():
        spec = _spec(_agent_step("a")[0], _agent_step("b")[0])
        recorder = RecorderEmitter()
        emitter = recorder.as_emitter()
        monitor = CountingMonitor()

        async def executor(step_spec, step_input):
            if step_spec.name == "b":
                raise ApprovalRequired(name="book_slot", arguments={"slot": "s2"})
            return f"out:{step_spec.name}"

        runner = PipelineRunner(spec, {AGENT: executor, DIRECT: None}, monitor, emitter)
        with pytest.raises(PipelinePaused) as stopped:
            await runner.run({"question": "q"})
        assert stopped.value.trigger.name == "book_slot"
        assert stopped.value.trigger.arguments == {"slot": "s2"}
        assert stopped.value.trigger.step_index == 1
        kinds = [k for k, _ in recorder.events]
        assert kinds == ["step_started", "step_finished", "step_started", "step_finished"]
        assert recorder.events[3][1] == {"step": "b", "status": "paused", "plan": "p1"}
        assert not {"pause_requested", "run_paused"} & set(kinds)

    asyncio.run(_scenario())


# ---------------------------------------------------------------------
# The resume: start at the carried index with the carried state
# ---------------------------------------------------------------------


def test_the_runner_starts_at_the_resume_index_with_the_carried_state():
    """ADR agentic-006 §5: a resumed pipeline segment starts AT the
    continuation's step index — the steps before it do not re-run (their
    outputs are the carried state), and only the remaining steps' event
    pairs land on the resumed segment's stream."""

    async def _scenario():
        spec = _spec(_agent_step("a")[0], _agent_step("b")[0])
        ran: list[str] = []
        recorder = RecorderEmitter()
        monitor = CountingMonitor()

        async def executor(step_spec, step_input):
            ran.append(step_spec.name)
            assert step_input["prior_state"]["a"] == "carried"  # the carried outputs rode the state
            return f"out:{step_spec.name}"

        runner = PipelineRunner(spec, {AGENT: executor, DIRECT: None}, monitor, recorder.as_emitter())
        records, state = await runner.run({"question": "q"}, start_index=1, initial_state={"a": "carried"})
        assert ran == ["b"]  # the finished steps did not re-run
        assert [r.name for r in records] == ["b"]
        assert state["a"] == "carried"
        assert state["b"] == "out:b"
        kinds = [k for k, _ in recorder.events]
        assert kinds == ["step_started", "step_finished"]  # only the remaining step's pair

    asyncio.run(_scenario())


def test_a_second_pause_in_a_resumed_segment_carries_the_full_outputs():
    """A pause inside a resumed segment carries the FULL ordered outputs:
    the trigger's step_outputs are the carried outputs (the initial state
    minus the resume facts) AHEAD of the current records — a second pause
    that dropped the carried ones would mint a continuation whose
    step_outputs no longer align with the pipeline's steps, and the NEXT
    resume would re-map the wrong outputs onto the wrong steps."""

    async def _scenario():
        spec = _spec(_agent_step("a")[0], _agent_step("b")[0], _agent_step("c")[0])

        async def executor(step_spec, step_input):
            if step_spec.name == "c":
                raise ApprovalRequired(name="book_slot", arguments={"slot": "s2"})
            return f"out:{step_spec.name}"

        runner = PipelineRunner(
            spec, {AGENT: executor, DIRECT: None}, CountingMonitor(), RecorderEmitter().as_emitter()
        )
        with pytest.raises(PipelinePaused) as stopped:
            await runner.run(
                {"question": "q"},
                start_index=1,
                initial_state={"a": "carried:a", RESUME_PENDING_CALLS: ({"tool": "book_slot"},)},
            )
        assert stopped.value.trigger.step_index == 2
        assert stopped.value.trigger.step_outputs == ("carried:a", "out:b")  # carried AHEAD of this segment's

    asyncio.run(_scenario())
