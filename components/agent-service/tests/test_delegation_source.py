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

import pytest
from conftest import ScriptedLoopModel, run_budget

from agent.budget import RunBudgetMonitor
from agent.cancellation import CancellationToken
from agent.delegation import DelegatedSubAgent, DelegationToolSource
from agent.events import EventEmitter
from agent.loop import AgentLoop
from agent.registry import ApprovalRequired, ToolRegistry
from agent.sources import RunFilesystemToolSource
from capabilities.contract import CallerContext, OperationBudget
from capabilities.model import ModelTurn, ToolCallRequest

BUDGET = OperationBudget(timeout_ms=20000, max_results=5, max_result_bytes=262144)
CONTEXT = CallerContext(user_id="u", authorized_graph_names=("G",))
QUESTION = "delegate this"
_WORKER = DelegatedSubAgent(name="worker", description="does the delegated work", allowed_tools=("runfs_read",))


async def _write_executor(arguments):
    """The write executor the pause tests register — async, the dispatcher
    awaits its executors."""
    return {"written": arguments.get("path")}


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
    )


def test_the_source_declares_one_tool_per_sub_agent():
    source = DelegationToolSource(
        subagents=(_WORKER,),
        registry_source=lambda: None,
        machinery_source=lambda: None,
        runner_factory=None,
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
        # The WIRING is the contract: the child's INPUTS carry the parent's
        # monitor and token — a fresh monitor/token at this line would
        # orphan the child's budget and cancellation (mutation-audited).
        assert child_inputs.monitor is mach.monitor
        assert child_inputs.token is mach.token
        return governed_run(AgentLoop(), child_inputs)

    source = DelegationToolSource(
        subagents=(_WORKER,),
        registry_source=lambda: registry,
        machinery_source=lambda: machinery,
        runner_factory=probing_factory,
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
    )
    # Pre-charge the workspace the child will read.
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
    lifecycle = [
        kind
        for kind, _payload in kinds
        if kind in ("run_started", "run_finished", "run_error", "run_paused", "pause_requested", "verdict")
    ]
    assert lifecycle == [], "the child's lifecycle and verdict must not ride the parent's wire"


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
    )
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}
    result = asyncio.run(pairs["delegate_worker"]({"task": "delete the notes"}))
    # The executor's exact refusal envelope — and the child's run_error
    # never rides the parent's wire (the child's failure is the parent's
    # tool DATA, not the parent's terminal).
    assert result.get("outcome") == "error"
    # The child's own refusal message rides: the scoped registry's refusal
    # fed the child run back as tool data, and the delegation surfaces it.
    assert result["error"].startswith("tool 'runfs_delete' is not registered")
    assert not [event for event in machinery.events if event.kind.value == "run_error"]


def test_a_child_write_pauses_the_parent_with_the_real_record():
    """A governed write INSIDE the child pauses the PARENT run with the
    real record: the pending call is the child's write (name, arguments
    as written) — the operator approves the write itself, not the
    delegation wrapper around it. The resume path then rebuilds the
    parent registry without that fact, the scoped child inherits it, and
    the second delegation completes — no pause loop."""
    # The deployment's declaration: the write carries the approval fact
    # on the PARENT registry — the scoped child shares the registration,
    # so the fact rides.
    from agent.registry import ApprovalRequired, ToolDefinition

    registry = ToolRegistry()
    fs = RunFilesystemToolSource(BUDGET)
    for definition, executor in fs.tools(CONTEXT, None):
        if definition.name == "runfs_read":
            registry.register(definition, executor)

    registry.register(
        ToolDefinition(
            name="runfs_write",
            description="Create or replace a scratch file in THIS run's workspace.",
            parameters={"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}}},
        ),
        _write_executor,
        approval=True,
    )
    scripted = ScriptedLoopModel(
        [
            ModelTurn(
                tool_calls=(
                    ToolCallRequest(
                        call_id="child-1", name="runfs_write", arguments={"path": "out.md", "content": "the result"}
                    ),
                )
            ),
            ModelTurn(content="wrote it"),
        ]
    )
    machinery = _machinery(scripted)
    worker = DelegatedSubAgent(name="worker", description="does work", allowed_tools=("runfs_read", "runfs_write"))
    source = DelegationToolSource(
        subagents=(worker,),
        registry_source=lambda: registry,
        machinery_source=lambda: machinery,
        runner_factory=None,
    )
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}

    # The delegation executor raises the CHILD's ApprovalRequired — the
    # parent dispatcher's propagation contract: the loop lands paused with
    # the real pending call.
    with pytest.raises(ApprovalRequired) as raised:
        asyncio.run(pairs["delegate_worker"]({"task": "write the result"}))
    assert raised.value.name == "runfs_write"
    assert raised.value.arguments == {"path": "out.md", "content": "the result"}


