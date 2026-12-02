# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The suite's repo-layout discovery (#2309).

Every peer path that reaches OUTSIDE this component (the shipped catalog,
the mock-scheduler fixture, the BFF sources, the baselines fixtures, the
deployed chatqna source, the rag-benchmarks assessment set) resolves
through ONE walk-up discovery anchored on the layout marker — never a
fixed parent count, which a component-only checkout cannot satisfy."""

from pathlib import Path

import pytest
from conftest import REPO_ROOT, _discover_repo_root

from measurement.s05_pipeline_comparison import _discover_repo_root as _s05_discover_repo_root


def test_the_discovery_walks_up_to_the_layout_marker(tmp_path):
    """The repository root is the ancestor whose ``components/agent-service``
    IS the component root — found by walking up from the component, so a
    checkout nested at any depth resolves."""
    component = tmp_path / "some" / "other" / "depth" / "components" / "agent-service"
    component.mkdir(parents=True)
    assert _discover_repo_root(component) == tmp_path / "some" / "other" / "depth"


def test_the_discovery_yields_none_outside_the_repository_layout(tmp_path):
    """A component-only checkout (no ``components/`` marker above the
    component) finds no root: the out-of-component peers are absent, and
    the suites that read them skip instead of erroring on a tree depth."""
    component = tmp_path / "somewhere" / "agent-service"
    component.mkdir(parents=True)
    assert _discover_repo_root(component) is None


@pytest.mark.skipif(
    REPO_ROOT is None,
    reason="this checkout IS component-only: no repository root to discover (the other two tests pin that)",
)
def test_this_suite_discovers_the_repository_root():
    """In the shipped layout the discovered root IS the repository root —
    the ancestor carrying the marker this checkout lives under."""
    assert REPO_ROOT is not None
    assert (REPO_ROOT / "components" / "agent-service").is_dir()


def test_the_two_discovery_copies_agree(tmp_path):
    """The walk-up rule lives in TWO copies (the suite's conftest and the
    s05 measurement script — the script cannot import the suite): they
    agree on the layouts this pin visits (one synthetic, the live
    checkout) — a drift in the walk rule, the marker or the signature
    semantics turns this red."""
    component = tmp_path / "some" / "depth" / "components" / "agent-service"
    component.mkdir(parents=True)
    assert _discover_repo_root(component) == tmp_path / "some" / "depth"
    assert _s05_discover_repo_root(component) == tmp_path / "some" / "depth"
    assert _s05_discover_repo_root(component) == _discover_repo_root(component)
    assert _s05_discover_repo_root(Path(__file__).resolve().parents[1]) == REPO_ROOT
