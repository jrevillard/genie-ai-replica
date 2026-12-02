# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The deep-agents adapter's smoke: the paths the port demands (answered /
dispatched tool / paused approval) driven through the SAME core machinery
the reference loop uses. Spike-only (branch-local).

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
import sys
from pathlib import Path

import pytest

SERVICE_ROOT = Path(__file__).resolve().parents[2] / "components" / "agent-service"
for entry in (str(SERVICE_ROOT), str(SERVICE_ROOT / "tests")):
    if entry not in sys.path:
        sys.path.insert(0, entry)

import deep_agents_driver  # noqa: E402
from conftest import ScriptedLoopModel, run_budget  # noqa: E402

from agent.budget import RunBudgetMonitor  # noqa: E402
from agent.cancellation import CancellationToken  # noqa: E402
from agent.dispatcher import ToolDispatcher  # noqa: E402
from agent.events import EventEmitter  # noqa: E402
from agent.loop import AgentLoop  # noqa: E402
from agent.registry import ToolDefinition, ToolRegistry  # noqa: E402
from agent.runtime import BoundedModelClient, RunInputs  # noqa: E402
from capabilities.model import ModelTurn, ToolCallRequest  # noqa: E402


class _EchoExecutor:
    """The registered tool's executor — records the call."""

    def __init__(self):
        self.calls: list[ToolCallRequest] = []

    async def __call__(self, arguments: dict):
        self.calls.append(dict(arguments))
        return {"echoed": arguments.get("text", "")}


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
    )


def test_the_question_rides_alongside_the_prior_turns():
    executor = _EchoExecutor()
    scripted_turns = [
        {"role": "user", "content": "earlier question"},
        {"role": "assistant", "content": "earlier answer"},
    ]
    inputs, _monitor, _token, _executor, scripted = _inputs([ModelTurn(content="the new answer")], executor)
    inputs = dataclasses.replace(inputs, turns=tuple(scripted_turns))
    result = asyncio.run(deep_agents_driver.DeepAgentsLoop().run(inputs))
    assert result.outcome == "answered"
    first_roles = [m["role"] for m in scripted.requests[0]["messages"]]
    assert first_roles == ["system", "user", "assistant", "user"]
    assert scripted.requests[0]["messages"][-1]["content"] == QUESTION


def test_an_empty_final_text_is_the_honest_error_not_a_crash():
    """Checklist parity with the pydantic smoke. Mutation-audited: the
    INHERITED `_answered` guard is the last catcher (all three adapter
    layers — boundary raise, run-level check, inherited guard — emit the
    same honest record); this pin documents the path, it is not the
    independent guard — the core's own loop suite owns that guard."""
    executor = _EchoExecutor()
    inputs, _monitor, _token, _executor, _scripted = _inputs([ModelTurn(content="")], executor)
    result = asyncio.run(deep_agents_driver.DeepAgentsLoop().run(inputs))
    assert result.outcome == "error"


def test_answered_path_over_deep_agents():
    executor = _EchoExecutor()
    inputs, monitor, _token, executor, _scripted = _inputs([ModelTurn(content="the corpus says the thing")], executor)
    result = asyncio.run(deep_agents_driver.DeepAgentsLoop().run(inputs))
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
    result = asyncio.run(deep_agents_driver.DeepAgentsLoop().run(inputs))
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
    inputs, _monitor, token, executor, _scripted = _inputs(
        [
            ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="echo", arguments={"text": "hi"}),)),
            ModelTurn(content="never reached"),
        ],
        executor,
        approval=True,
    )
    result = asyncio.run(deep_agents_driver.DeepAgentsLoop().run(inputs))
    assert result.outcome == "paused"
    assert result.paused is not None
    assert result.paused.name == "echo"
    assert result.pending_calls == (("echo", {"text": "hi"}),)
    assert executor.calls == []  # the graph stopped BEFORE the tool ran
    with pytest.raises(asyncio.CancelledError):
        token.raise_if_cancelled()


def test_cancellation_parity_with_the_reference_loop():
    for runtime_class in (AgentLoop, deep_agents_driver.DeepAgentsLoop):
        executor = _EchoExecutor()
        inputs, _monitor, token, _executor, _scripted = _inputs([ModelTurn(content="never reached")], executor)
        token.cancel()
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(runtime_class().run(inputs))
