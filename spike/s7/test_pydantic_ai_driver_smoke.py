# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pydantic-ai adapter's smoke: the three paths the port demands
(answered / dispatched tool / paused approval) driven through the SAME core
machinery the reference loop uses — the scripted model double, a real
registry + dispatcher, a real budget monitor. Spike-only (branch-local)."""

import asyncio
import json
import sys
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parents[2] / "components" / "agent-service"
for entry in (str(SERVICE_ROOT), str(SERVICE_ROOT / "tests")):
    if entry not in sys.path:
        sys.path.insert(0, entry)

import pydantic_ai_driver  # noqa: E402
from agent.budget import RunBudgetMonitor  # noqa: E402
from agent.cancellation import CancellationToken  # noqa: E402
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
            dispatcher=__import__("agent.dispatcher", fromlist=["ToolDispatcher"]).ToolDispatcher(
                registry=registry, monitor=monitor, token=token, emitter=emitter
            ),
            monitor=monitor,
            token=token,
            emitter=emitter,
        ),
        monitor,
        token,
        executor,
        scripted,
    )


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
    import pytest as _pytest
    with _pytest.raises(BaseException):
        token.raise_if_cancelled()
