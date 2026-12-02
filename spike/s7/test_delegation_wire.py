# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The delegation scenario through the substep channel: a deep-agents run
that delegates to a sub-agent reports the sub-graph's model turns as
SUBSTEPS on the run's own wire — the same step kinds the pipeline runner
uses, carrying the attribution (`owner` = the sub-agent's name, `depth`
= the nesting). The harness's delegation tool is NOT a declared core
tool: its execution emits no core tool events (it runs outside the
dispatcher — the governed-delegation issue owns that gap; this gate pins
the VISIBILITY half: the wire can see what used to be opaque). The
top-level turns of the same run carry no attribution, and the reference
loop's runs carry no substeps at all (pinned by the multihop parity
test's exact event equality)."""

import asyncio
import sys
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parents[2] / "components" / "agent-service"
for entry in (str(SERVICE_ROOT), str(SERVICE_ROOT / "tests")):
    if entry not in sys.path:
        sys.path.insert(0, entry)

import deep_agents_driver  # noqa: E402
from capabilities.contract import AuthorizedRepo  # noqa: E402
from capabilities.model import ModelTurn, ToolCallRequest  # noqa: E402
from conftest import (  # noqa: E402
    AgentFakePort,
    ScriptedLoopModel,
    _governed_loop,
    canned_read_result,
    canned_search_result,
)

from agent.loop import AgentLoop  # noqa: E402

AUTHORIZED_REPOS = (AuthorizedRepo(repo_id="r-1", graph_name="G"),)
WORKER = {
    "name": "worker",
    "description": "does the delegated work",
    "system_prompt": "do the delegated work",
    "tools": [],
}


def test_a_delegated_sub_graphs_turns_ride_the_wire_as_substeps():
    """Parent asks `task` → the worker sub-graph runs one model turn →
    parent answers. The wire carries ONE substep pair, owned by `worker`
    at depth 1 — the previously opaque child turn is now on the wire,
    through the same vocabulary the runner uses."""
    turns = [
        ModelTurn(
            tool_calls=(
                ToolCallRequest(
                    call_id="task-1",
                    name="task",
                    arguments={"description": "do the work", "subagent_type": "worker"},
                ),
            )
        ),
        ModelTurn(content="the worker did the work"),
        ModelTurn(content="the delegated work is done"),
    ]
    scripted = ScriptedLoopModel(turns)
    runner, collector, _monitor, _verifier = _governed_loop(
        scripted,
        AgentFakePort(search_result=canned_search_result(), read_result=canned_read_result()),
        authorized_repos=AUTHORIZED_REPOS,
        runtime=deep_agents_driver.DeepAgentsLoop(subagents=(WORKER,)),
    )
    result = asyncio.run(runner.run("delegate the work"))
    assert result.outcome == "answered", result.outcome
    substeps = [
        (kind.value, payload)
        for kind, payload in ((event.kind, event.payload) for event in collector)
        if kind.value in ("step_started", "step_finished")
    ]
    assert len(substeps) == 2, substeps
    started_kind, started_payload = substeps[0]
    assert started_kind == "step_started"
    assert started_payload["owner"] == "worker"
    assert started_payload["depth"] == 1
    assert started_payload["step"] == "model_call"
    finished_kind, finished_payload = substeps[1]
    assert finished_kind == "step_finished"
    assert finished_payload["status"] == "finished"
    assert finished_payload["owner"] == "worker"


def test_the_top_level_turns_of_the_same_run_carry_no_attribution():
    """The parent's own model turns (the first, the final) are top-level:
    no step event rides for them — the attribution names only what runs
    inside a delegated graph."""
    turns = [
        ModelTurn(
            tool_calls=(
                ToolCallRequest(
                    call_id="task-1",
                    name="task",
                    arguments={"description": "do the work", "subagent_type": "worker"},
                ),
            )
        ),
        ModelTurn(content="the worker did the work"),
        ModelTurn(content="the delegated work is done"),
    ]
    scripted = ScriptedLoopModel(turns)
    runner, collector, _monitor, _verifier = _governed_loop(
        scripted,
        AgentFakePort(search_result=canned_search_result(), read_result=canned_read_result()),
        authorized_repos=AUTHORIZED_REPOS,
        runtime=deep_agents_driver.DeepAgentsLoop(subagents=(WORKER,)),
    )
    asyncio.run(runner.run("delegate the work"))
    top_level = [
        event.payload
        for event in collector
        if event.kind.value in ("step_started", "step_finished") and event.payload.get("depth") != 1
    ]
    assert top_level == [], top_level


def test_the_reference_loop_emits_no_substeps_on_a_normal_run():
    """The reference loop has no delegation machinery: its runs carry no
    step events at all (the multihop parity test's exact equality pins
    this too — this pin states it in the delegation file's own
    vocabulary)."""
    scripted = ScriptedLoopModel([ModelTurn(content="the answer")])
    runner, collector, _monitor, _verifier = _governed_loop(
        scripted,
        AgentFakePort(search_result=canned_search_result(), read_result=canned_read_result()),
        authorized_repos=AUTHORIZED_REPOS,
        runtime=AgentLoop(),
    )
    result = asyncio.run(runner.run("a question"))
    assert result.outcome == "answered"
    assert not [event for event in collector if event.kind.value in ("step_started", "step_finished")]
