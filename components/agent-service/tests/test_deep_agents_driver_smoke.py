# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The deep-agents adapter's smoke: the paths the port demands (answered /
dispatched tool / paused approval) driven through the SAME core machinery
the reference loop uses.

The approval pause rides the registry's own static approval fact —
deep-agents' native channel (``interrupt_on``) is declared for exactly the
tools the registry would pause, so the graph stops BEFORE the tool runs
and no event is emitted; the paused record is the reference loop's own
builder. (The executor-raised ``ApprovalRequired`` variant is the
pydantic-ai smoke's stand-in for the same product fact; deep-agents'
ToolNode would convert it into an error message — its model decides
pre-execution.)
"""

import asyncio
import dataclasses
import time

import pytest
from conftest import ScriptedLoopModel, run_budget
from langchain_core.messages import HumanMessage, SystemMessage

from agent.budget import RunBudgetMonitor
from agent.cancellation import CancellationToken
from agent.continuation import Continuation, PauseDecision, PendingCall
from agent.dispatcher import ToolDispatcher
from agent.events import EventEmitter, EventKind
from agent.loop import AgentLoop
from agent.registry import ToolDefinition, ToolRegistry, UnregisteredToolError  # noqa: E402
from agent.resume import SimpleResumeRuntime
from agent.runtime import BoundedModelClient, RunInputs  # noqa: E402
from agent.runtimes.deep_agents import DeepAgentsLoop, _CoreBoundedChatModel
from capabilities.model import ModelTurn, ToolCallRequest  # noqa: E402


class _EchoExecutor:
    """The registered tool's executor — records the call. The body yields
    once (the registry awaits it), so the ToolNode's concurrent fan-out
    genuinely interleaves without the dispatch serialization."""

    def __init__(self):
        self.calls: list[ToolCallRequest] = []

    async def __call__(self, arguments: dict):
        self.calls.append(dict(arguments))
        await asyncio.sleep(0)
        return {"echoed": arguments.get("text", "")}


class _MidFlightCancelModel:
    """A client double whose completion raises CancelledError in flight —
    not a pre-cancelled run, the cancellation arrives DURING the model
    call, through the harness's own execution machinery."""

    async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None, on_delta=None):
        raise asyncio.CancelledError()


def _registry(executor, *, approval: bool = False):
    registry = ToolRegistry()
    registry.register(
        ToolDefinition(
            name="echo",
            description="echo the text back",
            parameters={"type": "object", "properties": {"text": {"type": "string"}}},
        ),
        executor,
        approval=approval,
    )
    return registry


QUESTION = "what does the corpus say?"
INSTRUCTION = "answer from the corpus only"


def _inputs(model_turns, executor, *, approval: bool = False):
    monitor = RunBudgetMonitor(budget=run_budget())
    token = CancellationToken()
    collector: list = []
    emitter = EventEmitter(run_id="run-1", sink=collector.append)
    registry = _registry(executor, approval=approval)
    scripted = ScriptedLoopModel(model_turns)
    return (
        RunInputs(
            question=QUESTION,
            instruction=INSTRUCTION,
            tools=registry.definitions(),
            model=BoundedModelClient(scripted, monitor),
            dispatcher=ToolDispatcher(registry=registry, monitor=monitor, token=token, emitter=emitter),
            monitor=monitor,
            token=token,
            emitter=emitter,
        ),
        monitor,
        token,
        executor,
        scripted,
        collector,
    )


def test_the_question_rides_alongside_the_prior_turns():
    executor = _EchoExecutor()
    scripted_turns = [
        {"role": "user", "content": "earlier question"},
        {"role": "assistant", "content": "earlier answer"},
    ]
    inputs, _monitor, _token, _executor, scripted, _collector = _inputs([ModelTurn(content="the new answer")], executor)
    inputs = dataclasses.replace(inputs, turns=tuple(scripted_turns))
    result = asyncio.run(DeepAgentsLoop().run(inputs))
    assert result.outcome == "answered"
    first_roles = [m["role"] for m in scripted.requests[0]["messages"]]
    assert first_roles == ["system", "user", "assistant", "user"]
    assert scripted.requests[0]["messages"][-1]["content"] == QUESTION


