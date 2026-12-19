# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The seam: the types a tool source exchanges with the kernel.

A pack plugs into the kernel through THIS module and nothing else: the
tool definition it declares, the executor it hands over, the source
protocol it implements, the bundle one request carries to it, the
refusals either side raises, the byte bound every executor clamps its
result with, and the pipeline vocabulary a pipeline row is declared in
(ADR agentic-018 T3). The types live here — ONE home — so a pack writes
ONE import, and the architecture ratchet has ONE allowance to police ("a
pack imports the kernel through the seam only").

The core's own homes re-export what moved here: the registry and the
source module keep their names for the callers that already import them,
and a second declaration cannot drift from the first because there is only
one.
"""

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Literal, Protocol

from capabilities.contract import (
    AuthorizationError,
    CallerContext,
    CapabilityError,
    OperationBudget,
    TransientError,
    byte_truncate,
    truncated_result,
)
from preparation.prepare import QueryPreparer


class UnregisteredToolError(RuntimeError):
    """Dispatch refused a name the registry does not carry.

    An authorization refusal, raised before any resolution: the executor is
    never consulted, and nothing about the registered set is leaked beyond
    the plain fact that THIS name is not on it.
    """

    def __init__(self, name: str) -> None:
        super().__init__(f"tool {name!r} is not registered; dispatch refused before any resolution")
        self.name = name


class ApprovalRequired(BaseException):
    """The dispatcher intercepted an approved tool: the call never started.

    Raised by :meth:`ToolDispatcher.dispatch` AFTER the budget and token
    checks and BEFORE the ``tool_call_started`` event — the audit never
    reads a started without its finished. It is a ``BaseException``, like
    ``CancelledError``: it must traverse the executor's declared-error
    handling untouched, because an approval-required call is a run outcome
    (the pause), never a structured tool result the model reacts to.

    ``name`` is the intercepted tool's registered name; ``arguments`` is
    the model's call as written — the pending call the pause records.

    This is the ONE trigger shape a pause travels on: the dispatcher's
    interception is an approval, and a pipeline's declared input pause
    (``pipelines.steps.run_pause_step``) raises the same exception
    carrying the input metadata — the kind, the evaluated options, the
    one template slot the decision fills, the display label — beside the
    call as written. One trigger, one runner conversion, one mint.
    """

    def __init__(
        self,
        name: str,
        arguments: dict,
        *,
        kind: str = "approval",
        options: tuple[str, ...] = (),
        template_slot: str | None = None,
        label: str | None = None,
    ) -> None:
        super().__init__(f"tool {name!r} requires approval; the dispatcher intercepted the call before it started")
        self.name = name
        self.arguments = arguments
        self.kind = kind
        self.options = tuple(options)
        self.template_slot = template_slot
        self.label = label


ToolKind = Literal["retrieval", "fact", "scratch"]
"""The declared kind's vocabulary — ONE home. ``retrieval``: the tool's
dispatch is the verification ledger's own currency (its result is citable
content shaped like the native hits/read contracts). ``fact``: the tool's
clean success settles a fact and discharges the ``no_successful_retrieval``
insufficiency reason. ``scratch``: the tool works the RUN'S OWN STATE — the
run filesystem, or a text the model handed over and the tool transforms —
it settles nothing and cites nothing; the verification ledger ignores it
by construction (its reader dispatches on ``fact`` and the ledger's
currency, and a scratch result is neither). ``None`` (no declaration):
the tool settles nothing — the classifier fails closed. The catalog's
entry model imports this, so a deployment's declaration and the
registry's reading cannot drift.

