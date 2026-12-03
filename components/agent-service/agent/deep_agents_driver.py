# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The deep-agents (LangChain/LangGraph) harness behind the runtime port —
the third ``AGENT_RUNTIME_ID`` option (the S7 spike's adapter, landed
in-tree; the measured API facts behind every choice live in
``spike/s7/SPIKE-REPORT.md``).

The shape mirrors the reference loop: the harness reaches the model
ONLY through the ``_agenerate`` implementation below, so the budget
gates, the cancellation token, the bounded client and the tracing span
keep their single home (``AgentLoop._gated_model_turn`` — the same
helper the reference loop's while-site calls). Unlike pydantic-ai,
deep-agents EXECUTES tools itself (its ToolNode) — the adapter hands it
callables that route through the core's ``dispatch_measured``, so the
dispatcher's measurement, budget and event emission stay the one
execution path. The approval pause rides deep-agents' own
``interrupt_on``: the registry's approval facts are static per tool
name, so the adapter declares interrupts for exactly the tools the
registry would pause, and translates the graph's ``__interrupt__`` into
the same paused record the reference loop builds — the runtime emits
NOTHING in both cases.

The harness's own surface (the task subagent, the filesystem suite) is
cut on BOTH sides:

- the PROMPT side: ``bind_tools`` emits the DECLARED set only — the
  harness's extra surface never reaches the prompt;
- the EXECUTION side: ``_DeclaredGateMiddleware`` below rejects any
  call naming a non-declared tool BEFORE the harness machinery runs.
  The prompt-side cut alone does not stop execution — the ToolNode
  still registers the harness tools, and a model emitting an unoffered
  name launches a sub-graph or touches the harness filesystem OUTSIDE
  the dispatcher (measured on this stack: a ``task`` call ran a
  general-purpose sub-graph — extra model calls, zero core events, zero
  tool-call budget claim). The gate keys on the DECLARED set, not an
  enumeration of harness names: any tool any future deep-agents version
  injects is rejected by the same shape.

The spike's reservations, carried honestly:

- **Approval is static per tool name** (the registry's facts →
  ``interrupt_on``): the spike measured it working, and the resume path
  that clears the fact lifts the interrupt on the re-entry (the same
  mechanism the reference loop uses).
- **Delegation**: with both cuts above, no sub-graph can ever launch —
  there is no ungoverned delegation, and this driver carries no
  delegation wire channel (nothing real to report): the channel lands
  with the governed-delegation story, where ``task`` reaches the model
  through a governed seam.
"""

from __future__ import annotations

import asyncio
import json
from typing import Annotated, Any

from deepagents import create_deep_agent
from langchain.agents.middleware.types import AgentMiddleware
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import InjectedToolCallId, StructuredTool
from pydantic import PrivateAttr, create_model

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


class _ProtocolAnomaly(Exception):
    """The model-path boundary's protocol anomaly (a turn that is
    neither a tool call nor a final text). Carried as a typed exception —
    not a bare ``ValueError`` — so the port's ``except`` is keyed on the
    anomaly itself: an executor's own ``ValueError`` (or a decode error)
    propagates to governance untouched, the way the reference loop's
    does, instead of being absorbed as a protocol record."""


class _CoreBoundedChatModel(BaseChatModel):
    """LangChain's chat-model protocol over the core's bounded client.

    Every budget gate the reference loop runs before its model call runs
    here — deep-agents cannot reach the model except through this
    implementation, so the gates cannot be bypassed. The span and its
    counters are the loop's own, verbatim (the shared
    ``_gated_model_turn`` home).
    """

    _inputs: RunInputs = PrivateAttr()
    # name → the DECLARED function dict (description + parameters as the
    # core owns them) — bind_tools emits it VERBATIM so the prompt schema
    # never round-trips through a lossy pydantic re-derivation.
    _declared_functions: dict = PrivateAttr(default_factory=dict)
    _own_systems: frozenset = PrivateAttr(default_factory=frozenset)
    _core_tools: tuple = PrivateAttr(default_factory=tuple)

    def __init__(self, inputs: RunInputs, **kwargs: Any):
        super().__init__(**kwargs)
        self._inputs = inputs
        self._declared_functions = {tool["function"]["name"]: tool["function"] for tool in inputs.tools}
        # Probed on deepagents 0.7.44: the system_prompt parameter REPLACES
        # the prompt and the harness composes no extra system content, so
        # this filter currently cuts nothing — it stays as version-bump
        # insurance: a future deepagents that injects harness instructions
        # beside the core's own system messages gets cut at this seam.
        self._own_systems = frozenset(filter(None, (inputs.instruction, inputs.memory_block)))

    @property
    def _llm_type(self) -> str:
        return "core-bounded-client"

    def bind_tools(self, tools, **kwargs):
        # deep-agents binds its OWN harness surface (the virtual filesystem,
        # the task subagent) alongside the caller's tools. The model sees
        # the DECLARED tool set only — the harness's extra surface never
        # reaches the prompt, so it can never be asked for. Each declared
        # tool's function dict is emitted as the core declared it. (The
        # execution-side twin is _DeclaredGateMiddleware: the harness
        # still registers its tools for the ToolNode.)
        self._core_tools = tuple(
            {"type": "function", "function": self._declared_functions[tool.name]}
            for tool in tools
            if tool.name in self._declared_functions
        )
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
        core_messages: list[dict] = [
            _to_core_message(message)
            for message in messages
            if not (isinstance(message, SystemMessage) and message.content not in self._own_systems)
        ]
        turn = await AgentLoop._gated_model_turn(self._inputs, core_messages, self._core_tools)
        if not turn.tool_calls and not (isinstance(turn.content, str) and turn.content.strip()):
            # The protocol anomaly AT the model-path boundary. Probed: this
            # LangGraph ENDS the turn on an empty AIMessage, so without the
            # guard the answered-terminal guard catches it — the typed
            # raise keeps the anomaly HERE (the boundary owns the message)
            # and a future LangGraph cannot re-prompt past an empty turn.
            raise _ProtocolAnomaly("the model returned neither a tool call nor a final text")
        message = AIMessage(content=turn.content or "")
        if turn.tool_calls:
            message.tool_calls = [
                {
                    "name": call.name,
                    "args": dict(call.arguments),
                    "id": call.call_id,
                    "type": "tool_call",
                }
                for call in turn.tool_calls
            ]
        return ChatResult(generations=[ChatGeneration(message=message)])


class _DeclaredGateMiddleware(AgentMiddleware):
    """The execution-side twin of the ``bind_tools`` filter: a call
    naming a tool OUTSIDE the declared set is rejected BEFORE the
    harness machinery runs, as tool data — a ``ToolMessage`` error the
    model reacts to (the same declared-error surface the dispatcher
    serves). Without it the harness's registered-but-unoffered tools are
    executable: the prompt filter hides them from the model, not from
    the ToolNode."""

    def __init__(self, declared: frozenset) -> None:
        self._declared = declared

    def _rejection(self, request) -> ToolMessage | None:
        name = request.tool_call["name"]
        if name in self._declared:
            return None
        return ToolMessage(
            content=f"Error: {name} is not available.",
            tool_call_id=request.tool_call["id"] or "",
            name=name,
            status="error",
        )

    def wrap_tool_call(self, request, handler):
        return self._rejection(request) or handler(request)

    async def awrap_tool_call(self, request, handler):
        return self._rejection(request) or await handler(request)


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


class DeepAgentsLoop(AgentLoop):
    """The deep-agents driver. ``runtime_id`` rides the execution version
    record; the answered/paused/failed terminals are the reference loop's
    own builders (one pause shape, one answered shape)."""

    runtime_id = "deep-agents"
    delivers_declared_output = False

    async def run(self, inputs: RunInputs):
        model = _CoreBoundedChatModel(inputs)
        dispatcher = inputs.dispatcher

        # deep-agents executes tools itself; each declared tool is wrapped
        # into a StructuredTool whose args schema is the CORE's declared
        # parameters plus the ToolNode's injected call id (a bare **kwargs
        # function infers an empty schema and the ToolNode then drops the
        # model's arguments). Validation stays the dispatcher's — the
        # schema only carries the arguments through.
        def _wrapped(tool: dict):
            name = tool["function"]["name"]
            parameters = tool["function"].get("parameters") or {}
            fields = {key: (Any, None) for key in (parameters.get("properties") or {})}
            # The ToolNode injects the call id the model wrote — the
            # dispatch reports the model's own id without this driver
            # carrying a name→id side table (which two calls to one tool
            # in a single turn would collide on).
            fields["tool_call_id"] = (Annotated[str, InjectedToolCallId], None)
            args_schema = create_model(f"{name}Args", **fields)

            async def _execute(**kwargs):
                call_id = kwargs.pop("tool_call_id", None) or name
                request = ToolCallRequest(call_id=call_id, name=name, arguments=dict(kwargs))
                return await dispatch_measured(inputs.dispatcher, inputs.monitor, request)

            return StructuredTool.from_function(
                coroutine=_execute,
                name=name,
                description=tool["function"].get("description") or f"Core tool {name}.",
                args_schema=args_schema,
            )

        wrapped = [_wrapped(tool) for tool in inputs.tools]
        declared_names = frozenset(tool["function"]["name"] for tool in inputs.tools)
        # The registry's approval facts are static per tool name: declare
        # interrupts for exactly the tools the dispatcher would pause. The
        # graph stops BEFORE the tool runs — no event is emitted, and the
        # adapter returns the same paused record the reference loop builds.
        approval_names = [name for name in sorted(declared_names) if dispatcher.approval_required(name)]
        agent = create_deep_agent(
            model=model,
            tools=wrapped,
            system_prompt=inputs.instruction,
            middleware=(_DeclaredGateMiddleware(declared_names),),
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
        except _ProtocolAnomaly as anomaly:
            # The model-path boundary's protocol anomaly — the honest
            # ERROR record, never a crash out of the port. An executor's
            # own ValueError propagates to governance instead (the typed
            # carrier above); cancellation and budget travel untouched.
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

        # The answered terminal's own guard: a final message with no
        # usable text is the honest error record, not an empty answer.
        final = state["messages"][-1]
        return self._answered(ModelTurn(content=final.content), inputs)
