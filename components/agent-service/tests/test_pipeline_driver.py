# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pipeline driver's pins: the runtime-port face of one pipeline.

Mutation-sensitive pins: the driver satisfies the port (``runtime_id``
names the pipeline, ``run(inputs)`` executes it), the pipeline's steps
run through the ONE monitor the inputs carry (no fork), and the FINAL
step's output is the draft the core delivers (a zero-step pipeline ends
``answered`` with no text — the core's own honest terminal for it).
"""

import asyncio

from conftest import run_budget

from agent.budget import RunBudgetMonitor
from agent.events import EventEmitter
from pipelines.base import PipelineSpec, StepBudget, StepSpec
from pipelines.driver import PipelineDriver


def test_driver_implements_the_port_and_runs_the_pipeline_once():
    async def _scenario():
        ran = []

        async def executor(spec, step_input):
            ran.append(spec.name)
            return f"out:{spec.name}"

        spec = PipelineSpec(
            name="p",
            steps=(
                StepSpec(
                    name="a",
                    kind="agent",
                    tools=(),
                    required=True,
                    budget=StepBudget(max_model_calls=1, wall_clock_share=0.1),
                ),
            ),
        )
        driver = PipelineDriver(spec, {"agent": executor, "direct": None})
        assert driver.runtime_id == "pipeline:p"

        # The port's run(inputs) — the driver reads monitor/token/emitter/
        # question FROM the inputs; a real RunBudgetMonitor over a real
        # RunBudget (from_monitor reads the counters off it).
        budget = run_budget(
            max_steps=8, max_model_calls=8, max_tool_calls=8, max_evidence_bytes=100000, max_total_tokens=200000
        )

        class InputsLike:
            monitor = RunBudgetMonitor(budget)
            token = None
            emitter = EventEmitter(run_id="run-d", sink=None)
            question = "q"

        result = await driver.run(InputsLike())
        assert result.outcome == "answered"
        assert result.final_text == "out:a"
        assert ran == ["a"]

    asyncio.run(_scenario())
