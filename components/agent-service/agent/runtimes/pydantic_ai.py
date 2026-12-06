# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pydantic-ai driver — the pydantic-ai in-tree runtime (ADR agentic-004).

Ported from the S7 spike (``spike/s7/pydantic_ai_driver.py``), which proved
the harness swappable against the reference loop: the same event stream, the
same message shapes, the same budget and cancellation behaviour, the same
paused record. The proof now lives in this component's suite
(``tests/test_pydantic_ai_wire_contract.py`` — the two-way gate against the
reference loop, and the port's contract in
``tests/test_runtime_contract.py``, parametrized over the runtimes).

The shape: pydantic-ai reaches the model ONLY through the ``Model.request``
implementation below, so the budget gates, the cancellation token, the
bounded client and the tracing span keep their single home — the harness
cannot bypass them. Its tool calls are all EXTERNAL (``ExternalToolset``):
pydantic-ai never executes a tool; every call comes back as a deferred
request and the adapter routes it through the core's ``dispatch_measured``
(the dispatcher's measurement, budget and approval interception stay the
one execution path). ``ApprovalRequired`` abandons the pydantic-ai run and
returns the reference loop's paused terminal — the same record the custom
loop produces, from the same builder (this class subclasses ``AgentLoop``
and reuses ``_answered``/``_paused``/``_terminal`` verbatim).

