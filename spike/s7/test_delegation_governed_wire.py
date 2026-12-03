# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The governed delegation through the three-way gate: the delegation is
PORT-NATIVE — the `delegate_worker` tool is a registry definition whose
executor runs the governed child from the RUN'S OWN machinery — so every
runtime produces the SAME wire on the same delegation script. The
harness swap promise holds on the delegation like on everything else:
the same events, the same attributed child, the same answer."""

import asyncio
import sys
import types
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parents[2] / "components" / "agent-service"
for entry in (str(SERVICE_ROOT), str(SERVICE_ROOT / "tests")):
    if entry not in sys.path:
        sys.path.insert(0, entry)

import deep_agents_driver  # noqa: E402
import pydantic_ai_driver  # noqa: E402
from agent.delegation import DelegatedSubAgent, DelegationToolSource  # noqa: E402
from agent.registry import ToolRegistry  # noqa: E402
from agent.sources import RunFilesystemToolSource  # noqa: E402
from capabilities.contract import AuthorizedRepo, OperationBudget  # noqa: E402
from capabilities.model import ModelTurn, ToolCallRequest  # noqa: E402
from conftest import AgentFakePort, ScriptedLoopModel, _governed_loop  # noqa: E402

from agent.loop import AgentLoop  # noqa: E402

BUDGET = OperationBudget(timeout_ms=20000, max_results=5, max_result_bytes=262144)
AUTHORIZED_REPOS = (AuthorizedRepo(repo_id="r-1", graph_name="G"),)
WORKER = DelegatedSubAgent(name="worker", description="does the delegated work", allowed_tools=("runfs_read",))


def _delegation_registry_builder():
    """The registry builder the gate hands _governed_loop: the parent
    registry carries the governed fs read AND the delegation tool; the
    delegation's lazy holder resolves to the RUN'S OWN machinery when the
    builder is invoked (after the monitor/token/emitter exist)."""
    fs = RunFilesystemToolSource(BUDGET)

    def build(monitor, token, emitter, model_client):
        registry = ToolRegistry()
        for definition, executor in fs.tools(type("Ctx", (), {"user_id": "gate-user"}), None):
            if definition.name == "runfs_read":
                registry.register(definition, executor)
        machinery = types.SimpleNamespace(monitor=monitor, token=token, emitter=emitter, model=model_client)
        source = DelegationToolSource(
            subagents=(WORKER,),
            registry_source=lambda: registry,
            machinery_source=lambda: machinery,
            runner_factory=None,
            operation_budget=BUDGET,
        )
        for definition, executor in source.tools(type("Ctx", (), {"user_id": "gate-user"}), None):
            registry.register(definition, executor)
        return registry

    return build


def _turns():
    return [
        ModelTurn(
            tool_calls=(
                ToolCallRequest(
                    call_id="del-1",
                    name="delegate_worker",
                    arguments={"task": "read the notes and answer"},
                ),
            )
        ),
        ModelTurn(content="the child's answer"),
        ModelTurn(content="the delegated work is done"),
    ]


def test_the_delegation_produces_the_same_events_from_every_runtime():
    streams = {}
    for runtime in (
        AgentLoop(),
        pydantic_ai_driver.PydanticAiLoop(),
        deep_agents_driver.DeepAgentsLoop(),
    ):
        holder = {}

        def build(monitor, token, emitter, model_client, holder=holder):
            registry = _delegation_registry_builder()(monitor, token, emitter, model_client)
            holder["registry"] = registry
            return registry

        scripted = ScriptedLoopModel(_turns())
        runner, collector, _monitor, _verifier = _governed_loop(
            scripted,
            AgentFakePort(search_result=None, read_result=None),
            authorized_repos=AUTHORIZED_REPOS,
            runtime=runtime,
            registry_builder=build,
        )
        result = asyncio.run(runner.run("delegate the work"))
        holder["result"] = result
        holder["events"] = [(event.kind.value, dict(event.payload)) for event in collector]
        streams[runtime.runtime_id] = holder

    reference = streams["custom-minimal-loop"]
    for runtime_id, stream in streams.items():
        assert stream["result"].outcome == "answered", f"{runtime_id}: {stream['result'].outcome}"
        # The final TEXT is the GOVERNANCE's on every runtime (no retrieval
        # ran, so the abstention posture speaks — identically): the parity
        # claim is the equality across runtimes, never a literal.
        assert stream["result"].final_text == reference["result"].final_text
        assert stream["events"] == reference["events"], (
            f"\n{runtime_id}: {stream['events']}\nreference: {reference['events']}"
        )

    # The delegation's own call rode as a top-level tool event (no
    # attribution — the PARENT made it), and the tool result carries the
    # child's answer.
    delegate_started = [payload for kind, payload in reference["events"] if kind == "tool_call_started"]
    assert delegate_started and delegate_started[0]["name"] == "delegate_worker"
    assert "owner" not in delegate_started[0]
    delegate_finished = [payload for kind, payload in reference["events"] if kind == "tool_call_finished"]
    assert delegate_finished and "the child's answer" in str(delegate_finished[0])
    # No text_message of the CHILD rode the parent's wire (the child's own
    # answer travels as the tool result, per the attributed-emitter
    # contract) — the only text_message_content is the governance's.
    assert sum(1 for kind, _p in reference["events"] if kind == "text_message_content") == 1
