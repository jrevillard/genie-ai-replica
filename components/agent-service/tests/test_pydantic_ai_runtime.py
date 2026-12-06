# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pydantic-ai runtime's smoke: the three paths the port demands
(answered / dispatched tool / paused approval) driven through the SAME core
machinery the reference loop uses — the scripted model double, a real
registry + dispatcher, a real budget monitor.

Ported from the S7 spike (``spike/s7/test_pydantic_ai_driver_smoke.py``);
the proof now belongs to the component, next to the runtime it pins.
"""

import asyncio
import dataclasses
import time

import pytest
from conftest import ScriptedLoopModel, run_budget

from agent.budget import RunBudgetMonitor
from agent.cancellation import CancellationToken
from agent.dispatcher import ToolDispatcher
from agent.events import EventEmitter
from agent.loop import AgentLoop
from agent.registry import ApprovalRequired, ToolDefinition, ToolRegistry, UnregisteredToolError
from agent.runtime import (
    BoundedModelClient,
    RunInputs,
)
from agent.runtimes.pydantic_ai import PydanticAiLoop
from capabilities.model import ModelTurn, ToolCallRequest


class _EchoExecutor:
    """The registered tool's executor — records the call, or pauses."""

    def __init__(self, pause: bool = False):
        self.calls: list[ToolCallRequest] = []
        self._pause = pause

    async def __call__(self, arguments: dict):
        self.calls.append(dict(arguments))
        if self._pause:
            raise ApprovalRequired(
                name="echo",
                arguments=dict(arguments),
                kind="write",
            )
        return {"echoed": arguments.get("text", "")}


def _registry(executor):
    registry = ToolRegistry()
    registry.register(
        ToolDefinition(
            name="echo",
            description="echo the text back",
            parameters={"type": "object", "properties": {"text": {"type": "string"}}},
        ),
        executor,
    )
    return registry


QUESTION = "what does the corpus say?"
INSTRUCTION = "answer from the corpus only"


def _inputs(model_turns, executor):
    monitor = RunBudgetMonitor(budget=run_budget())
    token = CancellationToken()
    collector: list = []
    emitter = EventEmitter(run_id="run-1", sink=collector.append)
    registry = _registry(executor)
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
    )


def test_non_object_tool_arguments_are_refused_before_the_dispatch():
    """Valid JSON that is not an OBJECT — `"[1, 2]"`, `null` — parses
    cleanly and must not reach the dispatcher: the dispatcher would
    announce the call, claim its tool-call budget, and then crash
    converting non-dict arguments (probe-verified), leaving an orphan
    started event on the wire. The object check IS the boundary; this test
    feeds the contract-violating turn a broken model client could emit
    (ToolCallRequest.arguments carries a raw string, which the pydantic-ai
    translation passes through verbatim)."""
    executor = _EchoExecutor()
    inputs, _monitor, _token, _executor, _scripted = _inputs(
        [ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="echo", arguments="[1, 2]"),))],
        executor,
    )
    result = asyncio.run(PydanticAiLoop().run(inputs))
    assert result.outcome == "error"
    assert "not a JSON object" in (result.error or "")
    # Nothing was announced: no dispatch, no executor call.
    assert executor.calls == []


def test_a_hallucinated_tool_name_is_refused_at_the_port_boundary():
    """The port owns the refusal of an unregistered name.

    pydantic-ai's toolset carries the REGISTERED tools only, so a name the
    model hallucinates never reaches the adapter: the harness answers the
    model with a retryable tool result — a message the model could talk its
    way past (only the budget would end it). The driver maps that back to
    the core's own exception at the boundary, BEFORE the model sees it: the
    run ends with the refusal, no tool result answers the model, and the
    tool never ran."""
    executor = _EchoExecutor()
    inputs, _monitor, _token, _executor, scripted = _inputs(
        [ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="task", arguments={}),))],
        executor,
    )
    with pytest.raises(UnregisteredToolError):
        asyncio.run(PydanticAiLoop().run(inputs))
    # The model was asked ONCE: the refusal never became a message the
    # model could answer around.
    assert len(scripted.requests) == 1
    assert executor.calls == []


def test_the_runtime_id_is_the_one_the_registry_serves():
    """The runtime's identity rides the execution-version record — it must be
    the id the deployment selects the runtime by."""
    assert PydanticAiLoop.runtime_id == "pydantic-ai"


def test_the_question_rides_alongside_the_prior_turns():
    """The reference loop inserts the turns between the system instruction
    and the question — the adapter must carry BOTH (a harness that drops
    the question answers a different run)."""
    executor = _EchoExecutor()
    scripted_turns = [
        {"role": "user", "content": "earlier question"},
        {"role": "assistant", "content": "earlier answer"},
    ]
    inputs, _monitor, _token, _executor, scripted = _inputs([ModelTurn(content="the new answer")], executor)
    inputs = dataclasses.replace(inputs, turns=tuple(scripted_turns))
    result = asyncio.run(PydanticAiLoop().run(inputs))
    assert result.outcome == "answered"
    first_roles = [m["role"] for m in scripted.requests[0]["messages"]]
    assert first_roles == ["system", "user", "assistant", "user"]
    assert scripted.requests[0]["messages"][-1]["content"] == QUESTION


