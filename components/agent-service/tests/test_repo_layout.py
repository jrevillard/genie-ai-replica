# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The suite's repo-layout discovery (#2309).

Every peer path that reaches OUTSIDE this component (the shipped catalog,
the mock-scheduler fixture, the BFF sources, the baselines fixtures, the
deployed chatqna source, the rag-benchmarks assessment set) resolves
through ONE walk-up discovery anchored on the layout marker — never a
fixed parent count, which a component-only checkout cannot satisfy. The
rule lives in repo_layout.py; both consumers (the suite's conftest and
the s05 measurement harness) read the same function."""

import pytest
from conftest import REPO_ROOT, peer_missing

from measurement.s05_pipeline_comparison import REPO_ROOT as S05_REPO_ROOT
from repo_layout import discover_repo_root

# The shipped-layout guard BOTH root tripwires read: a component-only
# checkout has no discovered root, and the tripwires that assert one skip
# (the unguarded tests pin the discovery's None behavior).
_skips_without_repo_root = pytest.mark.skipif(
    peer_missing(REPO_ROOT),
    reason="this checkout IS component-only: no repository root to discover (the shipped-layout tripwires need one)",
)


def test_the_discovery_walks_up_to_the_layout_marker(tmp_path):
    """The repository root is the ancestor whose ``components/agent-service``
    IS the component root — found by walking up from the component, so a
    checkout nested at any depth resolves."""
    component = tmp_path / "some" / "other" / "depth" / "components" / "agent-service"
    component.mkdir(parents=True)
    assert discover_repo_root(component) == tmp_path / "some" / "other" / "depth"


def test_the_discovery_yields_none_outside_the_repository_layout(tmp_path):
    """A component-only checkout (no ``components/`` marker above the
    component) finds no root: the out-of-component peers are absent, and
    the suites that read them skip instead of erroring on a tree depth."""
    component = tmp_path / "somewhere" / "agent-service"
    component.mkdir(parents=True)
    assert discover_repo_root(component) is None


def test_the_peer_predicate_reads_the_discovered_peers(tmp_path):
    """``peer_missing`` folds the two absence facts into ONE predicate: a
    peer that resolved to ``None`` (no discovered root) and a peer whose
    path is absent from the checkout are the same skip condition."""
    assert peer_missing(None) is True
    assert peer_missing(tmp_path / "absent-peer.json") is True
    present = tmp_path / "peer.json"
    present.write_text("{}", encoding="utf-8")
    assert peer_missing(present) is False


@_skips_without_repo_root
def test_this_suite_discovers_the_repository_root():
    """In the shipped layout the discovered root IS the repository root —
    the ancestor carrying the marker this checkout lives under."""
    assert REPO_ROOT is not None
    assert (REPO_ROOT / "components" / "agent-service").is_dir()


@_skips_without_repo_root
def test_the_s05_measurement_harness_discovers_the_repository_root():
    """The measurement harness resolves the SAME root through the SAME rule:
    in the shipped layout its module-level ``REPO_ROOT`` is not None. A
    broken discovery there would silently SKIP the comparison suite — its
    peer guard reads the None constant — instead of failing."""
    assert S05_REPO_ROOT is not None
    assert (S05_REPO_ROOT / "components" / "agent-service").is_dir()
    assert S05_REPO_ROOT == REPO_ROOT
