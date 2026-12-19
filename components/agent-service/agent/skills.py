# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The skill source (ADR agentic-012 §4-§9): the two catalogued tools the
skill layer's three tiers land on.

The source receives the deployment's ALREADY-PARSED skills — the host's
catalogue reader (:mod:`skills_catalog`, the host layer) walks the
directory and parses the frontmatter; THIS module never touches the
filesystem for parsing and never learns what YAML is. What the core owns
is the governance: the activation tool's name parameter is constrained to
the served set (the schema enum is the hint, the executor's refusal is the
enforcement), the body tier enters the run as a tool result wrapped in the
standard's identifying tags — a MESSAGE, outside the evidence channel and
outside the system prompt — and the resource read is CONFINED to the
ACTIVATED skill's directory (fail-closed: a resolved path that escapes the
directory is refused before any read; the confinement replaces the
standard's permission prompt).

A skill adds GUIDANCE, never capability: both tools are undeclared (no
``kind``) — the verification ledger's classifier fails closed, so a skill
read settles no fact and contributes no citations, and the deployment's
tool catalog remains the only executable surface. The budget holds every
tier: the catalogue is resident in the activation tool's description (the
model reads it every run), a body costs what the standard recommends, and
a resource read is cut through the contract's byte truncation at the
tool's ``max_result_bytes`` bound.

The dedup is real (ADR §8): the activated set lives on THIS instance — the
host builds the source per run, so the state is the run's own and dies
with it; a second activation of a skill already in the run's context
returns the short dedup note, never a second injection.
"""

import asyncio
from dataclasses import dataclass
from pathlib import Path

from agent.registry import ToolDefinition, ToolExecutor
from agent.sources import EGRESS_INTERNAL
from capabilities.contract import OperationBudget, byte_truncate, run_within_deadline


def _read_head(path: Path, limit: int) -> bytes:
    """The bounded binary read: at most ``limit + 1`` bytes — the extra
    byte is the truncated fact's witness, never served content."""
    with path.open("rb") as handle:
        return handle.read(limit + 1)


_SKILL_TAG_OPEN = '<skill name="{name}" directory="{directory}">'
_SKILL_RESOURCES_OPEN = "<skill_resources>"
_SKILL_RESOURCES_CLOSE = "</skill_resources>"
_SKILL_TAG_CLOSE = "</skill>"
_DIRECTORY_NOTE = "Relative paths in this skill are relative to the skill directory."


@dataclass(frozen=True)
class DeployedSkill:
    """One served skill, as the core receives it: the catalogue's facts,
    the body tier 2 injects, and the resource listing tier 3 reads from.
    The TYPE is the core's (the host layer builds it — the loader parses
    the deployment's bytes and hands the parsed procedure up, the same
    direction every host discovery feeds the core); ``directory`` is the
    skill's own directory — the confinement root the resource read
    resolves against."""

    name: str
    description: str
    body: str
    resources: tuple[str, ...]
    directory: Path