def test_tool_call_with_accompanying_text_keeps_the_text():
    """A model turn that drafts text AND asks for a tool keeps the text on
    the assistant envelope — the reference loop's shape."""
    executor = _EchoExecutor()
    inputs, _monitor, _token, _executor, scripted = _inputs(
        [
            ModelTurn(
                content="thinking out loud",
                tool_calls=(ToolCallRequest(call_id="call-1", name="echo", arguments={"text": "hi"}),),
            ),
            ModelTurn(content="done"),
        ],
        executor,
    )
    result = asyncio.run(PydanticAiLoop().run(inputs))
    assert result.outcome == "answered"
    assistant = [m for m in scripted.requests[1]["messages"] if m.get("role") == "assistant"][0]
    assert assistant["content"] == "thinking out loud"
    assert assistant["tool_calls"][0]["function"]["name"] == "echo"


def test_an_empty_final_text_is_the_honest_error_not_a_crash():
    """A model that answers with nothing is a protocol anomaly — the honest
    ERROR record, never an untranslatable-message ValueError out of the
    port. Mutation-audited: the INHERITED `_answered` guard is the last
    catcher (all three adapter layers emit the same honest record); this
    pin documents the path, it is not the independent guard — the core's
    own loop suite owns that guard."""
    executor = _EchoExecutor()
    inputs, _monitor, _token, _executor, _scripted = _inputs([ModelTurn(content="")], executor)
    result = asyncio.run(PydanticAiLoop().run(inputs))
    assert result.outcome == "error"


def test_answered_path_over_pydantic_ai():
    executor = _EchoExecutor()
    inputs, monitor, _token, executor, _scripted = _inputs([ModelTurn(content="the corpus says the thing")], executor)
    result = asyncio.run(PydanticAiLoop().run(inputs))
    assert result.outcome == "answered"
    assert result.final_text == "the corpus says the thing"
    assert monitor.model_calls == 1
    assert executor.calls == []


def test_tool_call_dispatches_through_the_core_dispatcher():
    executor = _EchoExecutor()
    inputs, monitor, _token, executor, scripted = _inputs(
        [
            ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="echo", arguments={"text": "hi"}),)),
            ModelTurn(content="done, the echo said hi"),
        ],
        executor,
    )
    result = asyncio.run(PydanticAiLoop().run(inputs))
    assert result.outcome == "answered"
    assert result.final_text == "done, the echo said hi"
    # The tool ran through the CORE's dispatcher: the executor ran, the
    # budget counted it, the evidence recorded the serialized bytes.
    assert executor.calls == [{"text": "hi"}]
    assert monitor.tool_calls == 1
    # The evidence is the dispatcher's own ONE serialization — its byte size
    # equals the tool message the model receives (the loop's invariant).
    assert monitor.evidence_bytes > 0
    tool_message = [message for message in scripted.requests[1]["messages"] if message.get("role") == "tool"][0]
    assert monitor.evidence_bytes == len(tool_message["content"].encode("utf-8"))


def test_approval_interception_pauses_with_the_reference_record():
    executor = _EchoExecutor(pause=True)
    inputs, _monitor, token, executor, _scripted = _inputs(
        [
            ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="echo", arguments={"text": "hi"}),)),
            ModelTurn(content="never reached"),
        ],
        executor,
    )
    result = asyncio.run(PydanticAiLoop().run(inputs))
    assert result.outcome == "paused"
    assert result.paused is not None
    assert result.paused.name == "echo"
    assert result.pending_calls == (("echo", {"text": "hi"}),)
    with pytest.raises(asyncio.CancelledError):
        token.raise_if_cancelled()


def test_cancellation_parity_with_the_reference_loop():
    """A token cancelled before the run: the adapter propagates the SAME
    cancellation the reference loop does (raise_if_cancelled is the
    pre-dispatch check — its removal makes this diverge)."""
    for runtime_class in (AgentLoop, PydanticAiLoop):
        executor = _EchoExecutor()
        inputs, _monitor, token, _executor, _scripted = _inputs([ModelTurn(content="never reached")], executor)
        token.cancel()
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(runtime_class().run(inputs))


def test_a_cancellation_during_the_agent_build_ends_the_run_promptly(monkeypatch):
    """The disconnect's cancellation can arrive inside the adapter's
    SYNCHRONOUS Agent construction — pydantic validation over the tool
    schemas and the model wrapper. On the loop, that stretch parks the
    run task past every cancellation request (the #2356 venue zombie:
    the admission slot held the whole stretch); in a thread, the await
    is cancellable and the abandoned build's object is discarded."""
    recorder: dict = {}

    def _slow_build(*_args, **_kwargs):
        recorder["build_started"] = True
        time.sleep(2)  # the sync stretch, un-yielding
        recorder["build_finished"] = True
        raise AssertionError("the build result is never consumed past a cancellation")

    monkeypatch.setattr("agent.runtimes.pydantic_ai.Agent", _slow_build)

    executor = _EchoExecutor()
    inputs, _monitor, _token, _executor, _scripted = _inputs([ModelTurn(content="x")], executor)

    async def scenario():
        loop = asyncio.get_running_loop()
        run_task = asyncio.ensure_future(PydanticAiLoop().run(inputs))
        while "build_started" not in recorder:
            await asyncio.sleep(0.01)
        cancel_at = loop.time()
        run_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await run_task
        unwind = loop.time() - cancel_at
        assert unwind < 0.8, f"the cancellation waited {unwind:.2f}s on the sync build"
        # The abandonment pin: the build was still mid-flight when the
        # run task died (its sleeper runs three seconds; the run died
        # bounded under two).
        assert recorder.get("build_finished") is None

    asyncio.run(scenario())
