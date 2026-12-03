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


targets_for = None  # set at import below


def setup_function(_):
    global targets_for
    targets_for = _load_script().targets_for


def test_a_shared_layer_change_moves_the_whole_family():
    """The driver lives in the shared COPY layer: any agent source change
    rebuilds every target's bytes — all three tags move."""
    paths = ["components/agent-service/agent/orchestrator.py"]
    assert targets_for(paths) == {"base", "pydantic-ai", "deep-agents"}


def test_the_dockerfile_moves_the_whole_family():
    assert targets_for(["components/agent-service/Dockerfile"]) == {
        "base",
        "pydantic-ai",
        "deep-agents",
    }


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


def test_paths_outside_the_agent_service_move_nothing():
    assert targets_for(["components/gov-chat-backend/index.js"]) == set()


def test_an_empty_diff_moves_nothing():
    """A release that touches no agent path publishes no agent tag — the
    lane skips with its printed reason instead of re-pushing bytes that
    did not move."""
    assert targets_for([]) == set()


def test_the_pyproject_moves_the_family():
    """The extras carry the variant pins the images install: a pyproject
    change is a family change (it may widen the base contract)."""
    assert targets_for(["components/agent-service/pyproject.toml"]) == {
        "base",
        "pydantic-ai",
        "deep-agents",
    }
