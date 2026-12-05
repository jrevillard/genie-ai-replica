# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The answer stream sink: the delta side-channel's delivery policy.

The sink is where the adapter's deltas become wire events — and where the
insufficiency gate's reach is decided. The contract: an UNGATED sink
streams every delta live (``text_message_started`` once, then one
``text_message_content`` per delta — the BFF frame writer is already
delta-shaped); a GATED sink re-reads the gate on EVERY delta and holds
the deltas of a turn whose ledger state requires the insufficiency
response (the held call completes normally — no abort, no budget
anomaly; governance delivers the standard message on the whole-text path
exactly as before, and zero characters of the replaced draft ever reach
the client). The gate re-read is per delta on purpose: the ledger is
frozen across a text turn, so within one turn the decision cannot flip —
and across turns the fresh read is what keeps a pre-answer turn's
preamble from streaming into a run the gate later condemns.
"""

import asyncio

from agent.events import EventEmitter
from agent.stream_sink import AnswerStreamSink


def _sink(collector, gate=None):
    return AnswerStreamSink(EventEmitter(run_id="run-1", sink=collector.append), gate=gate)


def _fire(sink, deltas):
    async def _run():
        for delta in deltas:
            sink.on_delta(delta)

    asyncio.run(_run())


def _kinds(collector):
    return [event.kind.value for event in collector]


def _texts(collector):
    return [event.payload["text"] for event in collector if event.kind.value == "text_message_content"]


def test_ungated_deltas_stream_started_then_one_content_per_delta():
    collector: list = []
    sink = _sink(collector)

    _fire(sink, ["Hel", "lo wo", "rld"])

    assert _kinds(collector) == [
        "text_message_started",
        "text_message_content",
        "text_message_content",
        "text_message_content",
    ]
    assert _texts(collector) == ["Hel", "lo wo", "rld"]
    assert sink.started and sink.streamed == "Hello world"


def test_a_required_gate_holds_every_delta_and_emits_nothing():
    """The gate-required turn streams NOTHING: the drafted text the gate
    will replace never reaches the client, the call completes normally
    (the budget and the tool flow stay today-shaped), and governance
    delivers the standard message on its own path."""
    collector: list = []
    sink = _sink(collector, gate=lambda: {"required": True, "reasons": ["no_retrieval"]})

    _fire(sink, ["Hel", "lo wo", "rld"])

    assert collector == []
    assert not sink.started and sink.streamed == ""


def test_the_gate_is_re_read_on_every_delta():
    """A provisional decision per delta: the first deltas of a run whose
    ledger has not grown yet are held, and the deltas after the first
    successful retrieval stream — the fresh read is what keeps the hold
    from outliving the evidence it was based on."""
    collector: list = []
    reads = {"n": 0}

    def _gate():
        reads["n"] += 1
        return {"required": reads["n"] <= 2, "reasons": []}

    sink = _sink(collector, gate=_gate)

    _fire(sink, ["a", "b", "c", "d"])

    assert _texts(collector) == ["c", "d"]
    assert sink.turn_streamed == "cd"


def test_the_started_event_fires_once_across_turns():
    """Several turns stream into ONE started/content/finished shape: the
    sink carries no per-turn state — the started flag is the only
    lifecycle it owns."""
    collector: list = []
    sink = _sink(collector)

    _fire(sink, ["Let me check."])
    _fire(sink, ["The answer."])

    assert _kinds(collector).count("text_message_started") == 1
    assert _texts(collector) == ["Let me check.", "The answer."]