Honest scope note (2026-12-14, readers updated 2026-12-19): the kind has TWO readers
— the settled-fact classifier, and the retrieval ledger's insufficiency
dispatch tally, which does not count a scratch dispatch as an evidence
claim. The CITATION extraction reads the DECLARED text
fields (``ToolDefinition.text_fields``) since ADR agentic-018 step 1b: a
discovered tool whose catalog entry declares where its scannable text
lives contributes citations and is scanned, and one that declares none
says so explicitly."""


@dataclass(frozen=True)
class ToolDefinition:
    """One tool's model-facing contract: name, description, parameters.

    ``parameters`` is the JSON schema the model is told to satisfy; the
    executor behind it validates the arguments it actually receives (a
    model that ignores the schema gets a structured error back, not a
    crash — the loop feeds that error to the model as the tool result).

    ``kind`` is the tool's DECLARED kind — ``retrieval``, ``fact`` or
    ``scratch`` (see :data:`ToolKind`) — and it is NOT part of the
    model-facing shape: :meth:`ToolRegistry.definitions`
    spells the OpenAI shape field by field, so the kind never reaches the
    model. A static tool's kind is intrinsic to its source (the definition
    constant declares it); a DISCOVERED tool's kind is the deployment's
    declaration (the catalog entry carries it — only the deployment knows
    what a discovered tool means). An undeclared kind (``None``) settles
    no fact: the classifier fails closed.

    ``text_fields`` names the result fields that carry the tool's
    SCANNABLE text — where the retrieved content lives, declared rather
    than inferred from the tool's name. It is not part of the
    model-facing shape either: the retrieval channel reads it (the
    ledger's citation candidates and the taint scan), the model never
    sees it. A static tool's fields are its definition's; a DISCOVERED
    tool's are the catalog entry's (only the deployment knows the shape
    of a server's answer).
    """

    name: str
    description: str
    parameters: dict[str, Any]
    kind: ToolKind | None = None
    text_fields: tuple[str, ...] = ()


class ToolExecutor(Protocol):
    """One registered tool's server-side execution."""

    async def __call__(self, arguments: dict) -> dict: ...


@dataclass(frozen=True)
class ToolSourceContext:
    """What one request hands the sources it builds.

    The core owns the bundle: the caller's identity, the operation
    budget, the run's preparation entry and the run's two sinks (the
    preparation status and the insufficiency reason) are all the core's.
    The host builds the sources FROM the bundle — the host declares
    WHICH sources and HOW, the core owns WHAT one request carries.

    ``idempotency_keys`` is the resume's carry (ADR agentic-006 §5): per
    call, not per tool name (#2288), and per sibling — the keys LISTED
    per dispatch identity in pending order (#2307). The shape, and the
    resolution at the executor binding, live on
    ``ResumedSegment.idempotency_keys`` (agent.orchestrator). Unset on
    every non-resume run.
    """

    context: CallerContext
    bearer: str | None
    operation_budget: OperationBudget
    preparer: QueryPreparer | None = None
    on_preparation_status: Callable[[str], None] | None = None
    abstention_sink: list[str] | None = None
    idempotency_keys: dict[str, dict[str, list[str]]] | None = None


class ToolSource(Protocol):
    """One declared source of tools.

    The design's §4.3 protocol, verbatim: ONE method, and the core reads
    only that method. The deployment's facts about a source — the id the
    catalog names it by, the tools it serves — are the HOST's (the host
    holds the catalog, and the host discovers a source's tools at
    startup), so the port does not declare them.
    """

    def tools(self, context: CallerContext, bearer: str | None) -> Sequence[tuple[ToolDefinition, ToolExecutor]]: ...


# The egress classes a source may DECLARE it implements (ADR
# agentic-018 T7): where a tool's call leaves the deployment. ``internal``
# stays inside, ``open_web`` leaves through the web (the query passes the
# pii-service first — the Server-Side Tools rule), ``external`` leaves for
# a named third party — a class no pack declares yet, so the loader
# refuses it outright. ONE home: the sources declare their classes here
# and the host's loader reads the same vocabulary.
EGRESS_INTERNAL = "internal"
EGRESS_OPEN_WEB = "open_web"
EGRESS_EXTERNAL = "external"


# The pipeline vocabulary a pack declares its pipeline row with (ADR
# agentic-018 T3: "optionally, a pipeline row in a host-declared
# registry"). The host's registry maps a plan name to a PipelineSpec, so
# the spec types and the two constants a pause declaration is written with
# are part of what a pack writes against the kernel — and they live HERE,
# beside the other seam types, because a pack imports the kernel through
# this module only.
#
# This module imports no pipeline module: the types are plain dataclasses
# over the standard library, and the core's own home (pipelines/base.py)
# re-exports them, so there is one declaration and no cycle.

PAUSE_STEP_KIND = "pause"
"""The step kind that pauses the segment for an input decision (ADR
agentic-006 §5.4): the wiring dispatches it to the pause executor through
the generic ``pause`` binding — the pipeline never wires it itself."""

PAUSE_SLOT_MARKER = "{slot}"
"""The ONE template value that marks the argument slot the decision's
option fills at resume (``PendingCall.arguments_for``); a pause template
carrying zero or several markers is a declaration error the pause step
refuses."""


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
class PauseSpec:
    """The pipeline-declared input pause (ADR agentic-006 §5.4): the tool
    whose call waits on a caller decision, the template of that call, and
    the options the caller chooses among.

    ``template`` carries exactly ONE :data:`PAUSE_SLOT_MARKER` value: the
    marked key IS the slot the decision fills (no separate slot field to
    disagree with the marker). ``options`` is a callable evaluated ONCE,
    at pause time, with the prior steps' outputs, and returns the option
    tuple; the evaluated options ride the continuation, and the resume
    validates the decision against the CARRIED set, never a re-evaluation.

    ``label`` is the pause's display text; the mint (``agent/pause.py``)
    stamps it over the recorded tool name on the emitted item.
    """

    tool: str
    template: dict  # the call's arguments as written; ONE value is PAUSE_SLOT_MARKER
    options: Callable[..., tuple[str, ...]]
    label: str


@dataclass(frozen=True)
class StepSpec:
    """One step's declaration. ``tools`` is the scoped subset of the run
    registry the step may dispatch (empty = no tools); ``kind`` selects
    the executor the runner calls. ``pause`` carries the input-pause
    declaration for the ``pause`` kind (default ``None``)."""

    name: str
    kind: str
    tools: tuple[str, ...]
    required: bool
    budget: StepBudget
    pause: PauseSpec | None = None


@dataclass(frozen=True)
class PipelineSpec:
    """One pipeline's declaration: its ordered steps and the binder
    that wires them (the binder is the per-pipeline executor binding, so
    the driver stays kind-generic and two pipelines can never collide on
    a step name)."""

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


__all__ = [
    "EGRESS_EXTERNAL",
    "EGRESS_INTERNAL",
    "EGRESS_OPEN_WEB",
    "ApprovalRequired",
    "AuthorizationError",
    "CallerContext",
    "CapabilityError",
    "OperationBudget",
    "PAUSE_SLOT_MARKER",
    "PAUSE_STEP_KIND",
    "PauseSpec",
    "PipelineSpec",
    "StepBudget",
    "StepSpec",
    "ToolDefinition",
    "ToolExecutor",
    "ToolKind",
    "ToolSource",
    "ToolSourceContext",
    "TransientError",
    "UnregisteredToolError",
    "byte_truncate",
    "truncated_result",
]
