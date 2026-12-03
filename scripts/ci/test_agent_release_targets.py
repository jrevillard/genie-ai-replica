#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for the agent-service release-target derivation.

The promote lanes ask ONE question at a release: did THIS target's inputs
move since the previous release tag? The script's contract is a set of
named outcomes over the diff paths — every test drives targets_for() over
a path list that trips exactly one rule and asserts the returned set, so
a rule that stops discriminating is a red test and not a silently
over-published tag surface (the property the lock checker's test file
carries).
"""

import importlib.util
from pathlib import Path

SCRIPT = Path(__file__).with_name("agent-release-targets.py")


def _load_script():
    spec = importlib.util.spec_from_file_location("agent_release_targets", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_script = _load_script()
targets_for = _script.targets_for


def test_a_shared_layer_change_moves_the_whole_family():
    """The driver lives in the shared COPY layer: any agent source change
    rebuilds every target's bytes — all three tags move. The table names
    the distinct rule INPUTS (the driver, the Dockerfile, the base tree,
    the extras the variant pins ride): four paths, one rule, one
    expectation — the family."""
    shared_paths = [
        "components/agent-service/agent/orchestrator.py",
        "components/agent-service/Dockerfile",
        "components/agent-service/requirements.txt",
        "components/agent-service/pyproject.toml",
    ]
    for path in shared_paths:
        assert targets_for([path]) == {"base", "pydantic-ai", "deep-agents"}, path


def test_the_base_tree_is_not_a_variant_dep():
    """requirements.txt is NOT in the variant-deps map: a copy-paste that
    scoped it to one variant would hand the other two images a version
    they do not carry — this pin stays family-wide."""
    assert "components/agent-service/requirements.txt" not in _script.VARIANT_DEPS


def test_a_base_dependency_bump_moves_the_whole_family():
    """requirements.txt is the base tree BOTH variant locks include (-r):
    its pins are every image's pins."""
    assert targets_for(["components/agent-service/requirements.txt"]) == {
        "base",
        "pydantic-ai",
        "deep-agents",
    }


def test_a_pydantic_dep_only_bump_moves_the_pydantic_target_alone():
    """The dep-only scoping the operator ruling names: a variant lock's
    change moves THAT variant's tag — the base image's bytes (and the
    other variant's) did not move."""
    paths = ["components/agent-service/requirements-pydantic.txt"]
    assert targets_for(paths) == {"pydantic-ai"}


def test_a_deep_agents_dep_only_bump_moves_the_deep_agents_target_alone():
    assert targets_for(["components/agent-service/requirements-deep-agents.txt"]) == {"deep-agents"}


def test_a_variant_compile_input_counts_as_its_dep_bump():
    assert targets_for(["components/agent-service/requirements-deep-agents.in"]) == {"deep-agents"}
    assert targets_for(["components/agent-service/requirements-pydantic.in"]) == {"pydantic-ai"}


def test_a_variant_driver_source_moves_its_target_and_the_family():
    """The driver modules ride the shared COPY layer INTO every image: a
    change under agent/ is family-wide even when it only serves one
    runtime (the other images' bytes change too — the layer is shared)."""
    paths = ["components/agent-service/agent/runtimes/pydantic_ai.py"]
    assert targets_for(paths) == {"base", "pydantic-ai", "deep-agents"}


def test_a_test_tree_bump_moves_nothing():
    """The test lock composes the variant locks and the tools: its bytes
    ride no registry tag — its churn is not a release event."""
    assert targets_for(["components/agent-service/requirements-test.txt"]) == set()
    assert targets_for(["components/agent-service/requirements-test.in"]) == set()


def test_a_mixed_diff_moves_the_union():
    """One diff carrying a dep-only bump AND a shared change: the union —
    the variant moved AND the family's bytes moved, so everything moves."""
    assert targets_for(
        [
            "components/agent-service/requirements-deep-agents.txt",
            "components/agent-service/agent/orchestrator.py",
        ]
    ) == {"base", "pydantic-ai", "deep-agents"}


def test_the_ci_file_itself_moves_nothing():
    """The source-changes anchor names .gitlab-ci.yml (an edit there must
    run the lanes) — but a CI-file change ships no image bytes."""
    assert targets_for([".gitlab-ci.yml"]) == set()


def test_paths_outside_the_agent_service_move_nothing():
    # The prefix carries its trailing slash: a sibling directory that
    # shares the name's stem ("agent-service-extra") is not the service.
    assert targets_for(["components/gov-chat-backend/index.js"]) == set()
    assert targets_for(["components/agent-service-extra/x"]) == set()


def test_the_cli_prints_the_affected_set_one_per_line(capsys):
    """The promote lanes substring-match this stdout — the format IS the
    contract: sorted, one target per line, nothing else. A format
    regression (space-joined, a renamed target) silently flips lanes to
    always-skip. The CLI consumes git's repo-relative diff paths."""
    code = _script.main(["agent-release-targets.py", "components/agent-service/requirements-pydantic.txt"])
    assert capsys.readouterr().out == "pydantic-ai\n"
    assert code == 0


def test_an_empty_diff_moves_nothing():
    """A release that touches no agent path publishes no agent tag — the
    lane skips with its printed reason instead of re-pushing bytes that
    did not move."""
    assert targets_for([]) == set()
