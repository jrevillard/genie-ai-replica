# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pipeline's typed vocabulary: specs, budgets, records.

A step is declared, never discovered. ``required`` and ``optional`` are
ADR agentic-006's failure contract: a required step's failure ends the
run with ``run_error`` (the runner raises :class:`PipelineStepError`,
which the core's envelope turns into the honest terminal); an optional
step is skipped and recorded. No silent fallback.

The declaration types (:class:`StepBudget`, :class:`PauseSpec`,
:class:`StepSpec`, :class:`PipelineSpec`) live in the seam
(``agent.kernel_contracts``) because a pack declares its pipeline row
against the kernel through that module only (ADR agentic-018 T3). They
are re-exported here so the core's callers keep their names, and a
second declaration cannot drift from the first because there is only
one.
"""

from dataclasses import dataclass

from agent.kernel_contracts import PauseSpec, PipelineSpec, StepBudget, StepSpec  # noqa: F401 — re-export
from agent.runtime import PauseTrigger

__all__ = [
    "PAUSE_SLOT_MARKER",
    "PAUSE_STEP_KIND",
    "RESUME_PENDING_CALLS",
    "SEGMENT_STEP_RESERVE",
    "PauseSpec",
    "PipelinePaused",
    "PipelineSpec",
    "PipelineStepError",
    "StepBudget",
    "StepRecord",
    "StepSpec",
]


PAUSE_STEP_KIND = "pause"
"""The step kind that pauses the segment for an input decision (ADR
agentic-006 §5.4): the wiring dispatches it to ``pipelines.steps.
run_pause_step`` through the generic ``pause`` binding — the pipeline
never wires it itself."""

PAUSE_SLOT_MARKER = "{slot}"
"""The ONE template value that marks the argument slot the decision's
option fills at resume (``PendingCall.arguments_for``); a pause template
carrying zero or several markers is a declaration error the pause step
refuses."""


SEGMENT_STEP_RESERVE = 2
"""The margin a pipeline's declared step-caps keep free in the segment
budget (the envelope's own bookkeeping — loop iterations the steps do
not declare). One home: the orchestrator's fit check and any segment
sizer (the measurement harness) read the same number."""

RESUME_PENDING_CALLS = "resume_pending_calls"
"""The state key a resumed segment seeds with the continuation's pending
calls (ADR agentic-006 §5): the facts a pipeline's resume step dispatches —
per call the tool, the arguments with the decision's option already filled,
the carried idempotency key, and whether the decision executes the call.
The resume seeds them as READY facts; the step executor dispatches them
through the run's dispatcher and nothing else derives them."""


class PipelineStepError(RuntimeError):
    """A required step failed: the run ends with ``run_error``."""


class PipelinePaused(Exception):
    """An approved write was intercepted inside a step, or a declared
    input pause fired (ADR agentic-006 §3/§5.4): the pipeline stops, and
    the ONE trigger record rides to the driver — the segment outcome is
    ``paused``, never a step failure. The record composes the call, the
    resume position and the trigger's metadata (the mint channel); the
    conversions along the path move it whole instead of re-stating its
    fields."""

    def __init__(self, trigger: PauseTrigger) -> None:
        super().__init__(f"tool {trigger.name!r} paused the pipeline at step {trigger.step_index}")
        self.trigger = trigger


@dataclass(frozen=True)
class StepRecord:
    """One step's outcome, kept in run order: ``finished`` or ``skipped``
    (an optional step's failure). ``output`` is the step's serializable
    text output; a skipped step carries ``reason`` and no output."""

    name: str
    status: str
    output: str | None = None
    reason: str | None = None