def test_answered_path_over_deep_agents():
    executor = _EchoExecutor()
    inputs, monitor, _token, executor, _scripted, _collector = _inputs(
        [ModelTurn(content="the corpus says the thing")], executor
    )
    result = asyncio.run(DeepAgentsLoop().run(inputs))
    assert result.outcome == "answered"
    assert result.final_text == "the corpus says the thing"
    assert monitor.model_calls == 1
    assert executor.calls == []


def test_tool_call_dispatches_through_the_core_dispatcher():
    executor = _EchoExecutor()
    inputs, monitor, _token, executor, scripted, _collector = _inputs(
        [
            ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="echo", arguments={"text": "hi"}),)),
            ModelTurn(content="done, the echo said hi"),
        ],
        executor,
    )
    result = asyncio.run(DeepAgentsLoop().run(inputs))
    assert result.outcome == "answered"
    assert result.final_text == "done, the echo said hi"
    assert executor.calls == [{"text": "hi"}]
    assert monitor.tool_calls == 1
    assert monitor.evidence_bytes > 0
    tool_message = [message for message in scripted.requests[1]["messages"] if message.get("role") == "tool"][0]
    assert monitor.evidence_bytes == len(tool_message["content"].encode("utf-8"))


def test_approval_fact_pauses_before_the_tool_runs():
    """The registry's static approval fact → deep-agents' interrupt BEFORE
    execution: no executor call, no events, the reference record."""
    executor = _EchoExecutor()
    inputs, _monitor, token, executor, _scripted, collector = _inputs(
        [
            ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="echo", arguments={"text": "hi"}),)),
            ModelTurn(content="never reached"),
        ],
        executor,
        approval=True,
    )
    result = asyncio.run(DeepAgentsLoop().run(inputs))
    assert result.outcome == "paused"
    assert result.paused is not None
    assert result.paused.name == "echo"
    assert result.pending_calls == (("echo", {"text": "hi"}),)
    assert executor.calls == []  # the graph stopped BEFORE the tool ran
    assert collector == []  # nothing announced — no events precede the pause
    with pytest.raises(asyncio.CancelledError):
        token.raise_if_cancelled()


def test_cancellation_parity_with_the_reference_loop():
    for runtime_class in (AgentLoop, DeepAgentsLoop):
        executor = _EchoExecutor()
        inputs, _monitor, token, _executor, _scripted, _collector = _inputs(
            [ModelTurn(content="never reached")], executor
        )
        token.cancel()
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(runtime_class().run(inputs))


def test_the_interrupt_lifts_when_the_approval_fact_clears():
    """The registry's approval facts are read LIVE at graph build: the
    paused run re-enters with the registry REBUILT without the fact (the
    orchestrator's resume clears it when the operator approves) and the
    same model turns now complete — the tool runs, the run answers. The
    run machinery is FRESH (the paused run's terminal cancelled its
    token), so this pins the re-entry composition the resume rides: a new
    governed run whose graph carries no interrupt for the cleared fact —
    no checkpointer, no graph-state carry. The orchestrator's resume path
    (the carry, the pending-call keys) is owned by its own suite."""
    executor = _EchoExecutor()
    turns = [
        ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="echo", arguments={"text": "hi"}),)),
        ModelTurn(content="done, the echo said hi"),
    ]
    inputs, _monitor, _token, _executor, _scripted, _collector = _inputs(turns, executor, approval=True)
    paused = asyncio.run(DeepAgentsLoop().run(inputs))
    assert paused.outcome == "paused"
    assert executor.calls == []

    # The resume: the approval fact consumed → the registry rebuilt without
    # it, and the dispatcher rebuilt around it (the orchestrator's resume
    # does exactly this before re-running the port). The run machinery is
    # FRESH: the paused run's terminal cancelled its token — a resume is a
    # new governed run that owns its own token and budget monitor.
    resumed_registry = _registry(executor, approval=False)
    resumed_monitor = RunBudgetMonitor(budget=run_budget())
    resumed_token = CancellationToken()
    resumed_inputs = dataclasses.replace(
        inputs,
        tools=resumed_registry.definitions(),
        # A FRESH script: a resumed run replays the conversation from the
        # question — the model re-issues the tool call on the new graph.
        model=BoundedModelClient(ScriptedLoopModel(turns), resumed_monitor),
        dispatcher=ToolDispatcher(
            registry=resumed_registry,
            monitor=resumed_monitor,
            token=resumed_token,
            emitter=inputs.emitter,
        ),
        monitor=resumed_monitor,
        token=resumed_token,
    )
    resumed = asyncio.run(DeepAgentsLoop().run(resumed_inputs))
    assert resumed.outcome == "answered"
    assert resumed.final_text == "done, the echo said hi"
    assert executor.calls == [{"text": "hi"}]


