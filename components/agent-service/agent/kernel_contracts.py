# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The seam: the types a tool source exchanges with the kernel.

A pack plugs into the kernel through THIS module and nothing else: the
tool definition it declares, the executor it hands over, the source
protocol it implements, the bundle one request carries to it, the
refusals either side raises, and the byte bound every executor clamps
its result with. The types live here — ONE home — so a pack writes ONE
import, and the architecture ratchet has ONE allowance to police ("a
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

Honest scope note (2026-12-14): the kind still has ONE reader — the
settled-fact classifier. The CITATION extraction reads the DECLARED text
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


__all__ = [
    "EGRESS_EXTERNAL",
    "EGRESS_INTERNAL",
    "EGRESS_OPEN_WEB",
    "ApprovalRequired",
    "AuthorizationError",
    "CallerContext",
    "CapabilityError",
    "OperationBudget",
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
