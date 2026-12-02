# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The wire-contract proof (SPIKE-ONLY): EVERY runtime in ALL_RUNTIMES
(the reference loop, the pydantic-ai adapter, the deep-agents adapter),
over the SAME scripted turns, must produce the same EVENT streams — the
seam's promise ("a harness swap without renaming anything") read at the
wire: the BFF's frames are the events' projections, so equal event
sequences = equal wire. Driven through the same governed wiring the
core-guarantees suite uses."""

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
    multihop_turns,
)

from agent.loop import AgentLoop  # noqa: E402
from capabilities.contract import AuthorizedRepo  # noqa: E402

AUTHORIZED_REPOS = (AuthorizedRepo(repo_id="r-1", graph_name="G"),)

ALL_RUNTIMES = (
    AgentLoop(),
    pydantic_ai_driver.PydanticAiLoop(),
    deep_agents_driver.DeepAgentsLoop(),
)


def _kinds(collector):
    return [event.kind.value for event in collector]


def _stream(runtime):
    """One governed run over the multihop script with the named runtime —
    the model double is per-run (each runtime consumes the script).
    Returns the event kinds AND the scripted model's recorded requests
    (the message shapes each runtime fed the model)."""
    scripted = ScriptedLoopModel(list(multihop_turns(answer="the answer")))
    runner, collector, _monitor, _verifier = _governed_loop(
        scripted,
        AgentFakePort(search_result=canned_search_result(), read_result=canned_read_result()),
        authorized_repos=AUTHORIZED_REPOS,
        runtime=runtime,
    )
    asyncio.run(runner.run("a question"))
    return [(event.kind.value, event.payload) for event in collector], scripted.requests


def _kinds_only(events):
    return [kind for kind, _payload in events]


def roles(messages):
    """The role sequence of one recorded request — tool-call envelopes are
    compared by (name, id), tool RESULTS carry their call id (the model
    correlates a result with its request through it), the payload by role
    only (the harnesses may serialise whitespace differently; the CONTRACT
    is the shape)."""
    shape = []
    for message in messages:
        if message.get("role") == "assistant" and message.get("tool_calls"):
            # The envelope carries the ARGUMENTS (as-serialized json) — the
            # model's asks must byte-match, not just the names.
            shape.append(
                (
                    "assistant",
                    tuple((c["function"]["name"], c["id"], c["function"]["arguments"]) for c in message["tool_calls"]),
                )
            )
        elif message.get("role") == "tool":
            shape.append(("tool", message.get("tool_call_id"), message.get("content")))
        else:
            shape.append((message.get("role"), message.get("content")))
    return shape


def tool_definitions(requests):
    """The sorted tool-name list the harness fed the model per request —
    a harness that leaks its own surface (filesystem, sub-agents) beside
    the declared set diverges here."""
    return tuple(sorted(t["function"]["name"] for t in requests[0]["tool_definitions"]))


def test_the_three_runtimes_produce_the_same_event_stream_on_a_multihop_run():
    streams = {}
    for runtime in ALL_RUNTIMES:
        streams[runtime.runtime_id] = _stream(runtime)
    reference_events, reference_requests = streams[AgentLoop.runtime_id]
    # The BFF frames project the events' PAYLOADS — kinds alone would let a
    # payload mutation (a tool's arguments, a verdict) through green.
    for runtime_id, (events, _requests) in streams.items():
        assert events == reference_events, f"\n{runtime_id}: {events}\nreference: {reference_events}"
    assert any(kind == "run_finished" for kind, _payload in reference_events)
    # The MESSAGE shapes agree too — the same role sequence with the same
    # tool-call envelopes reaches the model whichever harness drives it
    # (the scripted double ignores the content, so only THIS assertion
    # pins the prompt shape).
    reference_shapes = [roles(m["messages"]) for m in reference_requests]
    for runtime_id, (_events, requests) in streams.items():
        shapes = [roles(m["messages"]) for m in requests]
        assert shapes == reference_shapes, f"\n{runtime_id}: {shapes}\nreference: {reference_shapes}"
    # The TOOL definitions agree too — the declared set only, byte-equal
    # (a harness that leaks its own surface beside the declared tools
    # diverges here even though its event stream looks identical).
    reference_tools = tool_definitions(reference_requests)
    for runtime_id, (_events, requests) in streams.items():
        assert tool_definitions(requests) == reference_tools, (
            f"\n{runtime_id}: {tool_definitions(requests)}\nreference: {reference_tools}"
        )


def test_all_runtimes_finish_answered_with_the_same_final_text():
    for runtime in ALL_RUNTIMES:
        runner, collector, _monitor, _verifier = _governed_loop(
            ScriptedLoopModel(list(multihop_turns(answer="the answer"))),
            AgentFakePort(search_result=canned_search_result(), read_result=canned_read_result()),
            runtime=runtime,
        )
        result = asyncio.run(runner.run("a question"))
        kinds = _kinds(collector)
        assert result.outcome == "answered", f"{runtime.runtime_id}: {kinds}"
        assert result.final_text == "the answer"


def test_budget_exhaustion_parity_between_the_runtimes():
    """A one-model-call budget over a two-call script: every runtime ends
    budget_exhausted with the SAME call count — the adapter's budget gates
    (begin_step/check_tokens/take_model_call) cannot be dropped without
    this diverging."""
    from conftest import run_budget

    outcomes = {}
    for runtime in ALL_RUNTIMES:
        runner, collector, monitor, _verifier = _governed_loop(
            ScriptedLoopModel(list(multihop_turns(answer="the answer"))),
            AgentFakePort(search_result=canned_search_result(), read_result=canned_read_result()),
            authorized_repos=AUTHORIZED_REPOS,
            budget=run_budget(max_model_calls=1),
            runtime=runtime,
        )
        result = asyncio.run(runner.run("a question"))
        outcomes[runtime.runtime_id] = (result.outcome, monitor.model_calls)
    values = list(outcomes.values())
    assert len(set(values)) == 1, outcomes
    assert values[0][0] == "budget_exhausted"
    assert values[0][1] == 1
