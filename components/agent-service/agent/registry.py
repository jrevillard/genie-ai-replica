# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The server-side tool registry — the authorization surface.

The registry is the one place a tool becomes callable: a name it does not
carry is dispatched by nobody, and :meth:`ToolRegistry.dispatch` refuses an
unregistered name BEFORE any resolution — the executor never runs, and the
refusal reveals nothing about what the tool would have done. Effective
permissions are the caller's context over the registered toolset; nothing
unregistered is callable, by construction.

The model-facing definitions are registry-owned too: the JSON-schema
parameter contracts the model sees are declared by the tool's
definition (:class:`agent.kernel_contracts.ToolDefinition`,
re-exported below) beside the executor that runs the tool. WHAT ENFORCES
them is the contract's own typed input (``capabilities.contract``) — the
executor validates the model's arguments against that model, not against
the JSON schema; the schema is the DECLARATION the model is told, and
the typed input is the ENFORCEMENT. The two are kept in step by the
equivalence suite, not by one code path.

The approval fact is a REGISTRATION fact: a tool whose call requires
approval carries it on its ``_RegisteredTool``, so a scoped view — which
shares the registrations whole — keeps it, and the dispatcher can
intercept the call before it announces itself. The name's DECLARED risk
rides the same registration, one fact channel: the pause mint reads it
off the run's registry.
"""

import copy
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field, replace

from .kernel_contracts import (
    ApprovalRequired,
    ToolDefinition,
    ToolExecutor,
    ToolKind,
    UnregisteredToolError,
)

__all__ = [
    "ApprovalRequired",
    "ToolDefinition",
    "ToolExecutor",
    "ToolKind",
    "ToolRegistry",
    "UnregisteredToolError",
    "build_registry",
]


@dataclass(frozen=True)
class _RegisteredTool:
    definition: ToolDefinition
    executor: ToolExecutor
    approval: bool = False
    risk: str | None = None  # the name's DECLARED risk; None = none declared


@dataclass
class ToolRegistry:
    """The registered toolset of one run.

    Registration happens server-side, before the loop starts (the probe
    registers its two document tools); the loop consumes definitions and
    dispatch, never the raw executor map. A duplicate name is refused —
    two tools behind one name would make the authorization surface
    ambiguous.
    """

    _tools: dict[str, _RegisteredTool] = field(default_factory=dict)

    def register(
        self,
        definition: ToolDefinition,
        executor: ToolExecutor,
        *,
        approval: bool = False,
        risk: str | None = None,
    ) -> None:
        """Add one tool; a duplicate name is an authorization ambiguity.

        ``approval`` is the registration fact the dispatcher reads: a tool
        registered with it is intercepted before its started event, never
        dispatched unapproved. ``risk`` is the same binding's DECLARED
        risk (the name → risk map's value), read back through
        :meth:`risk_of` — one fact channel beside ``approval``, never a
        second map. The tool's DECLARED kind rides its definition (the one
        carrier) and is read back through :meth:`kind_of`."""
        if not isinstance(definition.name, str) or not definition.name:
            raise ValueError("a tool definition needs a non-empty name")
        if definition.name in self._tools:
            raise ValueError(f"tool {definition.name!r} is already registered")
        self._tools[definition.name] = _RegisteredTool(
            definition=definition, executor=executor, approval=approval, risk=risk
        )

    def names(self) -> tuple[str, ...]:
        return tuple(self._tools)

    def carries(self, name: str) -> bool:
        """Whether THIS registry carries the name — the dispatch refusal's
        own question. The dispatcher raises :class:`UnregisteredToolError`
        on a ``False`` answer BEFORE the ``tool_call_started`` event and
        the tool-call budget claim, so no started frame ever precedes the
        refusal and an unregistered call never consumes a budget slot."""
        return name in self._tools

    def approval_required(self, name: str) -> bool:
        """Whether THIS name's registration carries the approval fact.

        The fact rides the registration, not a registry-level side set: a
        scoped view shares the same ``_RegisteredTool`` objects, so the
        fact survives scoping by construction. A name the registry does
        not carry answers ``False`` — the dispatch refusal already speaks
        for those names.
        """
        tool = self._tools.get(name)
        return tool.approval if tool is not None else False

    def risk_of(self, name: str) -> str | None:
        """The DECLARED risk this name's registration carries (``None``
        when none was declared, or the registry does not carry the name).

        The risk rides the registration beside the approval fact — a
        scoped view shares the registrations whole, so scoping carries it
        mechanically — and the pause mint reads it here, so an input pause
        on a risk-declared tool mints the TRUE risk. ``None`` mints no
        risk claim: no claim beats a wrong claim (the emitted item omits
        the key).
        """
        tool = self._tools.get(name)
        return tool.risk if tool is not None else None

    def kind_of(self, name: str) -> str | None:
        """The DECLARED kind this name's registration carries.

        The kind rides the registration beside the approval and the risk
        facts — a scoped view shares the registrations whole, so scoping
        carries it mechanically. ``None`` means the name declares no kind:
        an undeclared tool is NOT a settled fact (the classifier fails
        closed), and a name the registry does not carry answers ``None``
        too — the dispatch refusal already speaks for those names.
        """
        tool = self._tools.get(name)
        # The kind is read off the DEFINITION — the one carrier. A scoped
        # view shares the same _RegisteredTool objects, so it carries the
        # declaration mechanically.
        return tool.definition.kind if tool is not None else None

    def text_fields_of(self, name: str) -> tuple[str, ...]:
        """The DECLARED text fields this name's registration carries.

        The names of the result fields that carry the tool's scannable
        text — the retrieval channel's surface (the ledger's citation
        candidates AND the taint scan read it, so the two cannot drift).
        The declaration rides the DEFINITION, like the kind: a static
        tool's fields are its definition's, a discovered tool's are the
        catalog entry's. A name the registry does not carry answers an
        EMPTY tuple — no declaration, no scannable text.
        """
        tool = self._tools.get(name)
        return tool.definition.text_fields if tool is not None else ()

    def definitions(self) -> tuple[dict, ...]:
        """The model-facing definitions, in the OpenAI function-tool shape.

        The shape mirrors the OpenAI-compatible request convention the
        component's model clients already speak (``capabilities.model``):
        the loop hands these to the model call verbatim.
        """
        return tuple(
            {
                "type": "function",
                "function": {
                    "name": tool.definition.name,
                    "description": tool.definition.description,
                    "parameters": tool.definition.parameters,
                },
            }
            for tool in self._tools.values()
        )

    def scoped(self, names: tuple[str, ...]) -> "ToolRegistry":
        """A filtered view over this registry: only the named tools.
        The registrations are shared WHOLE — the same ``_RegisteredTool``
        objects, so the executors are shared (a scoped dispatch runs the
        same code path) and the approval fact rides along mechanically;
        an unknown name raises HERE, at assembly — a pipeline naming a
        tool the registry does not carry is a build failure, never a
        mid-run refusal."""
        unknown = [name for name in names if name not in self._tools]
        if unknown:
            raise UnregisteredToolError(unknown[0])
        return ToolRegistry(_tools={name: self._tools[name] for name in names})

    async def dispatch(self, name: str, arguments: dict) -> dict:
        """Run one registered tool's executor; refuse before any resolution.

        Two refusals precede EVERY resolution — argument validation, port
        access, anything: an unregistered name (nothing unregistered is
        callable), and a registration carrying the approval fact (an
        approved tool is never dispatched unapproved — the dispatcher
        intercepts it before its started event; a direct dispatch here is
        intercepted before the executor either way). ``arguments`` is
        copied so an executor mutating its input cannot reach back into
        the loop's message list, and the pending call the refusal carries
        is exactly the call as written.
        """
        registered = self._tools.get(name)
        if registered is None:
            raise UnregisteredToolError(name)
        if registered.approval:
            raise ApprovalRequired(name=name, arguments=dict(arguments))
        result = await registered.executor(dict(arguments))
        return result


def build_registry(
    pairs: Iterable[tuple[ToolDefinition, ToolExecutor]],
    approval: Mapping[str, str | None] | None = None,
) -> ToolRegistry:
    """The registry of one run: the pairs the declared sources offered.

    One door, still: every pair goes through :meth:`ToolRegistry.register`,
    so a duplicate exposed name is refused exactly as it was when the
    orchestrator registered the tools itself. Each definition's
    ``parameters`` dict is COPIED at registration: the definitions are
    module-level constants now (built once, shared by every request), and
    ``ToolDefinition.parameters`` is a mutable dict — a copy at the door
    means one request cannot mutate what every request is told, and the
    wire stays a plain JSON-serializable dict.

    ``approval`` is the approval fact, threaded from the sources'
    bindings as ONE map: name → the binding's DECLARED risk (``None`` =
    none declared). A pair whose name is in the map registers WITH the
    approval fact — the set survives as :meth:`ToolRegistry.approval_required`
    — and the risk rides the SAME registration (read back through
    :meth:`ToolRegistry.risk_of`), so a scoped view carries both facts
    mechanically. A name in the map without a pair costs nothing —
    nothing registers for it.
    """
    marked = approval if approval is not None else {}
    registry = ToolRegistry()
    for definition, executor in pairs:
        copied = replace(definition, parameters=copy.deepcopy(definition.parameters))
        registry.register(
            copied,
            executor,
            approval=definition.name in marked,
            risk=marked.get(definition.name),
        )
    return registry