def test_the_model_sees_the_declared_set_only():
    """deep-agents binds its own harness surface (the virtual filesystem,
    the task subagent) beside the caller's tools — the bind_tools filter
    cuts everything but the DECLARED set, so the harness's surface never
    reaches the prompt and can never be asked for (the ungoverned
    delegation cut, pinned at the one seam that would leak it)."""
    executor = _EchoExecutor()
    inputs, _monitor, _token, _executor, scripted, _collector = _inputs([ModelTurn(content="ok")], executor)
    asyncio.run(DeepAgentsLoop().run(inputs))
    seen = scripted.requests[0]["tool_definitions"]
    assert [tool["function"]["name"] for tool in seen] == ["echo"]


def test_a_cancellation_mid_flight_survives_the_harness_fan_out():
    """The ``_Cancelled`` carriage's stated reason, driven: the
    CancelledError arrives DURING the model call, inside the harness's
    execution — langchain-core's gather-with-``return_exceptions`` error
    fan-out reads ``.generations`` on every non-Exception result, so a
    bare CancelledError (a BaseException) crashes that reader and the
    cancellation is swallowed. The carriage rides the normal Exception
    path; the port boundary re-raises the true cancellation."""
    executor = _EchoExecutor()
    inputs, monitor, _token, _executor, _scripted, _collector = _inputs([ModelTurn(content="never")], executor)
    inputs = dataclasses.replace(inputs, model=BoundedModelClient(_MidFlightCancelModel(), monitor))
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(DeepAgentsLoop().run(inputs))


def test_a_foreign_system_message_never_reaches_the_model():
    """The ``_own_systems`` filter's cut side — the tripwire for the
    version-bump insurance: harness-injected system content is removed at
    the model path, the core's own instruction rides through."""
    executor = _EchoExecutor()
    inputs, _monitor, _token, _executor, scripted, _collector = _inputs([ModelTurn(content="ok")], executor)
    bounded = _CoreBoundedChatModel(inputs)
    messages = [
        SystemMessage(content="harness-injected instructions"),
        SystemMessage(content=INSTRUCTION),
        HumanMessage(content=QUESTION),
    ]
    asyncio.run(bounded._gated_generate(messages))
    seen = scripted.requests[0]["messages"]
    assert [message["role"] for message in seen] == ["system", "user"]
    assert seen[0]["content"] == INSTRUCTION
    assert seen[-1]["content"] == QUESTION


