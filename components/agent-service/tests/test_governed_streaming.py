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
    ScriptedLoopModel,
    _governed_loop,
    build_registry,
    canned_read_result,
    canned_search_result,
    multihop_turns,
    run_budget,
)

from agent.budget import RunBudgetMonitor
from agent.cancellation import CancellationToken
from agent.events import EventEmitter
from agent.runtime import build_run_inputs
from agent.stream_sink import AnswerStreamSink
from agent.verification import INSUFFICIENCY_RESPONSE
from capabilities.contract import AuthorizedRepo, OutcomeCode, ReadSourceResult
from capabilities.model import ModelTurn, ToolCallRequest

AUTHORIZED_REPOS = (AuthorizedRepo(repo_id="r-1", graph_name="G"),)

ANSWER = "The grievance process takes thirty days."


class _StreamingScriptedModel:
    """The scripted loop model with the adapter's streaming shape: every
    turn's content fires through ``on_delta`` in fragments as it would on
    the wire — INCLUDING a tool-call turn whose text rides beside the
    calls (the adapter streams every content delta; the reference loop's
    preambles are real)."""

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


# ---------------------------------------------------------------------
# The mid-run gate flip: the replaced text must still reach the client
# ---------------------------------------------------------------------


class _RequiredGateVerifier:
    """The verifier double carrying ONE fact: whether the ledger's state
    requires the insufficiency response. Its finalize answers the
    tri-state projection the governed run emits (unverified — the judge
    skipped)."""

    def __init__(self, required=True):
        self._required = required

    def insufficiency_decision(self):
        return {"required": self._required, "reasons": [] if not self._required else ["no_successful_retrieval"]}

    async def finalize(self, answer_text):
        from agent.verification import VERDICT_UNVERIFIED

        return _StaticVerdict(VERDICT_UNVERIFIED)


class _StaticVerdict:
    def __init__(self, status):
        self._status = status

    def payload(self):
        return {"grounding_status": self._status, "judge": {"ran": False}}


class _ScriptedRuntime:
    """The runtime double: one answered result carrying its draft."""

    runtime_id = "scripted"
    delivers_declared_output = False

    def __init__(self, draft):
        self._draft = draft

    async def run(self, inputs):
        from agent.runtime import RunResult

        return RunResult.from_monitor(inputs.monitor, "answered", final_text=self._draft)


def _flip_scenarios():
    """The governed run's parts for the flip scenario: a sink that already
    streamed a preamble (a gate-false turn), a runtime whose draft differs
    from it, and the gate that requires the standard message."""
    collector: list = []
    emitter = EventEmitter(run_id="run-1", sink=collector.append)
    sink = AnswerStreamSink(emitter, gate=None)
    sink.on_delta("the streamed preamble")
    inputs = build_run_inputs(
        question="q",
        instruction="i",
        registry=build_registry(()),
        monitor=RunBudgetMonitor(run_budget()),
        token=CancellationToken(),
        emitter=emitter,
        model_client=ScriptedLoopModel(()),
        stream_sink=sink,
    )
    return inputs, sink, collector


def test_a_replaced_draft_reaches_the_client_even_after_a_streamed_turn():
    """The mid-run flip: a preamble streamed while the gate was false,
    then the gate turns required and the draft is replaced. The client
    saw the preamble — it must ALSO see the standard message (the
    suppression fires only when the stream carried THIS text), with no
    second ``started`` event."""
    from agent.governance import governed_run

    inputs, sink, collector = _flip_scenarios()
    result = asyncio.run(
        governed_run(_ScriptedRuntime("the draft"), inputs, verifier=_RequiredGateVerifier(), stream_sink=sink)
    )

    assert result.outcome == "answered"
    assert result.final_text == INSUFFICIENCY_RESPONSE
    texts = _texts(collector)
    assert texts == ["the streamed preamble", INSUFFICIENCY_RESPONSE]
    kinds = _kinds(collector)
    assert kinds.count("text_message_started") == 1
    assert kinds[kinds.index("verdict") - 1] == "text_message_finished"


