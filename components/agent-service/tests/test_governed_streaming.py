# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The governed run with the stream sink armed: the wire shape.

The pins: an ARMED run whose deltas were delivered suppresses the
whole-text ``text_message_content`` (the client saw the deltas live — a
second whole-text event would duplicate the answer), keeps the pinned
order (started → contents → finished → verdict → run_finished), and
delivers the same ``final_text``; an ARMED run whose deltas the gate held
takes TODAY'S exact shape (the standard insufficiency message as one
whole-text event — zero characters of the replaced draft ever streamed);
an UNARMED run is byte-identical to the pre-streaming seam (the existing
governed-flow suite pins that; the unarmed case here is the control).
"""

import asyncio

from conftest import (
    AgentFakePort,
    _governed_loop,
    canned_read_result,
    canned_search_result,
    multihop_turns,
)

from agent.verification import INSUFFICIENCY_RESPONSE
from capabilities.contract import AuthorizedRepo, OutcomeCode, ReadSourceResult

AUTHORIZED_REPOS = (AuthorizedRepo(repo_id="r-1", graph_name="G"),)

ANSWER = "The grievance process takes thirty days."


class _StreamingScriptedModel:
    """The scripted loop model with the adapter's streaming shape: every
    TEXT turn fires its content through ``on_delta`` in fragments as it
    would on the wire; tool-call turns carry no content and fire none."""

    def __init__(self, turns, fragment=6):
        self._turns = list(turns)
        self._fragment = fragment

    async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None, on_delta=None):
        if not self._turns:
            raise AssertionError("the scripted model ran out of turns")
        turn = self._turns.pop(0)
        if on_delta is not None and turn.content:
            for i in range(0, len(turn.content), self._fragment):
                on_delta(turn.content[i : i + self._fragment])
        return turn


def _successful_port():
    return AgentFakePort(search_result=canned_search_result(), read_result=canned_read_result())


def _streaming_script(answer=ANSWER):
    # The loop model's script: search → read → final answer (the shared
    # turn shapes), the answer turn streaming its content like the
    # adapter does.
    return _StreamingScriptedModel(multihop_turns(answer=answer))


def _kinds(collector):
    return [event.kind.value for event in collector]


def _texts(collector):
    return [event.payload["text"] for event in collector if event.kind.value == "text_message_content"]


def test_a_delivered_stream_suppresses_the_whole_text_and_keeps_the_order():
    port = _successful_port()
    loop, collector, _, _ = _governed_loop(_streaming_script(), port, stream=True, authorized_repos=AUTHORIZED_REPOS)

    result = asyncio.run(loop.run("How are complaints handled?"))

    assert result.outcome == "answered"
    kinds = _kinds(collector)
    # The whole-text event did NOT ride again: the client's texts are the
    # streamed fragments, not the answer twice.
    texts = _texts(collector)
    assert texts != [ANSWER]
    assert "".join(texts) == ANSWER
    # The pinned order survives: started once, before the fragments;
    # finished after the last fragment; verdict after finished; terminal last.
    assert kinds.count("text_message_started") == 1
    assert kinds.index("text_message_started") < kinds.index("text_message_content")
    finished = kinds.index("text_message_finished")
    assert kinds[finished - 1] == "text_message_content"
    assert kinds[finished + 1] == "verdict"
    assert kinds[-1] == "run_finished"
    # The run's record carries what the client received.
    assert result.final_text == ANSWER


def test_a_held_stream_takes_todays_exact_insufficiency_shape():
    """Gate required for the whole run (the search answered nothing): the
    sink held every delta, and the wire shows the standard message as ONE
    whole-text event — the pre-streaming shape, byte for byte."""
    port = AgentFakePort(
        search_result=canned_search_result(outcome=OutcomeCode.INSUFFICIENT_EVIDENCE, hits=()),
        read_result=ReadSourceResult(outcome=OutcomeCode.INSUFFICIENT_EVIDENCE),
    )
    loop, collector, _, _ = _governed_loop(
        _streaming_script(answer="The draft."), port, stream=True, authorized_repos=AUTHORIZED_REPOS
    )

    result = asyncio.run(loop.run("How are complaints handled?"))

    assert result.final_text == INSUFFICIENCY_RESPONSE
    assert _texts(collector) == [INSUFFICIENCY_RESPONSE]
    kinds = _kinds(collector)
    assert kinds[kinds.index("verdict") - 1] == "text_message_finished"


def test_the_unarmed_run_keeps_the_whole_text_shape():
    port = _successful_port()
    loop, collector, _, _ = _governed_loop(_streaming_script(), port, stream=False, authorized_repos=AUTHORIZED_REPOS)

    result = asyncio.run(loop.run("How are complaints handled?"))

    assert result.final_text == ANSWER
    # No sink armed: the model's on_delta stayed None, so nothing streamed
    # and the whole-text event rode exactly once — the pre-streaming seam.
    assert _texts(collector) == [ANSWER]
    kinds = _kinds(collector)
    assert kinds.count("text_message_started") == 1
    assert kinds.count("text_message_content") == 1
