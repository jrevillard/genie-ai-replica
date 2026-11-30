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

from agent.runtime import PauseTrigger


@dataclass(frozen=True)
class StepBudget:
    """One step's share of the segment (ADR agentic-006 §6): a model-call
    cap and a wall-clock share, whose sum across the pipeline fits the
    segment's deadline minus the verification reserve. Code-declared
    constants of the pipeline module — not deployment knobs."""

    max_model_calls: int
    wall_clock_share: float
    max_tool_calls: int = 0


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


@dataclass(frozen=True)
class PauseSpec:
    """The pipeline-declared input pause (ADR agentic-006 §5.4): the tool
    whose call waits on a caller decision, the template of that call —
    whose ONE ``PAUSE_SLOT_MARKER`` value marks the argument the decision
    fills (the marked key IS the slot; there is no separate slot field to
    disagree with the marker) — and the options the caller chooses among.

    ``options`` is a callable evaluated ONCE, at pause time, with the
    prior steps' outputs — the SAME step-name → output mapping every
    executor receives as ``step_input['prior_state']`` — and returns the
    option tuple (the errand's callable parses the slot ids out of the
    find step's JSON output). The evaluated options ride the
    continuation; the resume validates the decision against the CARRIED
    set, never a re-evaluation.

    ``label`` is the pause's display text; the mint (``agent/pause.py`` —
    the ONE place any pause's display fields are built) stamps it over
    the recorded tool name on the emitted item."""

    tool: str
    template: dict  # the call's arguments as written; ONE value is PAUSE_SLOT_MARKER
    options: Callable[..., tuple[str, ...]]
    label: str


@dataclass(frozen=True)
class StepSpec:
    """One step's declaration. ``tools`` is the scoped subset of the run
    registry the step may dispatch (empty = no tools); ``kind`` selects
    the executor the runner calls. ``pause`` carries the input-pause
    declaration for the ``pause`` kind (default ``None`` — a step of any
    other kind never pauses by declaration, and every existing pipeline
    is untouched)."""

    name: str
    kind: str
    tools: tuple[str, ...]
    required: bool
    budget: StepBudget
    pause: PauseSpec | None = None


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
