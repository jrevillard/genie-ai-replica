# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The bounded client's streaming pass-through and the assembly knob.

The bounded client is the ONE seam the loop runtime's model calls cross:
the ``on_delta`` side-channel rides it at per-run construction, so every
model call of the loop streams its text deltas into the run's sink while
the pipeline executors and the judge (which hold the RAW client, not the
bounded one) stay on the whole-body path — a pipeline's JSON shapes and
the judge's verdict JSON never reach the chat as deltas. The driver
runtimes (pydantic-ai, deep-agents) cross the SAME seam through
``AgentLoop._gated_model_turn`` — the parity pin at the bottom of this
file proves every runtime in ``RUNTIME_REGISTRY`` streams through it.
"""

import asyncio

import pytest
from conftest import run_budget

from agent.budget import RunBudgetMonitor
from agent.cancellation import CancellationToken
from agent.events import EventEmitter, EventKind
from agent.registry import build_registry
from agent.runtime import BoundedModelClient, build_run_inputs
from agent.runtimes import RUNTIME_REGISTRY
from agent.stream_sink import answer_stream_sink
from capabilities.model import ModelTurn


class _RecordingClient:
    """The inner client: records how it was called, answers one turn."""

    def __init__(self):
        self.calls: list[dict] = []

    async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None, on_delta=None):
        self.calls.append({"on_delta": on_delta, "response_format": response_format})
        return ModelTurn(content="whole")


class _SinkDouble:
    """The sink's shape the bounded client drives: begin_turn before the
    call, on_delta inside it."""

    def __init__(self):
        self.turns_begun = 0
        self.deltas: list[str] = []

    def begin_turn(self):
        self.turns_begun += 1

    def on_delta(self, text):
        self.deltas.append(text)


def test_the_bounded_client_signals_the_turn_and_forwards_the_sink():
    inner = _RecordingClient()
    monitor = RunBudgetMonitor(run_budget())
    sink = _SinkDouble()

    bounded = BoundedModelClient(inner, monitor, stream_sink=sink)
    asyncio.run(bounded.complete([{"role": "user", "content": "q"}], ()))

    assert sink.turns_begun == 1
    assert inner.calls[0]["on_delta"] == sink.on_delta


def test_build_run_inputs_carries_the_stream_sink_into_the_bounded_client():
    """The assembly's one wiring: the sink rides the builder, so a
    hand-assembled inputs cannot forget the bound OR the stream."""

    captured: dict = {}

    class _Client(_RecordingClient):
        async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None, on_delta=None):
            captured["on_delta"] = on_delta
            return ModelTurn(content="whole")

    sink = _SinkDouble()
    inputs = build_run_inputs(
        question="q",
        instruction="i",
        registry=build_registry(()),
        monitor=RunBudgetMonitor(run_budget()),
        token=CancellationToken(),
        emitter=EventEmitter(run_id="run-1", sink=lambda event: None),
        model_client=_Client(),
        stream_sink=sink,
    )
    asyncio.run(inputs.model.complete([{"role": "user", "content": "q"}], ()))

    assert captured["on_delta"] == sink.on_delta


# --- the driver runtimes' streaming parity -------------------------------

_DELTAS = ["The ", "corpus ", "says ", "hello."]


class _DeltaFiringClient:
    """The raw client the way the ARMED adapter behaves: every text delta
    of the answer fires ``on_delta`` during the call, and the returned
    turn is the identical whole text (the ``LoopModelClient`` contract)."""

    def __init__(self):
        self.armed_with = []

    async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None, on_delta=None):
        self.armed_with.append(on_delta)
        if on_delta is not None:
            for chunk in _DELTAS:
                on_delta(chunk)
        return ModelTurn(content="".join(_DELTAS), finish_reason="stop", prompt_tokens=100, completion_tokens=10)


@pytest.mark.parametrize(
    "runtime",
    [factory() for _, factory in sorted(RUNTIME_REGISTRY.items())],
    ids=lambda runtime: runtime.runtime_id,
)
def test_every_runtime_streams_its_answer_through_the_sink(runtime):
    """The wire contract's streaming claim, pinned for EVERY runtime the
    seam serves — derived from ``RUNTIME_REGISTRY`` itself, so a runtime
    registered later enters the pin instead of silently missing it: with
    the production wiring (the sink armed at assembly), a driver
    runtime's model call crosses the bounded client, the raw client is
    armed, and the answer reaches the wire token by token — one
    ``text_message_started``, one ``text_message_content`` per delta, and
    a per-turn join equal to the run's final text (the comparison
    governance's suppression reads). The driver runtimes are not
    second-class streamers: their parity rides the ONE bounded client,
    and this pin fails the day any runtime stops crossing it armed."""

    events = []
    emitter = EventEmitter(run_id="run-1", sink=events.append)
    sink = answer_stream_sink(emitter, None)
    client = _DeltaFiringClient()
    inputs = build_run_inputs(
        question="what does the corpus say?",
        instruction="answer from the corpus only",
        registry=build_registry(()),
        monitor=RunBudgetMonitor(run_budget()),
        token=CancellationToken(),
        emitter=emitter,
        model_client=client,
        stream_sink=sink,
    )
    result = asyncio.run(runtime.run(inputs))

    contents = [event.payload["text"] for event in events if event.kind is EventKind.TEXT_MESSAGE_CONTENT]
    started = [event for event in events if event.kind is EventKind.TEXT_MESSAGE_STARTED]
    assert client.armed_with == [sink.on_delta]
    assert contents == _DELTAS
    assert len(started) == 1
    assert "".join(contents) == result.final_text
