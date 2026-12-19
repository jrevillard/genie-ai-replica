# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The skill source's tests (ADR agentic-012 §4-§9): one catalogued
activation tool whose name parameter is constrained to the served set (the
schema is the hint, the executor is the enforcement), the structured
wrapping for the body tier, a second catalogued tool whose resource read is
confined to the ACTIVATED skill's directory, the dedup (a skill already in
the run's context is not injected twice), and guidance that settles
nothing (kind undeclared — the classifier fails closed)."""

import asyncio

from agent.skills import SkillToolSource
from capabilities.contract import CallerContext, OperationBudget
from skills_catalog import DeployedSkill

BUDGET = OperationBudget(timeout_ms=20000, max_results=5, max_result_bytes=262144)
CONTEXT = CallerContext(authorized_graph_names=("G",))
CATALOGUE = (
    "The deployment ships these procedures (skills). When a task matches one's description, "
    "call activate_skill with that skill's exact name before doing the task.\n"
    "- triage-checklist: When the task is triaging permit applications, load this procedure."
)


def _skill(
    tmp_path,
    name="triage-checklist",
    body="Read the permits table first.",
    resources=(("references/scores.md", "the rubric"),),
):
    directory = tmp_path / name
    directory.mkdir(parents=True)
    for relative, text in resources:
        path = directory / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    return DeployedSkill(
        name=name,
        description="When the task is triaging permit applications, load this procedure.",
        body=body,
        resources=tuple(relative for relative, _text in resources),
        directory=directory,
    )


def _pairs(tmp_path):
    skill = _skill(tmp_path)
    source = SkillToolSource(skills=(skill,), catalogue_text=CATALOGUE, operation_budget=BUDGET)
    return {definition.name: (definition, executor) for definition, executor in source.tools(CONTEXT, None)}, skill


def test_the_source_declares_the_two_catalogued_tools_with_the_catalogue_as_tier_1(tmp_path):
    pairs, _skill = _pairs(tmp_path)
    assert set(pairs) == {"activate_skill", "read_skill_resource"}
    activation, _ = pairs["activate_skill"]
    # Tier 1: the catalogue rides the activation tool's DESCRIPTION.
    assert activation.description == CATALOGUE
    assert activation.kind is None  # guidance settles nothing — undeclared, the classifier fails closed
    enum = activation.parameters["properties"]["name"]["enum"]
    assert enum == ["triage-checklist"]
    read, _ = pairs["read_skill_resource"]
    assert set(read.parameters["required"]) == {"skill", "path"}


def test_activation_wraps_the_body_in_the_standard_s_identifying_tags(tmp_path):
    pairs, skill = _pairs(tmp_path)
    _definition, executor = pairs["activate_skill"]
    result = asyncio.run(executor({"name": "triage-checklist"}))
    text = result["result"]
    assert '<skill name="triage-checklist"' in text
    assert "<skill_resources>" in text
    assert "- references/scores.md" in text
    assert "Read the permits table first." in text
    assert "relative to the skill directory" in text
    # The directory note names the ACTUAL directory (the resource paths
    # resolve against it).
    assert skill.directory.name in text


def test_a_second_activation_is_the_dedup_note_not_a_second_injection(tmp_path):
    pairs, _skill = _pairs(tmp_path)
    _definition, executor = pairs["activate_skill"]
    first = asyncio.run(executor({"name": "triage-checklist"}))
    second = asyncio.run(executor({"name": "triage-checklist"}))
    assert "Read the permits table first." not in second["result"]
    assert "already" in second["result"]
    assert "Read the permits table first." in first["result"]


def test_an_unserved_name_is_refused_by_the_executor(tmp_path):
    pairs, _skill = _pairs(tmp_path)
    _definition, executor = pairs["activate_skill"]
    result = asyncio.run(executor({"name": "not-shipped"}))
    assert "error" in result
    assert "not-shipped" in result["error"]


def test_a_resource_read_serves_the_file_from_the_listing(tmp_path):
    pairs, _skill = _pairs(tmp_path)
    _definition, activate = pairs["activate_skill"]
    asyncio.run(activate({"name": "triage-checklist"}))
    _definition, read = pairs["read_skill_resource"]
    result = asyncio.run(read({"skill": "triage-checklist", "path": "references/scores.md"}))
    assert result["content"] == "the rubric"


def test_a_resource_read_before_activation_is_refused(tmp_path):
    pairs, _skill = _pairs(tmp_path)
    _definition, read = pairs["read_skill_resource"]
    result = asyncio.run(read({"skill": "triage-checklist", "path": "references/scores.md"}))
    assert "error" in result
    assert "activate" in result["error"]


def test_a_resource_path_escaping_the_skill_directory_is_refused(tmp_path):
    pairs, skill = _pairs(tmp_path)
    outside = tmp_path / "secret.txt"
    outside.write_text("the deployment's own bytes", encoding="utf-8")
    _definition, activate = pairs["activate_skill"]
    asyncio.run(activate({"name": "triage-checklist"}))
    _definition, read = pairs["read_skill_resource"]
    for path in ("../secret.txt", str(outside), "references/../../secret.txt"):
        result = asyncio.run(read({"skill": "triage-checklist", "path": path}))
        assert "error" in result, path
        # The refusal echoes the model's own path string (the house norm —
        # the model already knows what it asked for) but never the file's
        # CONTENT.
        assert "the deployment's own bytes" not in str(result)


def test_a_resource_outside_the_listing_but_inside_the_directory_is_served(tmp_path):
    # The confinement is the DIRECTORY (the ADR's rule), not the listing:
    # the listing surfaces, the directory fences. A path the body
    # references but the listing missed still resolves.
    pairs, skill = _pairs(tmp_path)
    (skill.directory / "extra-note.md").write_text("referenced from the body", encoding="utf-8")
    _definition, activate = pairs["activate_skill"]
    asyncio.run(activate({"name": "triage-checklist"}))
    _definition, read = pairs["read_skill_resource"]
    result = asyncio.run(read({"skill": "triage-checklist", "path": "extra-note.md"}))
    assert result["content"] == "referenced from the body"


def test_a_missing_resource_is_a_structured_error_never_a_crash(tmp_path):
    pairs, _skill = _pairs(tmp_path)
    _definition, activate = pairs["activate_skill"]
    asyncio.run(activate({"name": "triage-checklist"}))
    _definition, read = pairs["read_skill_resource"]
    result = asyncio.run(read({"skill": "triage-checklist", "path": "references/absent.md"}))
    assert "error" in result


def test_a_resource_read_is_byte_bounded_by_the_budget(tmp_path):
    skill = _skill(tmp_path, resources=(("big.md", "x" * 500),))
    tiny = OperationBudget(timeout_ms=20000, max_results=5, max_result_bytes=64)
    source = SkillToolSource(skills=(skill,), catalogue_text=CATALOGUE, operation_budget=tiny)
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}
    asyncio.run(pairs["activate_skill"]({"name": "triage-checklist"}))
    result = asyncio.run(pairs["read_skill_resource"]({"skill": "triage-checklist", "path": "big.md"}))
    assert len(result["content"].encode("utf-8")) <= 64
    assert result["truncated"] is True


def test_a_multibyte_resource_truncates_on_the_byte_boundary(tmp_path):
    """The bound counts UTF-8 BYTES and never splits a code point: a
    multi-byte resource cut at an odd byte limit serves byte_truncate's
    own cut — the first ``limit`` bytes' complete code points, the
    dangling continuation byte dropped, never served as replacement
    characters — and the ``truncated`` fact stays honest for a file whose
    byte size lands exactly on the cap."""

    # 201 UTF-8 bytes; the cap's 64-byte head splits the 32nd 'é'.
    skill = _skill(tmp_path, resources=(("multi.md", "a" + "é" * 100),))
    tiny = OperationBudget(timeout_ms=20000, max_results=5, max_result_bytes=63)
    source = SkillToolSource(skills=(skill,), catalogue_text=CATALOGUE, operation_budget=tiny)
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}
    asyncio.run(pairs["activate_skill"]({"name": "triage-checklist"}))
    result = asyncio.run(pairs["read_skill_resource"]({"skill": "triage-checklist", "path": "multi.md"}))
    assert result["content"] == "a" + "é" * 31
    assert result["truncated"] is True


def test_a_three_byte_code_point_split_by_the_cap_is_not_refused(tmp_path):
    """The cap can leave one or two bytes of a 3-byte code point in the
    head: the file is valid and merely cut, so the decoder's
    unexpected-end-of-data is tolerated instead of refusing the resource."""
    # 304 UTF-8 bytes; cap 5 -> head 6 bytes = "abcd" + the first byte of '€'.
    skill = _skill(tmp_path, resources=(("euro.md", "abcd" + "€" * 100),))
    tiny = OperationBudget(timeout_ms=20000, max_results=5, max_result_bytes=5)
    source = SkillToolSource(skills=(skill,), catalogue_text=CATALOGUE, operation_budget=tiny)
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}
    asyncio.run(pairs["activate_skill"]({"name": "triage-checklist"}))
    result = asyncio.run(pairs["read_skill_resource"]({"skill": "triage-checklist", "path": "euro.md"}))
    assert result["content"] == "abcd"
    assert result["truncated"] is True


def test_an_invalid_utf8_resource_is_refused_not_served_with_bytes_dropped(tmp_path):
    """A file whose invalid byte sits INSIDE the served window is invalid,
    not merely cut at the cap: the bounded read refuses it exactly as the
    unbounded read_text did, never serving the surround with the bad bytes
    silently dropped."""
    skill = _skill(tmp_path, resources=(("bad.md", "placeholder"),))
    (skill.directory / "bad.md").write_bytes(b"ok\xff" + b"x" * 200)
    # A cap SMALLER than the file: the head is cut, and the invalid byte is
    # inside the served window (the old "split" assumption would drop it).
    tiny = OperationBudget(timeout_ms=20000, max_results=5, max_result_bytes=64)
    source = SkillToolSource(skills=(skill,), catalogue_text=CATALOGUE, operation_budget=tiny)
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}
    asyncio.run(pairs["activate_skill"]({"name": "triage-checklist"}))
    result = asyncio.run(pairs["read_skill_resource"]({"skill": "triage-checklist", "path": "bad.md"}))
    assert result == {"error": "unreadable resource 'bad.md': UnicodeDecodeError"}


def test_a_resource_keeps_read_text_s_universal_newlines(tmp_path):
    """The binary read serves CRLF/CR verbatim; read_text translated them.
    The translation is part of the contract the bounded read preserves."""
    skill = _skill(tmp_path, resources=(("win.md", "a\r\nb\rc\n"),))
    source = SkillToolSource(skills=(skill,), catalogue_text=CATALOGUE, operation_budget=BUDGET)
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}
    asyncio.run(pairs["activate_skill"]({"name": "triage-checklist"}))
    result = asyncio.run(pairs["read_skill_resource"]({"skill": "triage-checklist", "path": "win.md"}))
    assert result["content"] == "a\nb\nc\n"


def test_a_resource_read_past_the_budget_answers_the_deadline(tmp_path, monkeypatch):
    """The read rides the operation budget's deadline (its ONE owner,
    run_within_deadline): a read that outlives it answers an error instead
    of parking the run."""
    import time

    import agent.skills as skills_module

    monkeypatch.setattr(skills_module, "_read_head", lambda path, limit: time.sleep(0.3) or b"late")
    skill = _skill(tmp_path)
    tiny = OperationBudget(timeout_ms=20, max_results=5, max_result_bytes=1024)
    source = SkillToolSource(skills=(skill,), catalogue_text=CATALOGUE, operation_budget=tiny)
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}
    asyncio.run(pairs["activate_skill"]({"name": "triage-checklist"}))
    result = asyncio.run(pairs["read_skill_resource"]({"skill": "triage-checklist", "path": "references/scores.md"}))
    assert "deadline" in result["error"]


def test_a_filesystem_timeout_is_unreadable_not_the_deadline(tmp_path, monkeypatch):
    """A filesystem-level ETIMEDOUT is an unreadable resource, never this
    operation's deadline: the deadline's own TimeoutError carries no errno,
    a filesystem one does (OSError maps ETIMEDOUT to TimeoutError)."""
    import errno

    import agent.skills as skills_module

    def _timed_out(path, limit):
        raise OSError(errno.ETIMEDOUT, "timed out")

    monkeypatch.setattr(skills_module, "_read_head", _timed_out)
    skill = _skill(tmp_path)
    source = SkillToolSource(skills=(skill,), catalogue_text=CATALOGUE, operation_budget=BUDGET)
    pairs = {definition.name: executor for definition, executor in source.tools(CONTEXT, None)}
    asyncio.run(pairs["activate_skill"]({"name": "triage-checklist"}))
    result = asyncio.run(pairs["read_skill_resource"]({"skill": "triage-checklist", "path": "references/scores.md"}))
    assert result["error"].startswith("unreadable resource")