The dependency (pydantic-ai-slim) is NOT installed in the base image: the
registry refuses the runtime on an image that does not carry it, naming the
package (see ``agent/runtimes/__init__.py``).
"""

import asyncio
import json
from typing import Any

from pydantic_ai import Agent
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    SystemPromptPart,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai.models import Model, ModelRequestParameters
from pydantic_ai.tools import DeferredToolRequests, DeferredToolResults, ToolDefinition
from pydantic_ai.toolsets import ExternalToolset
from pydantic_ai.usage import RequestUsage

from capabilities.model import ModelTurn, ToolCallRequest

from ..dispatcher import dispatch_measured
from ..loop import AgentLoop
from ..registry import ApprovalRequired, UnregisteredToolError
from ..runtime import OUTCOME_ERROR, RunInputs


class _ModelProtocolAnomaly(ValueError):
    """The adapter's OWN protocol anomaly: the model returned a turn the
    pydantic-ai flow cannot continue from (neither a tool call nor a final
    text). A dedicated type, because ``run()`` catches it by name — a core
    or harness ``ValueError`` must travel as the failure it is, not be
    re-labelled as a model-path anomaly."""


class _CoreBoundedModel(Model):
    """pydantic-ai's Model protocol over the core's bounded client.

    Every budget gate the reference loop runs before its model call runs
    here — pydantic-ai cannot reach the model except through ``request``,
    so the gates cannot be bypassed. The span and its counters are the
    loop's own, verbatim.
    """

    def __init__(self, inputs: RunInputs):
        self._inputs = inputs

    @property
    def model_name(self) -> str:
        return "core-bounded-client"

    @property
    def system(self) -> str:
        return "core"

    async def request(self, messages, model_settings, model_request_parameters: ModelRequestParameters):
        inputs = self._inputs
        core_messages: list[dict] = []
        # pydantic-ai carries the AGENT instructions here, not in the
        # message list — the core's system messages come from them.
        instruction_parts = model_request_parameters.instruction_parts or []
        for part in instruction_parts:
            core_messages.append({"role": "system", "content": str(part.content)})
        for message in messages:
            translated = _to_core_message(message)
            if isinstance(translated, list):
                core_messages.extend(translated)
            else:
                core_messages.append(translated)
        tools = _core_tool_definitions(model_request_parameters)
        # The gate is the loop's OWN home (``AgentLoop._gated_model_turn`` —
        # the same call the reference loop's while-site and the deep-agents
        # driver make): the budget checks, the span and the usage record
        # live there, so this adapter cannot reorder or skip them.
        turn = await AgentLoop._gated_model_turn(inputs, core_messages, tools)
        for ask in turn.tool_calls:
            if ask.name not in {tool["function"]["name"] for tool in inputs.tools}:
                # The PORT owns the refusal of an unregistered name, at the
                # turn boundary, BEFORE the harness sees the ask: pydantic-ai
                # would answer the model with a retryable tool result (a
                # message it could talk its way past) — raising here ends the
                # run the way it ends it for every other runtime
                # (``UnregisteredToolError`` out of the run), and the model is
                # never handed that message.
                raise UnregisteredToolError(ask.name)
        if not turn.tool_calls and not (isinstance(turn.content, str) and turn.content.strip()):
            # The protocol anomaly AT the model-path boundary: pydantic-ai
            # cannot be handed this turn (an empty parts list or an empty
            # text makes it re-prompt, building a history the translation
            # cannot read) — the typed message travels raw and the run ends
            # on the honest ERROR record, exactly the reference loop's
            # `_answered` guard.
            raise _ModelProtocolAnomaly("the model returned neither a tool call nor a final text")
        return _to_model_response(turn, model_request_parameters)


def _to_core_message(message: ModelMessage) -> dict:
    """One pydantic-ai history entry → the core's OpenAI-shape message.

    PURE translation: every refusal the port owns fires at the turn
    boundary in ``request()`` (the hallucinated-name check) or in ``run()``
    — nothing here decides, so the refusal never depends on which part
    type the harness manufactures for its own internal retries.
    """
    parts = getattr(message, "parts", [])
    system_texts = [p.content for p in parts if isinstance(p, SystemPromptPart)]
    user_texts = [p.content for p in parts if isinstance(p, UserPromptPart)]
    tool_returns = [p for p in parts if isinstance(p, ToolReturnPart)]
    tool_calls = [p for p in parts if isinstance(p, ToolCallPart)]
    texts = [p.content for p in parts if isinstance(p, TextPart)]
    if system_texts:
        return {"role": "system", "content": "\n\n".join(str(c) for c in system_texts)}
    if tool_returns:
        # One OpenAI tool message PER return part — the reference loop
        # emits one per dispatched call.
        return [
            {
                "role": "tool",
                "tool_call_id": part.tool_call_id,
                "content": part.content if isinstance(part.content, str) else json.dumps(part.content),
            }
            for part in tool_returns
        ]
    if tool_calls:
        return {
            "role": "assistant",
            "content": "\n".join(str(c) for c in texts) if texts else None,
            "tool_calls": [
                {
                    "id": part.tool_call_id,
                    "type": "function",
                    "function": {
                        "name": part.tool_name,
                        "arguments": part.args if isinstance(part.args, str) else json.dumps(part.args),
                    },
                }
                for part in tool_calls
            ],
        }
    if texts:
        return {"role": "assistant", "content": "\n".join(str(c) for c in texts)}
    if user_texts:
        return {"role": "user", "content": "\n".join(str(c) for c in user_texts)}
    # The refusal is STATIC: naming the part KINDS seen (never the content)
    # — governance forwards the error text onto the wire, and a repr would
    # carry any user or model text inside it to the client's error surface.
    kinds = ", ".join(sorted({type(part).__name__ for part in parts}) or ["no parts"])
    raise _ModelProtocolAnomaly(f"untranslatable pydantic-ai history entry: no translatable part in [{kinds}]")


def _core_tool_definitions(parameters: ModelRequestParameters) -> tuple[dict, ...]:
    """pydantic-ai's ToolDefinitions → the core's OpenAI function-tool shape
    (the shape the bounded client and the dispatcher both speak)."""
    defs = parameters.tool_defs or {}
    return tuple(
        {
            "type": "function",
            "function": {
                "name": definition.name,
                "description": definition.description or "",
                "parameters": definition.parameters_json_schema or {"type": "object", "properties": {}},
            },
        }
        for definition in defs.values()
    )


def _to_model_response(turn: ModelTurn, parameters: ModelRequestParameters) -> ModelResponse:
    """One ModelTurn → pydantic-ai's ModelResponse (parts + usage)."""
    parts: list[Any] = []
    if turn.tool_calls:
        if isinstance(turn.content, str) and turn.content:
            # The reference loop's assistant envelope carries the drafted
            # text BESIDE the tool calls — the model's thinking rides with
            # the asks, never dropped by the translation.
            parts.append(TextPart(content=turn.content))
        parts.extend(
            ToolCallPart(
                tool_name=request.name,
                args=request.arguments if isinstance(request.arguments, str) else json.dumps(request.arguments),
                tool_call_id=request.call_id,
            )
            for request in turn.tool_calls
        )
    elif isinstance(turn.content, str) and turn.content:
        parts = [TextPart(content=turn.content)]
    usage = RequestUsage(
        input_tokens=turn.prompt_tokens or 0,
        output_tokens=turn.completion_tokens or 0,
    )
    return ModelResponse(parts=parts, usage=usage)


def _history_from_inputs(inputs: RunInputs) -> list[ModelMessage]:
    """The bounded prior dialogue as pydantic-ai history — the reference
    loop inserts the turns between the system instruction and the question;
    so does this mapping (assistant turns become ModelResponse entries,
    user turns ModelRequest entries)."""
    history: list[ModelMessage] = []
    for turn in inputs.turns:
        content = turn.get("content", "")
        if turn.get("role") == "assistant":
            history.append(ModelResponse(parts=[TextPart(content=str(content))]))
        else:
            history.append(ModelRequest(parts=[UserPromptPart(content=str(content))]))
    return history


