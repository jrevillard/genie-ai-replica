# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The host-declared pipeline registry.

The plan -> pipeline mapping is the HOST's declaration: the core resolves
a plan through the mapping it is handed and knows no plan of its own, so a
pack's pipeline is a row in the host's registry, never a kernel edit.
"""

import pytest

from pipeline_registry import DECLARED_PIPELINES
from pipelines.driver import UnknownPlanError, resolve_pipeline


def test_the_host_declares_the_deployment_s_plans():
    assert "errand" in DECLARED_PIPELINES
    assert "extended_research" in DECLARED_PIPELINES


def test_an_absent_plan_is_a_simple_run():
    assert resolve_pipeline(None, DECLARED_PIPELINES) is None


def test_a_declared_plan_resolves():
    assert resolve_pipeline("errand", DECLARED_PIPELINES).name == "errand"


def test_an_unknown_plan_names_the_declared_ones():
    with pytest.raises(UnknownPlanError) as refusal:
        resolve_pipeline("nope", DECLARED_PIPELINES)
    assert "errand" in str(refusal.value)


def test_a_registry_that_declares_nothing_refuses_every_plan():
    """Fail-closed: a deployment that declares no plan has no plan — the
    refusal names the empty declaration rather than guessing one."""
    with pytest.raises(UnknownPlanError) as refusal:
        resolve_pipeline("errand", {})
    assert "none" in str(refusal.value)
