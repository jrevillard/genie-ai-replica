# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The deep-agents (LangChain/LangGraph) harness behind the runtime port —
the S7 spike adapter.

SPIKE-ONLY: this module lives on the spike branch and never merges. The
checklist it must satisfy (and the measured API facts behind every choice)
lives in ``spike/s7/SPIKE-PLAN.md``.

The shape mirrors ``pydantic_ai_driver``: the harness reaches the model
ONLY through the ``_agenerate`` implementation below, so the budget gates,
the cancellation token, the bounded client and the tracing span keep their
single home. Unlike pydantic-ai, deep-agents EXECUTES tools itself (its
ToolNode) — the adapter hands it callables that route through the core's
``dispatch_measured``, so the dispatcher's measurement, budget and event
emission stay the one execution path. The approval pause rides deep-agents'
own ``interrupt_on``: the registry's approval facts are static per tool
name, so the adapter declares interrupts for exactly the tools the
registry would pause, and translates the graph's ``__interrupt__`` into
the same paused record the reference loop builds — the runtime emits
NOTHING in both cases.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import StructuredTool
from pydantic import PrivateAttr, create_model

import tracing  # the core's tracing facade — the loop imports it the same way
from agent.cancellation import run_cancellable
from agent.dispatcher import dispatch_measured
from agent.loop import AgentLoop
from agent.registry import ApprovalRequired
from agent.runtime import OUTCOME_ERROR, RunInputs
from capabilities.model import ModelTurn, ToolCallRequest


class _Cancelled(Exception):
    """CancelledError in a carrying exception. langchain-core's agenerate
    path gathers with ``return_exceptions=True`` and its error fan-out
    reads ``.generations`` on every non-Exception result — a bare
    CancelledError (a BaseException) crashes that fan-out with an
    AttributeError, swallowing the cancellation. This subclass rides the
    normal error path instead; the adapter re-raises the true
    cancellation at the port boundary."""