def test_a_harness_surface_call_ends_the_run_like_an_unregistered_name():
    """The harness registers its OWN tools (the task subagent, the
    filesystem suite) even though the ``bind_tools`` filter keeps them
    off the prompt — the prompt-side cut alone does not stop execution.
    A model emitting such a name is refused at the model path with
    ``UnregisteredToolError``, the ONE refusal that is never tool data
    (the port contract C1, the reference dispatcher's own): the run
    ends the way the reference loop's dispatcher ends it. Measured on
    this stack: without the refusal, a ``task`` call launched a
    general-purpose sub-graph — extra model calls, zero core events,
    zero tool-call budget claim."""
    executor = _EchoExecutor()
    turns = [
        ModelTurn(
            tool_calls=(
                ToolCallRequest(
                    call_id="t1",
                    name="task",
                    arguments={"description": "do harness work", "subagent_type": "general-purpose"},
                ),
            )
        ),
    ]
    inputs, monitor, _token, _executor, _scripted, collector = _inputs(turns, executor)
    with pytest.raises(UnregisteredToolError):
        asyncio.run(DeepAgentsLoop().run(inputs))
    assert monitor.model_calls == 1  # the refusal rode the one scripted turn
    assert not [
        event for event in collector if event.kind in (EventKind.TOOL_CALL_STARTED, EventKind.TOOL_CALL_FINISHED)
    ]
    assert executor.calls == []


def test_concurrent_tool_calls_dispatch_one_at_a_time():
    """The ToolNode gathers a turn's tool calls CONCURRENTLY; the audit
    pairing is sequential: one dispatch at a time — a started event is
    always followed by ITS finished (and the evidence recorded) before
    the next dispatch opens, the wire contract the reference loop's
    sequential dispatch pairs. The executor yields mid-dispatch, so an
    unserialized fan-out interleaves the pairs."""
    executor = _EchoExecutor()
    turns = [
        ModelTurn(
            tool_calls=(
                ToolCallRequest(call_id="c1", name="echo", arguments={"text": "one"}),
                ToolCallRequest(call_id="c2", name="echo", arguments={"text": "two"}),
            )
        ),
        ModelTurn(content="both echoes done"),
    ]
    inputs, monitor, _token, _executor, _scripted, collector = _inputs(turns, executor)
    result = asyncio.run(DeepAgentsLoop().run(inputs))
    assert result.outcome == "answered"
    assert executor.calls in ([{"text": "one"}, {"text": "two"}], [{"text": "two"}, {"text": "one"}])
    pairs = [
        event.kind for event in collector if event.kind in (EventKind.TOOL_CALL_STARTED, EventKind.TOOL_CALL_FINISHED)
    ]
    assert pairs == [
        EventKind.TOOL_CALL_STARTED,
        EventKind.TOOL_CALL_FINISHED,
        EventKind.TOOL_CALL_STARTED,
        EventKind.TOOL_CALL_FINISHED,
    ]
    assert monitor.evidence_bytes > 0


def test_the_model_s_arguments_reach_the_dispatcher_verbatim():
    """The args schema ADMITS what it did not declare (``extra="allow"``):
    a model argument outside the declared properties is NOT dropped at
    the schema — a bare executor receives the call VERBATIM, and a
    contract-backed tool's validation (``extra="forbid"``) then answers
    ``invalid_arguments`` as tool data, the reference behavior (the
    contract suite's C-cases drive that mapping over this runtime too).
    Pydantic's default (``extra="ignore"``) would silently drop the
    argument here: the executor would run a cleaned-up call the model
    never wrote."""
    executor = _EchoExecutor()
    turns = [
        ModelTurn(tool_calls=(ToolCallRequest(call_id="c1", name="echo", arguments={"text": "hi", "bogus": 1}),)),
        ModelTurn(content="the argument rode through"),
    ]
    inputs, _monitor, _token, executor, _scripted, _collector = _inputs(turns, executor)
    result = asyncio.run(DeepAgentsLoop().run(inputs))
    assert result.outcome == "answered"
    assert executor.calls == [{"text": "hi", "bogus": 1}]