class PydanticAiLoop(AgentLoop):
    """The pydantic-ai driver. ``runtime_id`` rides the execution version
    record; the answered/paused/failed terminals are the reference loop's
    own builders (one pause shape, one answered shape)."""

    runtime_id = "pydantic-ai"
    delivers_declared_output = False

    async def run(self, inputs: RunInputs):
        tool_defs = [
            ToolDefinition(
                name=tool["function"]["name"],
                description=tool["function"].get("description") or None,
                parameters_json_schema=tool["function"].get("parameters") or {"type": "object", "properties": {}},
            )
            for tool in inputs.tools
        ]
        instructions = [inputs.instruction]
        if inputs.memory_block:
            instructions.append(inputs.memory_block)
        # OFF the loop, the twin of the deep-agents driver's build: the
        # Agent construction (pydantic validation over the tool schemas
        # and the model wrapper) is a synchronous stretch, and on the
        # loop it parks the run task past every cancellation request. In
        # a thread, the await is cancellable — a disconnect ends the run
        # at once and the abandoned thread's agent object is discarded.
        # OFF the loop, the twin of the deep-agents driver's build: the
        # Agent construction (pydantic validation over the tool schemas
        # and the model wrapper) is a synchronous stretch, and on the
        # loop it parks the run task past every cancellation request. In
        # a thread, the await is cancellable — a disconnect ends the run
        # at once and the abandoned thread's agent object is discarded.
        agent = await asyncio.to_thread(
            Agent,
            _CoreBoundedModel(inputs),
            instructions=instructions,
            toolsets=[ExternalToolset(tool_defs)],
            # The external toolset's calls come back AS the run's output —
            # the adapter resolves them and re-runs (the deferred-tools
            # flow); without this the run errors on its own deferral.
            output_type=[str, DeferredToolRequests],
        )
        history = _history_from_inputs(inputs) or None
        results: DeferredToolResults | None = None
        asked = False
        while True:
            try:
                outcome = await agent.run(
                    # The question rides the FIRST run only — the deferred
                    # re-runs resume the same conversation. Gating it on the
                    # history would drop the question whenever the run carries
                    # prior turns (the reference loop inserts the turns between
                    # the instruction and the question; so does this).
                    user_prompt=None if asked else inputs.question,
                    message_history=history,
                    deferred_tool_results=results,
                )
            except _ModelProtocolAnomaly as anomaly:
                # The model-path boundary's protocol anomaly (the turn with
                # neither calls nor text) — the honest ERROR record, never a
                # crash out of the port. Cancellation and budget travel
                # untouched; the catch is BY TYPE: a core or harness
                # ValueError is a failure, not this anomaly, and travels as
                # one.
                return self._failed(OUTCOME_ERROR, str(anomaly), inputs)
            asked = True
            if isinstance(outcome.output, DeferredToolRequests):
                results = DeferredToolResults()
                for call in outcome.output.calls:
                    args = call.args
                    try:
                        # The model's arguments string can be truncated or
                        # otherwise unparseable — a malformed-argument
                        # failure is the run's honest ERROR record, never a
                        # crash out of the port (the reference loop never
                        # sees raw argument strings; its model client hands
                        # it parsed dicts, so this boundary is the one place
                        # the parse can fail).
                        arguments = json.loads(args) if isinstance(args, str) else dict(args or {})
                    except (ValueError, TypeError) as malformed:
                        return self._failed(
                            OUTCOME_ERROR,
                            f"the model's arguments for {call.tool_name!r} are not a JSON object ({malformed})",
                            inputs,
                        )
                    if not isinstance(arguments, dict):
                        # Valid JSON that is not an OBJECT — `"[1, 2]"`,
                        # `null`, a bare string — parses cleanly and would
                        # reach the dispatcher, which announces the call,
                        # claims its budget and then crashes converting the
                        # arguments. The object check IS the boundary: the
                        # core's tool contract takes a dict, so anything
                        # else is refused HERE, before the started event.
                        return self._failed(
                            OUTCOME_ERROR,
                            f"the model's arguments for {call.tool_name!r} are not a JSON object",
                            inputs,
                        )
                    request = ToolCallRequest(
                        call_id=call.tool_call_id,
                        name=call.tool_name,
                        arguments=arguments,
                    )
                    try:
                        result_json = await dispatch_measured(inputs.dispatcher, inputs.monitor, request)
                    except ApprovalRequired as paused:
                        # The dispatcher intercepted an approved write BEFORE
                        # its started event: the segment ends paused — the
                        # pending call is recorded (the model's, arguments as
                        # written), the token stops any further dispatch, and
                        # the runtime emits NOTHING.
                        return self._paused(paused, inputs)
                    results.calls[call.tool_call_id] = result_json
                history = outcome.all_messages()
                continue
            # The final text is the inherited `_answered`'s to judge: its
            # guard owns the empty-or-missing-text anomaly (the honest
            # ERROR record), so the refusal lives in ONE place for every
            # runtime.
            final_text = outcome.output if isinstance(outcome.output, str) else None
            return self._answered(ModelTurn(content=final_text), inputs)
