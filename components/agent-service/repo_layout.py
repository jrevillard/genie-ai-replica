# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The repository-layout discovery the component's own surfaces share.

The test suite (tests/conftest.py) and the measurement harness
(measurement/s05_pipeline_comparison.py) both read peers OUTSIDE this
component — the shipped tool catalog, the mock scheduler, the baselines
fixtures, the deployed chatqna source, the rag-benchmarks assessment set.
They resolve those peers through ONE walk-up rule, anchored on the layout
marker, so a checkout at any depth resolves and a component-only checkout
finds no root and skips honestly instead of erroring on a tree depth
(#2309)."""

from pathlib import Path


def discover_repo_root(component_root: Path) -> Path | None:
    """The repository root, found by walking UP from the component root to
    the layout marker — the ancestor whose ``components/agent-service`` IS
    the component (#2309: never a fixed parent count, which only fits one
    tree depth). A relocated, component-only checkout has no marker and
    finds no root: the caller's out-of-component peers resolve to ``None``
    and the surfaces that read them skip."""
    for ancestor in component_root.parents:
        if ancestor / "components" / "agent-service" == component_root:
            return ancestor
    return None


__all__ = ["discover_repo_root"]