class _CoreBoundedChatModel(BaseChatModel):
    """LangChain's chat-model protocol over the core's bounded client.

    Every budget gate the reference loop runs before its model call runs
    here — deep-agents cannot reach the model except through this
    implementation, so the gates cannot be bypassed. The span and its
    counters are the loop's own, verbatim.
    """

    _inputs: RunInputs = PrivateAttr()
    _declared: frozenset = PrivateAttr(default_factory=frozenset)
    _own_systems: frozenset = PrivateAttr(default_factory=frozenset)
    _core_tools: list = PrivateAttr(default_factory=list)
    # The ToolNode hands the tool wrapper the parsed arguments only — the
    # call id rides the AIMessage this model emitted, stashed here so the
    # dispatch reports the model's own id (single-lane in the spike; a
    # parallel-call channel is landing-time work).
    _pending_calls: dict = PrivateAttr(default_factory=dict)

    def __init__(self, inputs: RunInputs, **kwargs: Any):
        super().__init__(**kwargs)
        self._inputs = inputs
        self._declared = frozenset(tool["function"]["name"] for tool in inputs.tools)
        # The system messages THIS run posed — deep-agents adds its own
        # harness instructions alongside them; the model sees the core's
        # prompt only (the harness's additions are cut at this seam, the
        # same principle the bind_tools filter applies to its tools).
        self._own_systems = frozenset(filter(None, (inputs.instruction, inputs.memory_block)))

    @property
    def _llm_type(self) -> str:
        return "core-bounded-client"

    def bind_tools(self, tools, **kwargs):
        # deep-agents binds its OWN harness surface (the virtual filesystem,
        # the task subagent) alongside the caller's tools. The model sees
        # the DECLARED tool set only — the harness's extra surface never
        # reaches the prompt, so it can never be asked for.
        self._core_tools = [
            {
                "type": "function",
                "function": {
                    "name": tool.name,
                    "description": tool.description or "",
                    "parameters": tool.args_schema.model_json_schema()
                    if getattr(tool, "args_schema", None) is not None
                    else {"type": "object", "properties": {}},
                },
            }
            for tool in tools
            if tool.name in self._declared
        ]
        return self

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        # The service drives the harness through ``ainvoke`` only — the
        # sync path stays unimplemented rather than carrying a second
        # (untested) gate ordering.
        raise NotImplementedError("the runtime port drives the model asynchronously")

    async def _agenerate(self, messages, stop=None, run_manager=None, **kwargs):
        try:
            return await self._gated_generate(messages)
        except asyncio.CancelledError as cancelled:
            raise _Cancelled() from cancelled

    async def _gated_generate(self, messages):
        inputs = self._inputs
        # The budget checks precede the span: a refused dispatch opens no
        # span — the model_call span covers DISPATCHED calls only.
        inputs.monitor.begin_step()
        inputs.token.raise_if_cancelled()
        inputs.monitor.check_tokens()
        inputs.monitor.take_model_call()

        core_messages: list[dict] = [
            _to_core_message(message)
            for message in messages
            if not (isinstance(message, SystemMessage) and message.content not in self._own_systems)
        ]
        tools = tuple(self._core_tools)
        with tracing.with_span("agent.model_call", attributes={"step": inputs.monitor.steps}) as span:
            turn = await run_cancellable(inputs.token, inputs.model.complete(core_messages, tools))
            # The loop's OWN counters helper — one home for the
            # counters-only span invariant (a copy here would drift).
            AgentLoop._model_span_counters(span, turn)
        inputs.monitor.record_usage(turn.prompt_tokens, turn.completion_tokens)
        if not turn.tool_calls and not (isinstance(turn.content, str) and turn.content.strip()):
            # The protocol anomaly AT the model-path boundary — LangGraph
            # would keep prompting a turn with neither calls nor text
            # until its recursion limit; the typed message travels raw
            # (probed: it propagates unwrapped) and the run ends on the
            # honest ERROR record.
            raise ValueError("the model returned neither a tool call nor a final text")
        self._pending_calls = {call.name: call.call_id for call in turn.tool_calls}
        message = AIMessage(content=turn.content or "")
        if turn.tool_calls:
            message.tool_calls = [
                {
                    "name": call.name,
                    "args": json.loads(call.arguments) if isinstance(call.arguments, str) else dict(call.arguments),
                    "id": call.call_id,
                    "type": "tool_call",
                }
                for call in turn.tool_calls
            ]
        return ChatResult(generations=[ChatGeneration(message=message)])


def _to_core_message(message: BaseMessage) -> dict:
    """One LangChain message → the core's OpenAI-shape message."""
    if isinstance(message, SystemMessage):
        return {"role": "system", "content": message.content}
    if isinstance(message, ToolMessage):
        return {
            "role": "tool",
            "tool_call_id": message.tool_call_id,
            "content": message.content if isinstance(message.content, str) else json.dumps(message.content),
        }
    if isinstance(message, AIMessage):
        if message.tool_calls:
            return {
                "role": "assistant",
                "content": message.content or None,
                "tool_calls": [
                    {
                        "id": call["id"],
                        "type": "function",
                        "function": {
                            "name": call["name"],
                            "arguments": json.dumps(call["args"]),
                        },
                    }
                    for call in message.tool_calls
                ],
            }
        return {"role": "assistant", "content": message.content or None}
    if isinstance(message, HumanMessage):
        return {"role": "user", "content": message.content}
    raise ValueError(f"untranslatable LangChain message: {message!r}")


def _history_from_inputs(inputs: RunInputs) -> list[BaseMessage]:
    """The bounded prior dialogue as LangChain messages — the reference
    loop inserts the turns between the system instruction and the question;
    so does this mapping."""
    history: list[BaseMessage] = []
    for turn in inputs.turns:
        content = str(turn.get("content", ""))
        if turn.get("role") == "assistant":
            history.append(AIMessage(content=content))
        else:
            history.append(HumanMessage(content=content))
    return history