def test_the_streamed_answer_suppresses_only_its_own_text():
    """The normal streamed run: what the sink streamed IS the delivered
    text — the whole-text content stays suppressed and the wire shows the
    fragments only."""
    from agent.governance import governed_run

    collector: list = []
    emitter = EventEmitter(run_id="run-1", sink=collector.append)
    sink = AnswerStreamSink(emitter, gate=None)
    sink.on_delta("The ")
    sink.on_delta("answer.")
    inputs = build_run_inputs(
        question="q",
        instruction="i",
        registry=build_registry(()),
        monitor=RunBudgetMonitor(run_budget()),
        token=CancellationToken(),
        emitter=emitter,
        model_client=ScriptedLoopModel(()),
        stream_sink=sink,
    )
    result = asyncio.run(
        governed_run(
            _ScriptedRuntime("The answer."), inputs, verifier=_RequiredGateVerifier(required=False), stream_sink=sink
        )
    )

    assert result.outcome == "answered"
    assert _texts(collector) == ["The ", "answer."]


def test_a_preamble_turn_does_not_duplicate_the_final_answer():
    """A tool-call turn may carry text beside the calls — the reference
    loop's preambles are real, and the adapter streams them. The
    suppression is PER TURN: the final answer streamed live must be
    suppressed exactly once (what the client saw = the preamble + the
    fragments, never a second whole copy of the answer)."""
    # Turn 2 (the read) carries a preamble beside its tool call.
    turns = list(multihop_turns(answer=ANSWER))
    turns[1] = ModelTurn(
        tool_calls=(ToolCallRequest(call_id="call-2", name="read_source", arguments={"target": {"file_id": "f-1"}}),),
        content="Let me read that document.",
    )
    port = _successful_port()
    loop, collector, _, _ = _governed_loop(
        _StreamingScriptedModel(turns), port, stream=True, authorized_repos=AUTHORIZED_REPOS
    )

    result = asyncio.run(loop.run("How are complaints handled?"))

    assert result.outcome == "answered"
    assert result.final_text == ANSWER
    texts = _texts(collector)
    # The preamble streamed, then the answer streamed — and the whole-text
    # emission did NOT repeat the answer on top of its own fragments.
    assert texts.count(ANSWER) == 0
    assert "".join(texts) == "Let me read that document." + ANSWER


def test_a_failed_stream_ends_in_the_run_error_never_a_text_terminal():
    """The wire shape of a stream that fails mid-run (the adapter raises
    the typed transient after deltas already reached the client): the run
    ends ``run_error`` — no ``text_message_finished``, no verdict, no
    whole-text fabrication after the partial fragments. The BFF maps this
    to its error teardown (the client keeps the fragments and the error
    frame)."""

    class _FailsAfterStreaming(ScriptedLoopModel):
        """The scripted model: the search turn runs normally (the ledger
        grows, the gate opens), then the answer turn streams one delta and
        dies mid-call — the adapter's typed transient on a mid-generation
        engine failure."""

        async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None, on_delta=None):
            if not self._turns:
                raise AssertionError("the scripted model ran out of turns")
            turn = self._turns.pop(0)
            if turn.content:
                if on_delta is not None:
                    on_delta(turn.content[:5])
                from capabilities.adapters.vllm.vllm import VllmTransientError

                raise VllmTransientError("the generation stream carried an error: engine died mid-generation")
            return turn

    port = _successful_port()
    loop, collector, _, _ = _governed_loop(
        _FailsAfterStreaming(multihop_turns(answer=ANSWER)), port, stream=True, authorized_repos=AUTHORIZED_REPOS
    )

    result = asyncio.run(loop.run("How are complaints handled?"))

    assert result.outcome == "error"
    assert result.final_text is None
    kinds = _kinds(collector)
    # The partial fragments are on the wire; the terminal is the honest
    # error — never a text-message completion of an answer that failed.
    assert "text_message_started" in kinds
    assert "text_message_content" in kinds
    assert "text_message_finished" not in kinds
    assert "verdict" not in kinds
    assert kinds[-1] == "run_error"
