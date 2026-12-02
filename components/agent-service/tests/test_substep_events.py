# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The substep payload contract: a runtime's internal machinery (its
sub-agents, its summarization legs) reports through the SAME step kinds —
the payload carries WHO ran it (`owner`) and HOW DEEP (`depth`). The one
home of that shape is the payload builders here under test; the
top-level runner's payloads carry NEITHER field and that frozen surface
is pinned by the runner suite's exact-payload assertions
(``test_steps_run_in_order_with_one_event_pair_each``) — the BFF
projects a payload without owner onto a frame without owner."""

import pytest

from agent.events import step_finished_payload, step_started_payload


def test_the_substep_started_payload_carries_owner_and_depth():
    payload = step_started_payload(step="draft", plan="worker", owner="task:worker", depth=1)
    assert payload == {"step": "draft", "plan": "worker", "owner": "task:worker", "depth": 1}


def test_the_substep_finished_payload_carries_owner_and_depth_and_the_status():
    payload = step_finished_payload(step="draft", status="finished", plan="worker", owner="task:worker", depth=1)
    assert payload == {
        "step": "draft",
        "status": "finished",
        "plan": "worker",
        "owner": "task:worker",
        "depth": 1,
    }
    failed = step_finished_payload(
        step="draft", status="failed", plan="worker", owner="task:worker", depth=2, reason="cap breached"
    )
    assert failed["reason"] == "cap breached"
    skipped = step_finished_payload(step="draft", status="skipped", plan="worker", owner="task:worker", depth=1)
    assert skipped["status"] == "skipped"


def test_the_attribution_carries_canonical_types_only():
    """A boolean depth is not a depth; a numeric owner is not a name —
    the builders type-check what they mint (the payload builders are the
    ONE home of the shape; a malformed attribution never leaves the
    source)."""
    with pytest.raises(ValueError):
        step_started_payload(step="draft", plan="worker", owner="task:worker", depth=True)
    with pytest.raises(ValueError):
        step_started_payload(step="draft", plan="worker", owner=123, depth=1)
    with pytest.raises(ValueError):
        step_finished_payload(step="draft", status="finished", plan="worker", owner="task:worker", depth="1")


def test_depth_must_be_positive_and_the_owner_non_empty():
    """A substep without attribution is a top-level step misreported —
    the builders refuse to mint one."""
    with pytest.raises(ValueError):
        step_started_payload(step="draft", plan="worker", owner="", depth=1)
    with pytest.raises(ValueError):
        step_finished_payload(step="draft", status="finished", plan="worker", owner="task:worker", depth=0)
