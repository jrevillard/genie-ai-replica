# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The run filesystem through the three-way wire gate: the governed
scratch tools behind every runtime must produce the SAME event streams
(the BFF's projection) and the SAME pause record — the harness swap
promise re-read on the fs surface. The read scenario's workspace is
pre-charged through the source's own executor (the same state the run
will read); the write scenario rides the approval fact the assembly
maps — every runtime pauses BEFORE the tool runs, emitting nothing."""

import asyncio
import sys
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parents[2] / "components" / "agent-service"
for entry in (str(SERVICE_ROOT), str(SERVICE_ROOT / "tests")):
    if entry not in sys.path:
        sys.path.insert(0, entry)

import deep_agents_driver  # noqa: E402
import pydantic_ai_driver  # noqa: E402
from conftest import (  # noqa: E402
    AgentFakePort,
    ScriptedLoopModel,
    _governed_loop,
    canned_read_result,
    canned_search_result,
)

from agent.loop import AgentLoop  # noqa: E402
from agent.registry import build_registry  # noqa: E402
from agent.sources import RunFilesystemToolSource  # noqa: E402
from capabilities.contract import AuthorizedRepo, CallerContext, OperationBudget  # noqa: E402
from capabilities.model import ModelTurn, ToolCallRequest  # noqa: E402

CONTEXT = CallerContext(user_id="u-1", authorized_graph_names=("GRAPH",))
BUDGET = OperationBudget(timeout_ms=20000, max_results=5, max_result_bytes=262144)
AUTHORIZED_REPOS = (AuthorizedRepo(repo_id="r-1", graph_name="G"),)
ALL_RUNTIMES = (
    AgentLoop(),
    pydantic_ai_driver.PydanticAiLoop(),
    deep_agents_driver.DeepAgentsLoop(),
)


def _fs_registry(*, approval_writes: bool):
    source = RunFilesystemToolSource(BUDGET)
    # Pre-charge the workspace through the source's OWN executor — the
    # same state the scripted run's tools will read.
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}
    asyncio.run(pairs["runfs_write"]({"path": "notes.md", "content": "the scratch content"}))
    approval = {name: "write" for name in ("runfs_write", "runfs_edit", "runfs_delete")} if approval_writes else {}
    return build_registry(source.tools(CONTEXT, None), approval=approval)


def _stream(runtime, registry, model_turns):
    scripted = ScriptedLoopModel(list(model_turns))
    runner, collector, _monitor, _verifier = _governed_loop(
        scripted,
        AgentFakePort(search_result=canned_search_result(), read_result=canned_read_result()),
        authorized_repos=AUTHORIZED_REPOS,
        registry=registry,
        runtime=runtime,
    )
    result = asyncio.run(runner.run("read my notes"))
    events = [(event.kind.value, event.payload) for event in collector]
    return result, events


def test_the_fs_read_produces_the_same_events_from_every_runtime():
    turns = [
        ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="runfs_read", arguments={"path": "notes.md"}),)),
        ModelTurn(content="the notes say: the scratch content"),
    ]
    streams = {}
    for runtime in ALL_RUNTIMES:
        result, events = _stream(runtime, _fs_registry(approval_writes=False), turns)
        assert result.outcome == "answered", f"{runtime.runtime_id}: {result.outcome}"
        streams[runtime.runtime_id] = events
    reference = streams[AgentLoop.runtime_id]
    for runtime_id, events in streams.items():
        assert events == reference, f"\n{runtime_id}: {events}\nreference: {reference}"
    finished = [payload for kind, payload in reference if kind == "tool_call_finished"]
    assert finished, "the fs read never finished"
    assert "the scratch content" in str(finished[-1])


def test_the_fs_write_pauses_identically_from_every_runtime():
    """The write family carries the approval fact: the graph stops before
    the tool runs — the paused record is the reference loop's builder,
    identical across runtimes, and NOTHING is emitted."""
    turns = [
        ModelTurn(
            tool_calls=(
                ToolCallRequest(call_id="call-1", name="runfs_write", arguments={"path": "new.md", "content": "x"}),
            )
        ),
        ModelTurn(content="never reached"),
    ]
    records = {}
    for runtime in ALL_RUNTIMES:
        result, events = _stream(runtime, _fs_registry(approval_writes=True), turns)
        assert result.outcome == "paused", f"{runtime.runtime_id}: {result.outcome}"
        assert result.paused.name == "runfs_write"
        assert result.pending_calls == (("runfs_write", {"path": "new.md", "content": "x"}),)
        records[runtime.runtime_id] = events
    reference = records[AgentLoop.runtime_id]
    for runtime_id, events in records.items():
        assert events == reference, f"\n{runtime_id}: {events}\nreference: {reference}"
    assert not [kind for kind, _payload in reference if kind.startswith("tool_call")], (
        "an approved-intercepted write must emit no tool events"
    )
