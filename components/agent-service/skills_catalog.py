# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The deployed skills catalogue (ADR agentic-012): the HOST reads the
deployment's skill directory — the core never learns what a skill is.

The format is the Agent Skills standard's: one directory per skill carrying
``SKILL.md`` with a YAML frontmatter (``name``, ``description``) and a
markdown body; optional ``scripts/``, ``references/`` and ``assets/``
directories ride alongside as the skill's resources.

The reader is deliberately STRICT and the posture is fail-closed: a skill
this module cannot serve HONESTLY is HIDDEN — logged once with the reason,
never half-served. The strictness is the documented limit: the frontmatter
must be FLAT ``key: value`` lines (the standard's own examples are plain
one-line scalars); a rich YAML form — folded scalars, nested maps,
anchors — hides the skill. The honest degradation beats a hand-rolled YAML
parser: the deployment's bytes are the deployment's review, and a hidden
skill names itself in the log. (Revisit trigger: a deployment carrying a
skill the strict reader hides with a frontmatter it cannot flatten — add a
YAML dependency then, with the pin and licence-audit dance, when a real
need exists.)

The identity rule is the standard's: the frontmatter ``name`` must match
the directory name; ``name`` and ``description`` are REQUIRED; an empty
body hides the skill (an activation that injects nothing is dishonest).
The resources listing surfaces a skill's files WITHOUT reading them
(relative POSIX paths, the SKILL.md itself excluded).
"""

import logging
from dataclasses import dataclass
from pathlib import Path

logger = logging.getLogger("skills_catalog")

_FRONTMATTER_FENCE = "---"


@dataclass(frozen=True)
class DeployedSkill:
    """One served skill: the catalogue's facts, the body tier 2 injects,
    and the resource listing tier 3 reads from. ``directory`` is the
    skill's own directory — the confinement root the resource read
    resolves against."""

    name: str
    description: str
    body: str
    resources: tuple[str, ...]
    directory: Path


def _hidden(directory: Path, reason: str) -> None:
    logger.warning("skill %s hidden: %s", directory.name, reason)


def _split_frontmatter(text: str) -> tuple[str, str] | None:
    """The frontmatter block and the body, or None when the fences do not
    bound a block: the file must OPEN with ``---`` and a later line must
    CLOSE it. No closing fence, no skill."""
    lines = text.splitlines()
    if not lines or lines[0].strip() != _FRONTMATTER_FENCE:
        return None
    for index in range(1, len(lines)):
        if lines[index].strip() == _FRONTMATTER_FENCE:
            return "\n".join(lines[1:index]), "\n".join(lines[index + 1 :])
    return None


def _flat_scalar(frontmatter: str, key: str) -> str | None:
    """One ``key: value`` line's value, under the strict reader's rule:
    the frontmatter must be flat ``key: value`` lines — an indented line
    anywhere is rich YAML and refuses the whole block. A block indicator
    (``>``, ``|``, ...) in the value position is the folded/nested form —
    refused like any rich YAML."""
    value = None
    for line in frontmatter.splitlines():
        if line[:1] in (" ", "\t"):
            # Rich YAML (a nested map, a folded continuation) — the strict
            # reader refuses the whole block at the caller.
            return None
        stripped = line.strip()
        if stripped.startswith(f"{key}:"):
            candidate = stripped[len(key) + 1 :].strip()
            if candidate[:1] in (">", "|", "&", "*", "!", "[", "{"):
                return None
            value = candidate
    return value


def _resource_listing(directory: Path) -> tuple[str, ...]:
    """The skill's files, relative POSIX paths, SKILL.md excluded — the
    listing tier 3's tool surfaces so the model sees the resources without
    reading them."""
    return tuple(
        sorted(
            path.relative_to(directory).as_posix()
            for path in directory.rglob("*")
            if path.is_file() and path.name != "SKILL.md"
        )
    )


def load_skills(root: Path) -> tuple[DeployedSkill, ...]:
    """The deployment's served skills, name-sorted, every unserveable one
    hidden with its reason. A missing or file-not-directory root serves
    nothing; a ``SKILL.md`` at the ROOT is not a skill (the deployment's
    skill directory holds one directory per skill)."""
    if not root.is_dir():
        return ()
    skills: list[DeployedSkill] = []
    for directory in sorted(path for path in root.iterdir() if path.is_dir()):
        skill_file = directory / "SKILL.md"
        if not skill_file.is_file():
            _hidden(directory, "no SKILL.md in the skill directory")
            continue
        try:
            text = skill_file.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError) as failed:
            _hidden(directory, f"unreadable SKILL.md: {type(failed).__name__}")
            continue
        split = _split_frontmatter(text)
        if split is None:
            _hidden(directory, "the frontmatter fences do not bound a block")
            continue
        frontmatter, body = split
        # An indented line means the block is rich YAML: hide whatever the
        # keys say — the strict reader serves flat key: value blocks only.
        if any(line[:1] in (" ", "\t") for line in frontmatter.splitlines()):
            _hidden(directory, "rich YAML frontmatter (the strict reader serves flat key: value blocks)")
            continue
        name = _flat_scalar(frontmatter, "name")
        description = _flat_scalar(frontmatter, "description")
        if not name:
            _hidden(directory, "no plain 'name' scalar in the frontmatter")
            continue
        if name != directory.name:
            _hidden(directory, f"frontmatter name {name!r} does not match the directory name")
            continue
        if not description:
            _hidden(directory, "no plain 'description' scalar in the frontmatter")
            continue
        stripped_body = body.strip()
        if not stripped_body:
            _hidden(directory, "empty body (an activation that injects nothing is dishonest)")
            continue
        skills.append(
            DeployedSkill(
                name=name,
                description=description,
                body=stripped_body,
                resources=_resource_listing(directory),
                directory=directory,
            )
        )
    return tuple(skills)


def skills_catalogue_text(skills: tuple[DeployedSkill, ...]) -> str:
    """The tier-1 catalogue: the standard's behavioural block followed by
    one line per served skill. Empty when nothing is served — the ADR's
    rule: no catalogue and no tool for an empty set."""
    if not skills:
        return ""
    lines = [
        "The deployment ships these procedures (skills). When a task matches one's description, "
        "call activate_skill with that skill's exact name before doing the task.",
    ]
    lines.extend(f"- {skill.name}: {skill.description}" for skill in skills)
    return "\n".join(lines)
