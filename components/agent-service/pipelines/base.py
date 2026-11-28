# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pipeline's typed vocabulary: specs, budgets, records.

A step is declared, never discovered. ``required`` and ``optional`` are
ADR agentic-006's failure contract: a required step's failure ends the
run with ``run_error`` (the runner raises :class:`PipelineStepError`,
which the core's envelope turns into the honest terminal); an optional
step is skipped and recorded. No silent fallback.
"""

from collections.abc import Callable
from dataclasses import dataclass


@dataclass(frozen=True)
class StepBudget:
    """One step's share of the segment (ADR agentic-006 §6): a model-call
    cap and a wall-clock share, whose sum across the pipeline fits the
    segment's deadline minus the verification reserve. Code-declared
    constants of the pipeline module — not deployment knobs."""

    max_model_calls: int
    wall_clock_share: float
    max_tool_calls: int = 0


@dataclass(frozen=True)
class StepSpec:
    """One step's declaration. ``tools`` is the scoped subset of the run
    registry the step may dispatch (empty = no tools); ``kind`` selects
    the executor the runner calls."""

    name: str
    kind: str
    tools: tuple[str, ...]
    required: bool
    budget: StepBudget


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


@dataclass(frozen=True)
class PipelineSpec:
    """One pipeline's declaration: its ordered steps and the binder
    that wires them (the binder is the per-pipeline executor binding —
    instructions, parse hooks, branch building — so the driver stays
    kind-generic and two pipelines can never collide on a step name)."""

    name: str
    steps: tuple[StepSpec, ...]
    binder: Callable[..., dict]

    @property
    def declared_model_calls(self) -> int:
        """The step-cap sum — the segment budget's minimum call size
        (ADR agentic-006 §6 read from the deployment side). One home for
        the arithmetic: the orchestrator's fit check and any segment
        sizer consume THIS, never a re-pasted sum."""
        return sum(spec.budget.max_model_calls for spec in self.steps)

    @property
    def declared_tool_calls(self) -> int:
        """The tool-cap sum — the segment budget's minimum tool size,
        consumed by the same fit check (the fan-out multiplies tool
        demand; a knob sized for the simple run would exhaust it
        mid-run)."""
        return sum(spec.budget.max_tool_calls for spec in self.steps)


class PipelineStepError(RuntimeError):
    """A required step failed: the run ends with ``run_error``."""


class PipelinePaused(Exception):
    """An approved write was intercepted inside a step (ADR agentic-006
    §3): the pipeline stops, and the pending call with the resume
    position rides to the driver — the segment outcome is ``paused``,
    never a step failure."""

    def __init__(self, name: str, arguments: dict, step_index: int) -> None:
        super().__init__(f"tool {name!r} paused the pipeline at step {step_index}")
        self.name = name
        self.arguments = dict(arguments)
        self.step_index = step_index


@dataclass(frozen=True)
class StepRecord:
    """One step's outcome, kept in run order: ``finished`` or ``skipped``
    (an optional step's failure). ``output`` is the step's serializable
    text output; a skipped step carries ``reason`` and no output."""

    name: str
    status: str
    output: str | None = None
    reason: str | None = None
