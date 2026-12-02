# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pydantic-ai adapter's smoke: the three paths the port demands
(answered / dispatched tool / paused approval) driven through the SAME core
machinery the reference loop uses — the scripted model double, a real
registry + dispatcher, a real budget monitor. Spike-only (branch-local)."""

import asyncio
import sys
from pathlib import Path

import pytest

SERVICE_ROOT = Path(__file__).resolve().parents[2] / "components" / "agent-service"
for entry in (str(SERVICE_ROOT), str(SERVICE_ROOT / "tests")):
    if entry not in sys.path:
        sys.path.insert(0, entry)

import pydantic_ai_driver  # noqa: E402
from agent.budget import RunBudgetMonitor  # noqa: E402
from agent.loop import AgentLoop  # noqa: E402
from agent.cancellation import CancellationToken  # noqa: E402
from agent.dispatcher import ToolDispatcher  # noqa: E402
from agent.events import EventEmitter  # noqa: E402
from agent.registry import ApprovalRequired, ToolRegistry  # noqa: E402
from agent.runtime import RunInputs  # noqa: E402
from agent.runtime import BoundedModelClient  # noqa: E402
from capabilities.model import ModelTurn, ToolCallRequest  # noqa: E402
from conftest import ScriptedLoopModel, run_budget  # noqa: E402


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
    from agent.registry import ToolDefinition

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


def test_the_question_rides_alongside_the_prior_turns():
    """The reference loop inserts the turns between the system instruction
    and the question — the adapter must carry BOTH (a harness that drops
    the question answers a different run)."""
    executor = _EchoExecutor()
    scripted_turns = [
        {"role": "user", "content": "earlier question"},
        {"role": "assistant", "content": "earlier answer"},
    ]
    inputs, _monitor, _token, _executor, scripted = _inputs(
        [ModelTurn(content="the new answer")], executor
    )
    inputs = RunInputs(
        question=inputs.question,
        instruction=inputs.instruction,
        tools=inputs.tools,
        model=inputs.model,
        dispatcher=inputs.dispatcher,
        monitor=inputs.monitor,
        token=inputs.token,
        emitter=inputs.emitter,
        turns=tuple(scripted_turns),
    )
    result = asyncio.run(pydantic_ai_driver.PydanticAiLoop().run(inputs))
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
    result = asyncio.run(pydantic_ai_driver.PydanticAiLoop().run(inputs))
    assert result.outcome == "answered"
    assistant = [
        m for m in scripted.requests[1]["messages"] if m.get("role") == "assistant"
    ][0]
    assert assistant["content"] == "thinking out loud"
    assert assistant["tool_calls"][0]["function"]["name"] == "echo"


def test_an_empty_final_text_is_the_honest_error_not_a_crash():
    """A model that answers with nothing is a protocol anomaly — the honest
    ERROR record, never an untranslatable-message ValueError out of the
    port."""
    executor = _EchoExecutor()
    inputs, _monitor, _token, _executor, _scripted = _inputs(
        [ModelTurn(content="")], executor
    )
    result = asyncio.run(pydantic_ai_driver.PydanticAiLoop().run(inputs))
    assert result.outcome == "error"


def test_answered_path_over_pydantic_ai():
    executor = _EchoExecutor()
    inputs, monitor, _token, executor, _scripted = _inputs(
        [ModelTurn(content="the corpus says the thing")], executor
    )
    result = asyncio.run(pydantic_ai_driver.PydanticAiLoop().run(inputs))
    assert result.outcome == "answered"
    assert result.final_text == "the corpus says the thing"
    assert monitor.model_calls == 1
    assert executor.calls == []


def test_tool_call_dispatches_through_the_core_dispatcher():
    executor = _EchoExecutor()
    inputs, monitor, _token, executor, scripted = _inputs(
        [
            ModelTurn(
                tool_calls=(
                    ToolCallRequest(call_id="call-1", name="echo", arguments={"text": "hi"}),
                )
            ),
            ModelTurn(content="done, the echo said hi"),
        ],
        executor,
    )
    result = asyncio.run(pydantic_ai_driver.PydanticAiLoop().run(inputs))
    assert result.outcome == "answered"
    assert result.final_text == "done, the echo said hi"
    # The tool ran through the CORE's dispatcher: the executor ran, the
    # budget counted it, the evidence recorded the serialized bytes.
    assert executor.calls == [{"text": "hi"}]
    assert monitor.tool_calls == 1
    # The evidence is the dispatcher's own ONE serialization — its byte size
    # equals the tool message the model receives (the loop's invariant).
    assert monitor.evidence_bytes > 0
    tool_message = [
        message
        for message in scripted.requests[1]["messages"]
        if message.get("role") == "tool"
    ][0]
    assert monitor.evidence_bytes == len(tool_message["content"].encode("utf-8"))


def test_approval_interception_pauses_with_the_reference_record():
    executor = _EchoExecutor(pause=True)
    inputs, _monitor, token, executor, _scripted = _inputs(
        [
            ModelTurn(
                tool_calls=(
                    ToolCallRequest(call_id="call-1", name="echo", arguments={"text": "hi"}),
                )
            ),
            ModelTurn(content="never reached"),
        ],
        executor,
    )
    result = asyncio.run(pydantic_ai_driver.PydanticAiLoop().run(inputs))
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
    for runtime_class in (AgentLoop, pydantic_ai_driver.PydanticAiLoop):
        executor = _EchoExecutor()
        inputs, _monitor, token, _executor, _scripted = _inputs(
            [ModelTurn(content="never reached")], executor
        )
        token.cancel()
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(runtime_class().run(inputs))
