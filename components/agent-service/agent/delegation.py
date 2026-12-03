# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The governed delegation: a declared sub-agent is a scoped CHILD RUN
under the parent run's own machinery.

NOT a harness's private mechanism — the delegation is a TOOL the parent's
model calls (one per declared sub-agent, registered in the run's
registry), and its executor assembles a child LoopRunner from the PARENT's
facts: the same budget monitor (the child's model calls count against the
parent's budget — a delegation cannot spend what the run has not), the
same cancellation token (a cancelled parent cancels the child), and the
same emitter through an ATTRIBUTED view — the child's tool and step
events ride the parent's wire carrying ``owner`` (the sub-agent's name)
and ``depth`` (the nesting), by the contract #2317 minted. The child's
own text, verdict and run lifecycle do NOT ride: they are the child's
answer, not the parent's.

The child's registry is the parent's scoped to the sub-agent's declared
tool names — the scoping shares the registrations whole (the approval
fact rides along mechanically), so a governed write inside the child
pauses exactly as a top-level one would. The child asks for a tool its
declaration omits: the scoped registry refuses it, the refusal feeds the
child run back as tool data, and the parent receives the child's honest
failure as structured tool result — never a crash out of the dispatcher.
"""

from collections.abc import Callable, Sequence
from dataclasses import dataclass

from agent.events import EventKind, substep_owner
from agent.governance import governed_run
from agent.loop import AgentLoop
from agent.registry import ApprovalRequired, ToolDefinition, ToolExecutor, ToolRegistry
from agent.runtime import build_run_inputs
from capabilities.contract import CallerContext


@dataclass(frozen=True)
class DelegatedSubAgent:
    """One declared sub-agent: the name the delegation tool names it by,
    the model-facing description, and the tool names its registry is
    scoped to. A declaration naming a tool the parent registry does not
    carry is a LOUD MID-RUN failure, not a build failure:
    :meth:`ToolRegistry.scoped` raises UnregisteredToolError inside the
    delegation executor at CALL time, and the governed parent run ends on
    its error terminal naming the name — the honest terminal, never a
    half-served tool."""

    name: str
    description: str
    allowed_tools: tuple[str, ...]


class _AttributedEmitter:
    """The child's view of the parent's emitter: tool and step events
    ride WITH the attribution; the child's own text, verdict and run
    lifecycle do not ride at all (they are the child's answer, not the
    parent's wire)."""

    _RIDDEN = frozenset(
        {
            EventKind.STEP_STARTED,
            EventKind.STEP_FINISHED,
            EventKind.TOOL_CALL_STARTED,
            EventKind.TOOL_CALL_FINISHED,
        }
    )

    def __init__(self, inner, owner: str, depth: int) -> None:
        self._inner = inner
        self._owner = owner
        self._depth = depth

    def emit(self, kind: EventKind, payload: dict | None = None, *, call_id: str | None = None) -> None:
        if kind in self._RIDDEN:
            attributed = dict(payload or {})
            attributed.update(substep_owner(self._owner, self._depth))
            self._inner.emit(kind, attributed, call_id=call_id)
        # The child's own text/verdict/run lifecycle never reaches the
        # parent's wire: it is the child's answer, not the parent's.


class DelegationToolSource:
    """The delegation source: one governed child run per declared
    sub-agent.

    ``registry_source`` and ``machinery_source`` resolve LAZILY (the
    orchestrator fills its holder after the run's registry and machinery
    exist — the delegation executor reads them at CALL time, never at
    assembly). ``runner_factory`` is the host's child-runner shape
    (``factory(subagent, child_registry, machinery, emitter, instruction)
    -> runner``); ``None`` drives the reference loop with the child's
    scoped registry — the delegation needs no particular harness.
    """

    source_id = "delegation"

    def __init__(
        self,
        subagents: tuple[DelegatedSubAgent, ...],
        registry_source: Callable[[], ToolRegistry | None],
        machinery_source: Callable[[], object],
        runner_factory: Callable[..., object] | None,
    ) -> None:
        # No budget plumbing of its own: the child runs under the PARENT's
        # monitor (the delegation cannot spend what the run has not), and
        # the parent's budget surface is the run's, not the source's.
        self._subagents = subagents
        self._registry_source = registry_source
        self._machinery_source = machinery_source
        self._runner_factory = runner_factory

    @property
    def served_tool_names(self) -> frozenset[str]:
        return frozenset(f"delegate_{subagent.name}" for subagent in self._subagents)

    @classmethod
    def from_bundle(
        cls,
        subagents: tuple[DelegatedSubAgent, ...],
        registry_source: Callable[[], ToolRegistry | None],
        machinery_source: Callable[[], object],
        *,
        runner_factory: Callable[..., object] | None = None,
    ) -> "DelegationToolSource":
        """The one construction home for a per-request build (the other
        sources' rule) — no bundle field is read: the delegation's budget
        is the RUN's monitor, resolved at call time."""
        return cls(subagents, registry_source, machinery_source, runner_factory)

    def tools(self, context: CallerContext, bearer: str | None) -> Sequence[tuple[ToolDefinition, ToolExecutor]]:
        """One delegation tool per declared sub-agent, bound to the run's
        lazy facts (the context and bearer are accepted and unused: the
        child runs under the PARENT's identity and machinery)."""
        return tuple(
            (
                ToolDefinition(
                    name=f"delegate_{subagent.name}",
                    description=(
                        f"Delegate a task to the {subagent.name!r} sub-agent: {subagent.description} The "
                        "sub-agent works under this run's budget and governance and returns its answer."
                    ),
                    parameters={
                        "type": "object",
                        "properties": {
                            "task": {
                                "type": "string",
                                "description": "The complete, self-contained task for the sub-agent.",
                            }
                        },
                        "required": ["task"],
                    },
                    kind="scratch",
                ),
                self._make_executor(subagent),
            )
            for subagent in self._subagents
        )

    def _make_executor(self, subagent: DelegatedSubAgent) -> ToolExecutor:
        async def execute(arguments: dict) -> dict:
            task = arguments.get("task")
            if not isinstance(task, str) or not task.strip():
                return {"error": "a delegation carries a non-empty 'task'"}
            machinery = self._machinery_source()
            parent_registry = self._registry_source()
            child_registry: ToolRegistry = parent_registry.scoped(subagent.allowed_tools)
            # Depth 1: this slice scopes ONE level — a declared sub-agent
            # cannot itself carry a delegation tool (the scoping would have
            # to thread the nesting). Nested delegation is landing work.
            attributed = _AttributedEmitter(machinery.emitter, owner=subagent.name, depth=1)
            instruction = (
                f"{subagent.description} Work from the task alone; answer with the result, in one short answer."
            )
            child_inputs = build_run_inputs(
                question=task,
                instruction=instruction,
                registry=child_registry,
                monitor=machinery.monitor,
                token=machinery.token,
                emitter=attributed,
                # The RAW client: the builder applies the bound itself —
                # handing it a bounded client would double-wrap and the
                # inner complete would refuse the cap keyword.
                model_client=machinery.model,
            )
            if self._runner_factory is not None:
                # The host's own child-run shape (a harness that delegates
                # through its own machinery) receives the SAME governed
                # inputs the reference path builds.
                child_result = await self._runner_factory(
                    subagent, child_registry, machinery, attributed, instruction, child_inputs
                )
            else:
                child_result = await governed_run(AgentLoop(), child_inputs)
            if child_result.outcome == "answered":
                return {"result": child_result.final_text}
            if child_result.outcome == "paused":
                # The child's pause IS the parent's pause: the pending call
                # rides as the REAL write (name and arguments as the child
                # asked them) — the operator approves the write itself, not
                # the delegation wrapper around it. The resume rebuilds the
                # parent registry without that fact, the scoped child
                # inherits the rebuilt view, and the re-delegation
                # completes: no pause loop.
                paused = child_result.paused
                raise ApprovalRequired(
                    name=paused.name,
                    arguments=dict(paused.arguments),
                    kind=paused.kind,
                    options=tuple(paused.options),
                    template_slot=paused.template_slot,
                    label=paused.label,
                )
            return {
                "outcome": "error",
                "error": getattr(child_result, "error_message", None)
                or getattr(child_result, "error", None)
                or "the delegated run failed",
            }

        return execute
