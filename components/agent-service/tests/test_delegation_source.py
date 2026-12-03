# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The governed delegation's tests: a declared sub-agent is a scoped
CHILD RUN under the parent's own machinery — the same monitor (the
parent's budget counts the child's calls), the same token (a cancelled
parent cancels the child), the same emitter carrying the child's
tool/step events with the attribution (`owner` = the sub-agent's name,
`depth` = the nesting), and a registry scoped to the sub-agent's
declared tool names (the child cannot call what its declaration omits —
the refusal is the registry's, never a hope)."""

import asyncio
import types

from conftest import ScriptedLoopModel, run_budget

from agent.budget import RunBudgetMonitor
from agent.cancellation import CancellationToken
from agent.delegation import DelegatedSubAgent, DelegationToolSource
from agent.events import EventEmitter
from agent.loop import AgentLoop
from agent.registry import ToolRegistry
from capabilities.contract import CallerContext, OperationBudget
from capabilities.model import ModelTurn, ToolCallRequest

BUDGET = OperationBudget(timeout_ms=20000, max_results=5, max_result_bytes=262144)
CONTEXT = CallerContext(user_id="u", authorized_graph_names=("G",))
QUESTION = "delegate this"
_WORKER = DelegatedSubAgent(name="worker", description="does the delegated work", allowed_tools=("runfs_read",))


def _fs_registry():
    """The parent registry carrying the governed filesystem tools (the
    #2316 family) — the delegation's first real scoping surface."""
    from agent.sources import RunFilesystemToolSource

    fs = RunFilesystemToolSource(BUDGET)
    registry = ToolRegistry()
    for definition, executor in fs.tools(CONTEXT, None):
        registry.register(definition, executor)
    return registry


def _machinery(scripted, monitor=None, token=None):
    """The run's machinery over a scripted model — what the host's holder
    carries once orchestrator.run has assembled them."""
    monitor = monitor or RunBudgetMonitor(budget=run_budget())
    token = token or CancellationToken()
    parent_events: list = []
    emitter = EventEmitter(run_id="parent", sink=parent_events.append)
    # The machinery carries the RAW model client — the child run's builder
    # (build_run_inputs) wraps it in the bounded client, exactly as the
    # parent path does.
    return types.SimpleNamespace(monitor=monitor, token=token, emitter=emitter, model=scripted, events=parent_events)


def _source(
    registry,
    machinery,
    scripted,
    subagents=None,
):
    """The source over a filled holder — what the host wires per run."""
    holder = types.SimpleNamespace(registry=registry, machinery=machinery)
    return DelegationToolSource(
        subagents=subagents or (_WORKER,),
        registry_source=lambda: holder.registry,
        machinery_source=lambda: holder.machinery,
        runner_factory=None,  # the default factory drives the reference loop
        operation_budget=BUDGET,
    )


def test_the_source_declares_one_tool_per_sub_agent():
    source = DelegationToolSource(
        subagents=(_WORKER,),
        registry_source=lambda: None,
        machinery_source=lambda: None,
        runner_factory=None,
        operation_budget=BUDGET,
    )
    pairs = source.tools(CONTEXT, None)
    assert [definition.name for definition, _executor in pairs] == ["delegate_worker"]
    definition = pairs[0][0]
    assert definition.kind == "scratch"
    assert "worker" in definition.description
    assert definition.parameters["properties"]["task"]["type"] == "string"


def test_the_child_run_shares_the_machinery_and_scopes_the_registry():
    """The child runs under the PARENT's monitor and token (its model
    calls count against the parent's budget; a cancelled parent cancels
    it), over a registry scoped to the declared names — and its answer
    comes back as the tool result."""
    registry = _fs_registry()
    scripted = ScriptedLoopModel([ModelTurn(content="the child's answer")])
    machinery = _machinery(scripted)
    seen = {}
    from agent.governance import governed_run

    def probing_factory(subagent, child_registry, mach, emitter, instruction, child_inputs):
        seen.update(
            registry_names=tuple(child_registry.names()),
            monitor=mach.monitor,
            token=mach.token,
        )
        return governed_run(AgentLoop(), child_inputs)

    source = DelegationToolSource(
        subagents=(_WORKER,),
        registry_source=lambda: registry,
        machinery_source=lambda: machinery,
        runner_factory=probing_factory,
        operation_budget=BUDGET,
    )
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}
    result = asyncio.run(pairs["delegate_worker"]({"task": "read the notes"}))
    assert result == {"result": "the child's answer"}
    assert seen["registry_names"] == ("runfs_read",)
    assert seen["monitor"] is machinery.monitor
    assert seen["token"] is machinery.token


def test_the_childs_events_carry_the_attribution_and_its_text_does_not_ride():
    """The child's tool and step events ride the parent's wire carrying
    `owner` and `depth`; the child's own text/verdict/run lifecycle does
    NOT ride (it is the child's answer, not the parent's)."""
    registry = _fs_registry()
    scripted = ScriptedLoopModel(
        [
            ModelTurn(
                tool_calls=(ToolCallRequest(call_id="child-1", name="runfs_read", arguments={"path": "notes.md"}),)
            ),
            ModelTurn(content="read it"),
        ]
    )
    machinery = _machinery(scripted)
    source = DelegationToolSource(
        subagents=(_WORKER,),
        registry_source=lambda: registry,
        machinery_source=lambda: machinery,
        runner_factory=None,
        operation_budget=BUDGET,
    )
    # Pre-charge the workspace the child will read.
    write_pairs = {d.name: e for d, e in _fs_registry() and []}  # placeholder no-op
    del write_pairs
    from agent.sources import RunFilesystemToolSource

    charger = RunFilesystemToolSource(BUDGET)
    charge_pairs = {d.name: e for d, e in charger.tools(CONTEXT, None)}
    asyncio.run(charge_pairs["runfs_write"]({"path": "notes.md", "content": "the notes content"}))

    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}
    result = asyncio.run(pairs["delegate_worker"]({"task": "read the notes"}))
    assert result == {"result": "read it"}

    kinds = [(event.kind.value, dict(event.payload)) for event in machinery.events]
    tool_started = [payload for kind, payload in kinds if kind == "tool_call_started"]
    assert tool_started and tool_started[0]["owner"] == "worker" and tool_started[0]["depth"] == 1
    text_events = [kind for kind, _payload in kinds if kind.startswith("text_message")]
    assert text_events == [], "the child's own text must not ride the parent's wire"


def test_a_tool_outside_the_childs_declaration_is_refused():
    """The child asks for a tool its declaration omits: the scoped
    registry refuses it — the refusal feeds the child run back as tool
    data, and the parent receives the child's honest failure as a
    structured error result, never a crash."""
    registry = _fs_registry()
    scripted = ScriptedLoopModel(
        [
            ModelTurn(
                tool_calls=(ToolCallRequest(call_id="child-1", name="runfs_delete", arguments={"path": "notes.md"}),)
            ),
            ModelTurn(content="never reached"),
        ]
    )
    machinery = _machinery(scripted)
    source = DelegationToolSource(
        subagents=(_WORKER,),
        registry_source=lambda: registry,
        machinery_source=lambda: machinery,
        runner_factory=None,
        operation_budget=BUDGET,
    )
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}
    result = asyncio.run(pairs["delegate_worker"]({"task": "delete the notes"}))
    assert result.get("outcome") == "error" or "error" in result