class SkillToolSource:
    """The skill layer's two tools, bound to THIS run's activated set.

    The ``RunFilesystemToolSource`` shape with the run state being one
    fact (the activated names): the host builds the source per run, so the
    dedup state is the run's own and dies with it. The skills tuple and
    the catalogue text are the deployment's static content, handed in at
    construction.
    """

    source_id = "skills"
    served_tool_names = frozenset({"activate_skill", "read_skill_resource"})
    # The deployed skill's own content stays inside the deployment.
    egress_classes = frozenset({EGRESS_INTERNAL})
    # The two facts beside it: no server-scoped discovery (the names are
    # declared) and no approval fact (a skill reaches no write).
    server_scoped = False
    approval_capable = False

    def __init__(
        self,
        skills: tuple[DeployedSkill, ...],
        catalogue_text: str,
        operation_budget: OperationBudget,
        budgets: dict[str, OperationBudget] | None = None,
    ) -> None:
        self._skills = {skill.name: skill for skill in skills}
        self._catalogue_text = catalogue_text
        self._operation_budget = operation_budget
        self._budgets = budgets or {}
        self._activated: set[str] = set()
        served = sorted(self._skills)
        self._definitions = (
            ToolDefinition(
                name="activate_skill",
                # Tier 1 rides the DESCRIPTION — the catalogue text the
                # host assembled (the behavioural block + the served
                # lines). Empty catalogue → the host declares no source at
                # all (its own rule), so a construction here always has a
                # catalogue to carry.
                description=self._catalogue_text,
                parameters={
                    "type": "object",
                    "properties": {
                        "name": {
                            "type": "string",
                            # The schema is the hint; the executor's
                            # refusal is the enforcement (ADR §4: no
                            # hallucinated names get served).
                            "enum": served,
                            "description": "The exact name of the skill to load, from the catalogue above.",
                        }
                    },
                    "required": ["name"],
                },
            ),
            ToolDefinition(
                name="read_skill_resource",
                description=(
                    "Read one file of an ALREADY-ACTIVATED skill's directory (the paths in the skill's "
                    "<skill_resources> listing). The read is confined to that skill's directory: a path "
                    "escaping it is refused."
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "skill": {
                            "type": "string",
                            "enum": served,
                            "description": "The skill whose resource to read — it must already be activated.",
                        },
                        "path": {
                            "type": "string",
                            "description": "The resource's path, relative to the skill directory.",
                        },
                    },
                    "required": ["skill", "path"],
                },
            ),
        )

    @classmethod
    def from_bundle(
        cls,
        bundle,
        *,
        skills: tuple[DeployedSkill, ...],
        catalogue_text: str,
        budgets: dict[str, OperationBudget] | None = None,
    ) -> "SkillToolSource":
        """The one construction home for a per-request build (the other
        sources' rule — the host's ``DeclaredSource.build`` lands here).
        The bundle's operation budget is the ceiling every resource read
        cuts against; a catalog entry may lower one tool's bound."""
        return cls(skills, catalogue_text, bundle.operation_budget, budgets=budgets)

    def _budget_for(self, name: str) -> OperationBudget:
        """One tool's bound: the catalog's override when it declares one,
        the deployment's ceiling otherwise (the other sources' rule)."""
        return self._budgets.get(name, self._operation_budget)

    def tools(self, context, bearer) -> tuple[tuple[ToolDefinition, ToolExecutor], ...]:
        """The two catalogued tools, bound to THIS run's activated set
        (the context and bearer are accepted and unused: the layer serves
        the deployment's own content, no caller identity reaches it). The
        DEFINITIONS are built ONCE at construction — they depend on the
        deployment's static skills and catalogue, nothing per-request
        (the run-fs source's rule); ``tools()`` only pairs them with the
        fresh per-run executor closures."""
        return (
            (self._definitions[0], self._make_activation_executor()),
            (self._definitions[1], self._make_resource_executor()),
        )

    def _make_activation_executor(self) -> ToolExecutor:
        async def execute(arguments: dict) -> dict:
            name = arguments.get("name")
            if not isinstance(name, str) or name not in self._skills:
                return {"error": f"skill {name!r} is not served; the served names are {sorted(self._skills)}"}
            if name in self._activated:
                return {
                    "result": (
                        f"Skill {name!r} is already loaded in this conversation — its body is already in "
                        "context; do not activate it again."
                    )
                }
            self._activated.add(name)
            skill = self._skills[name]
            listing = "\n".join(
                [_SKILL_RESOURCES_OPEN] + [f"- {path}" for path in skill.resources] + [_SKILL_RESOURCES_CLOSE]
            )
            body = (
                f"{_SKILL_TAG_OPEN.format(name=skill.name, directory=skill.directory.name)}\n"
                f"{_DIRECTORY_NOTE}\n"
                f"{listing}\n"
                f"\n{skill.body}\n"
                f"{_SKILL_TAG_CLOSE}"
            )
            return {"result": body}

        return execute

    def _make_resource_executor(self) -> ToolExecutor:
        async def execute(arguments: dict) -> dict:
            name = arguments.get("skill")
            path = arguments.get("path")
            if not isinstance(name, str) or name not in self._skills:
                return {"error": f"skill {name!r} is not served"}
            if name not in self._activated:
                return {"error": f"skill {name!r} is not activated — activate it before reading its resources"}
            if not isinstance(path, str) or not path.strip():
                return {"error": "a resource read carries a non-empty relative 'path'"}
            skill = self._skills[name]
            root = skill.directory.resolve()
            candidate = (root / path).resolve()
            # The confinement IS the permission model (ADR §5): the
            # resolved path must stay inside the activated skill's
            # directory — an escaping path (``..``, an absolute path, a
            # symlink out) is refused before any read, fail-closed.
            if candidate != root and root not in candidate.parents:
                return {"error": f"path {path!r} escapes the skill {name!r}'s directory; read refused"}
            budget = self._budget_for("read_skill_resource")
            limit = budget.max_result_bytes
            try:
                # Off the event loop, bounded AND under the operation's
                # deadline: at most limit + 1 bytes (the extra byte is the
                # truncated fact's witness), read in a worker thread so one
                # slow or large resource never stalls the loop every
                # concurrent run shares. run_within_deadline is the
                # deadline's ONE owner; a breached read leaves the worker
                # thread finishing in the background, exactly as the
                # contract's bound note records.
                head = await run_within_deadline(lambda: asyncio.to_thread(_read_head, candidate, limit), budget)
            except OSError as failed:
                # TimeoutError is an OSError: the deadline's own breach
                # carries no errno, while a filesystem ETIMEDOUT does and is
                # an unreadable resource, not this operation's deadline.
                if isinstance(failed, TimeoutError) and failed.errno is None:
                    return {"error": f"resource {path!r} exceeded the {budget.timeout_ms}ms read deadline"}
                return {"error": f"unreadable resource {path!r}: {type(failed).__name__}"}
            try:
                raw = head.decode("utf-8")
            except UnicodeDecodeError as failed:
                # The head may end mid-code-point: the cap is a BYTE count,
                # not a character one. Only that cut is tolerated — the head
                # was cut (len > limit) and the decoder ran out of data
                # inside a valid sequence ("unexpected end of data"), so the
                # bytes before it decode strictly. Any other failure is
                # invalid bytes in the head (the witness byte included),
                # refused exactly as the unbounded read refused it.
                if len(head) <= limit or failed.reason != "unexpected end of data":
                    return {"error": f"unreadable resource {path!r}: UnicodeDecodeError"}
                raw = head[: failed.start].decode("utf-8")
            # read_text's universal-newline translation is part of the old
            # contract; the binary read serves CRLF/CR verbatim, so restore it.
            if "\r" in raw:
                raw = raw.replace("\r\n", "\n").replace("\r", "\n")
            return {
                "skill": name,
                "path": path,
                "content": byte_truncate(raw, limit),
                # The read bound is the honest fact — not a byte compare,
                # which a boundary cut could keep silent.
                "truncated": len(head) > limit,
            }

        return execute