def _description_of(inputs: RunInputs, name: str) -> str:
    for tool in inputs.tools:
        if tool["function"]["name"] == name:
            return tool["function"].get("description") or ""
    return ""


class DeepAgentsLoop(AgentLoop):
    """The deep-agents driver. ``runtime_id`` rides the execution version
    record; the answered/paused/failed terminals are the reference loop's
    own builders (one pause shape, one answered shape)."""

    runtime_id = "deep-agents"
    delivers_declared_output = False

    async def run(self, inputs: RunInputs):
        from deepagents import create_deep_agent

        model = _CoreBoundedChatModel(inputs)
        registry = inputs.dispatcher._registry  # the spike reads the one approval surface the core owns

        # deep-agents executes tools itself; each declared tool is wrapped
        # into a StructuredTool whose args schema is the CORE's declared
        # parameters (a bare **kwargs function infers an empty schema and
        # the ToolNode then drops the model's arguments). Validation stays
        # the dispatcher's — the schema only carries the arguments through.
        def _wrapped(tool: dict):
            name = tool["function"]["name"]
            parameters = tool["function"].get("parameters") or {}

            async def _execute(**kwargs):
                request = ToolCallRequest(
                    call_id=model._pending_calls.get(name, name),
                    name=name,
                    arguments=dict(kwargs),
                )
                return await dispatch_measured(inputs.dispatcher, inputs.monitor, request)

            properties = parameters.get("properties") or {}
            fields = {key: (Any, None) for key in properties}
            args_schema = create_model(f"{name}Args", **fields) if fields else None
            return StructuredTool.from_function(
                coroutine=_execute,
                name=name,
                description=tool["function"].get("description") or f"Core tool {name}.",
                args_schema=args_schema,
            )

        wrapped = [_wrapped(tool) for tool in inputs.tools]
        # The registry's approval facts are static per tool name: declare
        # interrupts for exactly the tools the dispatcher would pause. The
        # graph stops BEFORE the tool runs — no event is emitted, and the
        # adapter returns the same paused record the reference loop builds.
        approval_names = [
            tool["function"]["name"] for tool in inputs.tools if registry.approval_required(tool["function"]["name"])
        ]
        agent = create_deep_agent(
            model=model,
            tools=wrapped,
            system_prompt=inputs.instruction,
            interrupt_on={name: {"allowed_decisions": ["approve", "reject"]} for name in approval_names} or None,
        )

        messages: list[BaseMessage] = []
        if inputs.memory_block:
            # Rides right after the system instruction (the system_prompt
            # parameter) — the reference loop's prompt order.
            messages.append(SystemMessage(content=inputs.memory_block))
        messages.extend(_history_from_inputs(inputs))
        messages.append(HumanMessage(content=inputs.question))

        try:
            state = await agent.ainvoke({"messages": messages})
        except ValueError as anomaly:
            # The model-path boundary's protocol anomaly — the honest
            # ERROR record, never a crash out of the port. Cancellation
            # and budget travel untouched.
            return self._failed(OUTCOME_ERROR, str(anomaly), inputs)
        except _Cancelled as cancelled:
            # The true cancellation, carried through langchain's error
            # fan-out (see _Cancelled) — re-raised at the port boundary.
            raise asyncio.CancelledError() from cancelled.__cause__

        interrupted = state.get("__interrupt__")
        if interrupted:
            request_value = interrupted[0].value["action_requests"][0]
            paused = ApprovalRequired(name=request_value["name"], arguments=dict(request_value["args"]))
            return self._paused(paused, inputs)

        final = state["messages"][-1]
        text = final.content if isinstance(final.content, str) else None
        if text is None or not text.strip():
            return self._failed(OUTCOME_ERROR, "the model returned neither a tool call nor a final text", inputs)
        return self._answered(ModelTurn(content=text), inputs)
