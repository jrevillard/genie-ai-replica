# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The seam module: the types a tool source exchanges with the kernel.

The seam is ONE module, so a pack has a single import to write and the
architecture ratchet has a single allowance to police. The types keep
their identity when they move: the old homes re-export them, so a second
declaration cannot drift from the first.
"""

from agent import kernel_contracts
from agent.registry import ApprovalRequired, ToolDefinition, UnregisteredToolError
from agent.sources import EGRESS_EXTERNAL, EGRESS_INTERNAL, EGRESS_OPEN_WEB, ToolSource, ToolSourceContext


def test_the_seam_holds_the_tool_types():
    assert kernel_contracts.ToolDefinition is ToolDefinition
    assert kernel_contracts.ToolExecutor is not None
    assert kernel_contracts.ToolKind is not None
    assert kernel_contracts.UnregisteredToolError is UnregisteredToolError
    assert kernel_contracts.ApprovalRequired is ApprovalRequired


def test_the_seam_holds_the_source_port_and_the_bundle():
    assert kernel_contracts.ToolSource is ToolSource
    assert kernel_contracts.ToolSourceContext is ToolSourceContext


def test_the_seam_holds_the_egress_vocabulary():
    assert (
        kernel_contracts.EGRESS_INTERNAL,
        kernel_contracts.EGRESS_OPEN_WEB,
        kernel_contracts.EGRESS_EXTERNAL,
    ) == (EGRESS_INTERNAL, EGRESS_OPEN_WEB, EGRESS_EXTERNAL)


def test_the_seam_re_exports_the_contract_types_a_pack_needs():
    from capabilities import contract

    assert kernel_contracts.CallerContext is contract.CallerContext
    assert kernel_contracts.OperationBudget is contract.OperationBudget
    assert kernel_contracts.CapabilityError is contract.CapabilityError
    assert kernel_contracts.AuthorizationError is contract.AuthorizationError
    assert kernel_contracts.TransientError is contract.TransientError


def test_the_seam_holds_the_pipeline_vocabulary_and_the_core_home_agrees():
    """A pack declares a pipeline row against the seam only (ADR
    agentic-018 T3). Identity, not equality: the core's home re-exports the
    same declarations, so the two can never drift."""
    from pipelines import base

    assert base.PipelineSpec is kernel_contracts.PipelineSpec
    assert base.StepSpec is kernel_contracts.StepSpec
    assert base.StepBudget is kernel_contracts.StepBudget
    assert base.PauseSpec is kernel_contracts.PauseSpec
    assert base.PAUSE_STEP_KIND == kernel_contracts.PAUSE_STEP_KIND
    assert base.PAUSE_SLOT_MARKER == kernel_contracts.PAUSE_SLOT_MARKER