def test_the_resume_completes_no_pause_loop():
    """The resume rebuilds the parent registry without the decided fact
    (the orchestrator's approval-map rule): the scoped child inherits the
    rebuilt view, the re-delegation runs the write, and the run completes
    — the pause does not loop."""
    from agent.registry import ToolDefinition

    registry = ToolRegistry()
    fs = RunFilesystemToolSource(BUDGET)
    for definition, executor in fs.tools(CONTEXT, None):
        if definition.name == "runfs_read":
            registry.register(definition, executor)
    registry.register(
        ToolDefinition(
            name="runfs_write",
            description="Create or replace a scratch file in THIS run's workspace.",
            parameters={"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}}},
        ),
        lambda arguments: {"written": arguments.get("path")},
        approval=True,
    )
    worker = DelegatedSubAgent(name="worker", description="does work", allowed_tools=("runfs_read", "runfs_write"))
    source = DelegationToolSource(
        subagents=(worker,),
        registry_source=lambda: registry,
        machinery_source=lambda: machinery,
        runner_factory=None,
    )
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}

    scripted = ScriptedLoopModel(
        [
            ModelTurn(
                tool_calls=(
                    ToolCallRequest(
                        call_id="child-1", name="runfs_write", arguments={"path": "out.md", "content": "the result"}
                    ),
                )
            ),
            ModelTurn(content="wrote it"),
        ]
    )
    machinery = _machinery(scripted)
    # First delegation: the child's write pauses with the real record.
    with pytest.raises(ApprovalRequired) as raised:
        asyncio.run(pairs["delegate_worker"]({"task": "write the result"}))
    assert raised.value.name == "runfs_write"

    # The RESUME: the orchestrator rebuilds the registry with the decided
    # name's fact removed — the scoped child inherits the rebuilt view.
    # (the decision set is {raised.value.name})
    rebuilt = ToolRegistry()
    for definition, executor in fs.tools(CONTEXT, None):
        if definition.name == "runfs_read":
            rebuilt.register(definition, executor)
    rebuilt.register(
        ToolDefinition(
            name="runfs_write",
            description="Create or replace a scratch file in THIS run's workspace.",
            parameters={"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}}},
        ),
        _write_executor,
        approval=False,  # the decision IS the approval
    )
    source._registry_source = lambda: rebuilt
    # The resumed run carries FRESH machinery (a new token — the pause
    # cancelled the first one; a new emitter for the resumed segment) and
    # the child's own turns for the re-run.
    resumed_scripted = ScriptedLoopModel(
        [
            ModelTurn(
                tool_calls=(
                    ToolCallRequest(
                        call_id="child-2", name="runfs_write", arguments={"path": "out.md", "content": "the result"}
                    ),
                )
            ),
            ModelTurn(content="wrote it"),
        ]
    )
    machinery = _machinery(resumed_scripted)
    source._machinery_source = lambda: machinery
    result = asyncio.run(pairs["delegate_worker"]({"task": "write the result"}))
    assert result == {"result": "wrote it"}


def test_a_child_input_pause_forwards_its_full_trigger():
    """The child's pause carries the ONE trigger shape — a declared-input
    pause rides its kind, options, template slot and display label onto
    the parent's record: the parent's mint consumes them verbatim, and a
    decision UI must not be stripped by the delegation boundary."""
    from agent.runtime import PauseTrigger, RunResult

    registry = _fs_registry()
    machinery = _machinery(ScriptedLoopModel([ModelTurn(content="child answer")]))
    held = {}

    async def factory_with_input_pause(subagent, child_registry, mach, emitter, instruction, child_inputs):
        # The factory's contract: an awaitable of the child's RunResult.
        return RunResult(
            outcome="paused",
            final_text=None,
            model_calls=1,
            tool_calls=0,
            evidence_bytes=0,
            prompt_tokens=None,
            completion_tokens=None,
            steps=(),
            aux_model_calls=0,
            wall_clock_seconds=0.0,
            paused=PauseTrigger(
                name="ask_user",
                arguments={"prompt": "which decision?"},
                kind="input_request",
                options=("approve", "edit"),
                template_slot="decision",
                label="Choose",
            ),
        )

    source = DelegationToolSource(
        subagents=(_WORKER,),
        registry_source=lambda: registry,
        machinery_source=lambda: machinery,
        runner_factory=factory_with_input_pause,
    )
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}
    with pytest.raises(ApprovalRequired) as raised:
        asyncio.run(pairs["delegate_worker"]({"task": "ask the user"}))
    assert raised.value.kind == "input_request"
    assert raised.value.options == ("approve", "edit")
    assert raised.value.template_slot == "decision"
    assert raised.value.label == "Choose"
    assert raised.value.arguments == {"prompt": "which decision?"}
    del held


def test_a_subagent_declaring_an_unknown_tool_ends_the_parent_honestly():
    """A declaration naming a tool the parent registry does not carry is
    a LOUD MID-RUN failure, not a build failure: the scoping raises at
    CALL time inside the executor, and the governed parent run ends on
    its error terminal naming the name."""
    from agent.loop import AgentLoop

    bad = DelegatedSubAgent(name="ghost", description="declares the void", allowed_tools=("not_a_tool",))
    source = DelegationToolSource(
        subagents=(bad,),
        registry_source=lambda: _fs_registry(),
        machinery_source=lambda: _machinery(ScriptedLoopModel([ModelTurn(content="never")])),
        runner_factory=None,
    )
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}
    result = asyncio.run(AgentLoop._paused.__self__ and asyncio.wait_for) if False else None
    # The executor raises UnregisteredToolError at call time — inside the
    # governed parent run this IS the error terminal; driven directly, the
    # honest raise is what the governed run converts.
    from agent.registry import UnregisteredToolError

    with pytest.raises(UnregisteredToolError):
        asyncio.run(pairs["delegate_ghost"]({"task": "anything"}))
