# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pipeline vocabulary in the seam: a pack declares its pipeline row
against ``agent.kernel_contracts`` only (ADR agentic-018 T3).

The seam holds ONE declaration of the spec types; the core's own home
(``pipelines.base``) re-exports the same objects, so a pack's import and a
core module's import can never disagree.
"""

import ast
from pathlib import Path

from agent import kernel_contracts
from pipelines import base


def test_the_seam_holds_the_pipeline_vocabulary():
    assert kernel_contracts.PipelineSpec is not None
    assert kernel_contracts.StepSpec is not None
    assert kernel_contracts.StepBudget is not None
    assert kernel_contracts.PauseSpec is not None


def test_the_core_home_re_exports_the_same_declarations():
    """Identity, not equality: a second declaration could drift."""
    assert base.PipelineSpec is kernel_contracts.PipelineSpec
    assert base.StepSpec is kernel_contracts.StepSpec
    assert base.StepBudget is kernel_contracts.StepBudget
    assert base.PauseSpec is kernel_contracts.PauseSpec


def test_the_spec_arithmetic_lives_on_the_one_declaration():
    spec = kernel_contracts.PipelineSpec(
        name="demo",
        steps=(
            kernel_contracts.StepSpec(
                name="a",
                kind="agent",
                tools=(),
                required=True,
                budget=kernel_contracts.StepBudget(max_model_calls=2, wall_clock_share=0.1, max_tool_calls=1),
            ),
            kernel_contracts.StepSpec(
                name="b",
                kind="direct",
                tools=(),
                required=True,
                budget=kernel_contracts.StepBudget(max_model_calls=1, wall_clock_share=0.1, max_tool_calls=2),
            ),
        ),
        binder=lambda *a, **k: {},
    )
    assert spec.declared_model_calls == 3
    assert spec.declared_tool_calls == 3


def test_the_seam_imports_no_pipeline_module():
    """The seam is the bottom of the graph: if it imported pipelines (or
    agent.runtime, the cycle's original edge), a pack importing the seam
    would drag the kernel's internals in with it."""
    tree = ast.parse(Path(kernel_contracts.__file__).read_text(encoding="utf-8"))
    imported = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.add(node.module)
    assert not any(name == "pipelines" or name.startswith("pipelines.") for name in imported)
    assert not any(name == "agent.runtime" for name in imported)