def test_the_resume_path_runs_over_this_driver():
    """The orchestrator's resumed segment over the deep-agents driver,
    driven through the REAL ``SimpleResumeRuntime``: the pre-step
    dispatches the approved call through the resumed registry (the
    audit pair, the evidence bytes), then the wrapped loop answers from
    the settled result as prior context — the resume shape the pause
    story promises, not a hand-built composition."""
    executor = _EchoExecutor()
    turns = [ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="echo", arguments={"text": "hi"}),))]
    paused_inputs, _monitor, _token, _executor, _scripted, _collector = _inputs(turns, executor, approval=True)
    paused = asyncio.run(DeepAgentsLoop().run(paused_inputs))
    assert paused.outcome == "paused"

    pending = PendingCall(
        tool="echo",
        arguments={"text": "hi"},
        kind="approval",
        label="Echo the text",
        argument_summary="text=hi",
        risk="write",
        idempotency_key="k" * 32,
    )
    continuation = Continuation(
        version=1,
        pipeline="simple",
        step_index=0,
        pending_calls=(pending,),
        step_outputs=(),
        user_id="u-1",
        run_id="run-1",
        minted_at=1000.0,
        lifetime_s=86400,
    )
    # The resumed machinery is FRESH (the paused run's terminal cancelled
    # its token) and the registry carries the approval fact NO MORE.
    resumed_monitor = RunBudgetMonitor(budget=run_budget())
    resumed_token = CancellationToken()
    resumed_registry = _registry(executor, approval=False)
    resumed_inputs = dataclasses.replace(
        paused_inputs,
        turns=(),
        model=BoundedModelClient(ScriptedLoopModel([ModelTurn(content="settled: the echo said hi")]), resumed_monitor),
        dispatcher=ToolDispatcher(
            registry=resumed_registry,
            monitor=resumed_monitor,
            token=resumed_token,
            emitter=paused_inputs.emitter,
        ),
        monitor=resumed_monitor,
        token=resumed_token,
    )
    resumed = SimpleResumeRuntime(continuation, (PauseDecision(call_index=0, approve=True),), DeepAgentsLoop())
    result = asyncio.run(resumed.run(resumed_inputs))
    assert result.outcome == "answered"
    assert result.final_text == "settled: the echo said hi"
    assert executor.calls == [{"text": "hi"}]  # the pre-step dispatched the approved call
    assert resumed_monitor.evidence_bytes > 0


def test_a_cancellation_during_the_sync_graph_build_ends_the_run_promptly(monkeypatch):
    """The disconnect's cancellation can arrive while the adapter is
    inside its SYNCHRONOUS graph build — create_deep_agent's import and
    compile stretch, measured on the venue at fifteen seconds on a cold
    process (the #2356 zombie: the admission slot held the whole
    stretch). Sync code never yields to the event loop, so a build run
    ON the loop makes the cancellation wait out the entire build. The
    build must run OFF the loop: a cancellation delivered mid-build ends
    the run task at once, and the abandoned thread's result is never
    consumed."""
    recorder: dict = {}

    def _slow_build(**_kwargs):
        recorder["build_started"] = True
        time.sleep(2)  # the sync stretch, un-yielding
        recorder["build_finished"] = True
        raise AssertionError("the build result is never consumed past a cancellation")

    monkeypatch.setattr("agent.runtimes.deep_agents.create_deep_agent", _slow_build)

    executor = _EchoExecutor()
    inputs, _monitor, _token, _executor, _scripted, _collector = _inputs([ModelTurn(content="x")], executor)

    async def scenario():
        loop = asyncio.get_running_loop()
        run_task = asyncio.ensure_future(DeepAgentsLoop().run(inputs))
        while "build_started" not in recorder:
            await asyncio.sleep(0.01)
        cancel_at = loop.time()
        run_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await run_task
        unwind = loop.time() - cancel_at
        # The run did not wait out the build: bounded well under the
        # sleeper's three seconds.
        assert unwind < 0.8, f"the cancellation waited {unwind:.2f}s on the sync build"
        # The abandonment pin: the build was still mid-flight when the
        # run task died (its sleeper runs three seconds; the run died
        # bounded under two).
        assert recorder.get("build_finished") is None

    asyncio.run(scenario())
