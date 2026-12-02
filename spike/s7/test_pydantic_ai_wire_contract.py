# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The wire-contract proof (SPIKE-ONLY): the pydantic-ai runtime and the
custom loop, over the SAME scripted turns, must produce the same EVENT
streams — the seam's promise ("a harness swap without renaming anything")
read at the wire: the BFF's frames are the events' projections, so equal
event sequences = equal wire. Driven through the same governed wiring the
core-guarantees suite uses."""

import asyncio
import sys
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parents[2] / "components" / "agent-service"
for entry in (str(SERVICE_ROOT), str(SERVICE_ROOT / "tests")):
    if entry not in sys.path:
        sys.path.insert(0, entry)

import pydantic_ai_driver  # noqa: E402
from agent.loop import AgentLoop  # noqa: E402
from capabilities.contract import AuthorizedRepo  # noqa: E402
from conftest import (  # noqa: E402
    AgentFakePort,
    ScriptedLoopModel,
    _governed_loop,
    canned_read_result,
    canned_search_result,
    multihop_turns,
)


AUTHORIZED_REPOS = (AuthorizedRepo(repo_id="r-1", graph_name="G"),)


def _kinds(collector):
    return [event.kind.value for event in collector]


def _stream(runtime):
    """One governed run over the multihop script with the named runtime —
    the model double is per-run (each runtime consumes the script)."""
    runner, collector, _monitor, _verifier = _governed_loop(
        ScriptedLoopModel(list(multihop_turns(answer="the answer"))),
        AgentFakePort(search_result=canned_search_result(), read_result=canned_read_result()),
        authorized_repos=AUTHORIZED_REPOS,
        runtime=runtime,
    )
    asyncio.run(runner.run("a question"))
    return _kinds(collector)


def test_the_two_runtimes_produce_the_same_event_stream_on_a_multihop_run():
    custom = _stream(AgentLoop())
    spike = _stream(pydantic_ai_driver.PydanticAiLoop())
    assert custom == spike, f"\ncustom: {custom}\nspike:  {spike}"
    assert "run_finished" in custom


def test_both_runtimes_finish_answered_with_the_same_final_text():
    for runtime in (AgentLoop(), pydantic_ai_driver.PydanticAiLoop()):
        runner, collector, _monitor, _verifier = _governed_loop(
            ScriptedLoopModel(list(multihop_turns(answer="the answer"))),
            AgentFakePort(search_result=canned_search_result(), read_result=canned_read_result()),
            runtime=runtime,
        )
        result = asyncio.run(runner.run("a question"))
        kinds = _kinds(collector)
        assert result.outcome == "answered", f"{runtime.runtime_id}: {kinds}"
        assert result.final_text == "the answer"
