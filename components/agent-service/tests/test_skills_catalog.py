# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The deployed skills catalogue's tests: the loader reads the deployment's
skill directory, hides everything it cannot serve HONESTLY (fail-closed —
a malformed skill is hidden with a log line naming it, never half-served),
and the catalogue text is the tier-1 disclosure the activation tool's
description carries."""

import logging

import pytest

from skills_catalog import DeployedSkill, load_skills, skills_catalogue_text

_WELL_FORMED = """---
name: triage-checklist
description: When the task is triaging permit applications, load this procedure.
---

Read the permits table first, then run the triage steps in order.
See references/scores.md for the scoring rubric.
"""

_SECOND = """---
name: report-template
description: When the task asks for a situation report, follow this template.
---

The report has four sections: summary, findings, actions, annexes.
"""


def _write_skill(root, name, content, extra_files=()):
    directory = root / name
    directory.mkdir(parents=True)
    (directory / "SKILL.md").write_text(content, encoding="utf-8")
    for relative, text in extra_files:
        path = directory / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    return directory


@pytest.fixture()
def skills_dir(tmp_path):
    return tmp_path / "skills"


def test_the_loader_serves_a_well_formed_skill_with_its_resources(skills_dir):
    _write_skill(
        skills_dir,
        "triage-checklist",
        _WELL_FORMED,
        extra_files=(
            ("references/scores.md", "the rubric"),
            ("scripts/export.py", "print('read, never run')"),
        ),
    )
    skills = load_skills(skills_dir)
    assert len(skills) == 1
    skill = skills[0]
    assert isinstance(skill, DeployedSkill)
    assert skill.name == "triage-checklist"
    assert skill.description == "When the task is triaging permit applications, load this procedure."
    assert "run the triage steps in order" in skill.body
    assert skill.resources == ("references/scores.md", "scripts/export.py")
    assert skill.directory.name == "triage-checklist"


def test_the_loader_serves_skills_sorted_by_name(skills_dir):
    _write_skill(skills_dir, "report-template", _SECOND)
    _write_skill(skills_dir, "triage-checklist", _WELL_FORMED)
    assert [skill.name for skill in load_skills(skills_dir)] == ["report-template", "triage-checklist"]


def test_a_directory_without_skill_md_is_hidden_with_a_log(skills_dir, caplog):
    _write_skill(skills_dir, "triage-checklist", _WELL_FORMED)
    orphan = skills_dir / "not-a-skill"
    orphan.mkdir()
    (orphan / "README.md").write_text("no SKILL.md here", encoding="utf-8")
    with caplog.at_level(logging.WARNING, logger="skills_catalog"):
        skills = load_skills(skills_dir)
    assert [skill.name for skill in skills] == ["triage-checklist"]
    assert any("not-a-skill" in record.message for record in caplog.records)


@pytest.mark.parametrize(
    "content",
    [
        # No frontmatter at all.
        "just a body, no fences\n",
        # Frontmatter that closes nowhere.
        "---\nname: triage-checklist\ndescription: never closed\n",
        # Name missing.
        "---\ndescription: a description without a name\n---\n\nBody.\n",
        # Name does not match the directory (the standard's identity rule).
        "---\nname: other-name\ndescription: mismatched name\n---\n\nBody.\n",
        # Description missing.
        "---\nname: triage-checklist\n---\n\nBody.\n",
        # Empty body: an activation that injects nothing is dishonest.
        "---\nname: triage-checklist\ndescription: a skill with no body\n---\n\n   \n",
        # Rich YAML the strict reader refuses: hidden, never half-parsed.
        "---\nname: triage-checklist\ndescription: >\n  a folded description\nmetadata:\n  key: value\n---\n\nBody.\n",
    ],
)
def test_a_malformed_skill_is_hidden_with_a_log(skills_dir, content, caplog):
    _write_skill(skills_dir, "triage-checklist", content)
    with caplog.at_level(logging.WARNING, logger="skills_catalog"):
        skills = load_skills(skills_dir)
    assert skills == ()
    assert any("triage-checklist" in record.message for record in caplog.records)


def test_a_missing_directory_serves_nothing(skills_dir):
    assert load_skills(skills_dir) == ()


def test_a_file_in_the_root_is_not_a_skill(skills_dir):
    skills_dir.mkdir(parents=True)
    (skills_dir / "SKILL.md").write_text(_WELL_FORMED, encoding="utf-8")
    assert load_skills(skills_dir) == ()


def test_the_catalogue_text_carries_the_behaviour_block_and_the_served_set(skills_dir):
    _write_skill(skills_dir, "triage-checklist", _WELL_FORMED)
    _write_skill(skills_dir, "report-template", _SECOND)
    text = skills_catalogue_text(load_skills(skills_dir))
    assert "activate_skill" in text
    assert "- report-template: When the task asks for a situation report" in text
    assert "- triage-checklist: When the task is triaging permit applications" in text


def test_an_empty_catalogue_text_is_empty(skills_dir):
    assert skills_catalogue_text(()) == ""
