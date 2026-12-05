# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The bounded client's streaming pass-through and the assembly knob.

The bounded client is the ONE seam the loop runtime's model calls cross:
the ``on_delta`` side-channel rides it at per-run construction, so every
model call of the loop streams its text deltas into the run's sink while
the pipeline executors and the judge (which hold the RAW client, not the
bounded one) stay on the whole-body path — a pipeline's JSON shapes and
the judge's verdict JSON never reach the chat as deltas.
"""

import asyncio

from conftest import run_budget

from agent.budget import RunBudgetMonitor
from agent.cancellation import CancellationToken
from agent.events import EventEmitter
from agent.registry import build_registry
from agent.runtime import BoundedModelClient, build_run_inputs
from capabilities.model import ModelTurn


class _RecordingClient:
    """The inner client: records how it was called, answers one turn."""

    def __init__(self):
        self.calls: list[dict] = []

    async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None, on_delta=None):
        self.calls.append({"on_delta": on_delta, "response_format": response_format})
        return ModelTurn(content="whole")


def test_the_bounded_client_forwards_the_sink_to_every_model_call():
    inner = _RecordingClient()
    monitor = RunBudgetMonitor(run_budget())

    async def _delta(text):
        pass

    bounded = BoundedModelClient(inner, monitor, on_delta=_delta)
    asyncio.run(bounded.complete([{"role": "user", "content": "q"}], ()))

    assert inner.calls[0]["on_delta"] is _delta


def test_the_unarmed_bounded_client_forwards_none():
    inner = _RecordingClient()
    monitor = RunBudgetMonitor(run_budget())

    bounded = BoundedModelClient(inner, monitor)
    asyncio.run(bounded.complete([{"role": "user", "content": "q"}], ()))

    assert inner.calls[0]["on_delta"] is None


def test_build_run_inputs_carries_on_delta_into_the_bounded_client():
    """The assembly's one wiring: the sink's callable rides the builder,
    so a hand-assembled inputs cannot forget the bound OR the stream."""

    async def _delta(text):
        pass

    captured: dict = {}

    class _Client(_RecordingClient):
        async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None, on_delta=None):
            captured["on_delta"] = on_delta
            return ModelTurn(content="whole")

    inputs = build_run_inputs(
        question="q",
        instruction="i",
        registry=build_registry(()),
        monitor=RunBudgetMonitor(run_budget()),
        token=CancellationToken(),
        emitter=EventEmitter(run_id="run-1", sink=lambda event: None),
        model_client=_Client(),
        on_delta=_delta,
    )
    asyncio.run(inputs.model.complete([{"role": "user", "content": "q"}], ()))

    assert captured["on_delta"] is _delta
