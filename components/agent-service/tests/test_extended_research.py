# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The extended-research pipeline's pins: the spec shape, the budget
arithmetic against the verification reserve, and the bounded prompts.

Mutation-sensitive pins: the plan output is TRUNCATED to the query cap
(never refused), an unparseable plan output is a step FAILURE (never a
fallback), and the synthesize evidence block DRAINS from the end when an
over-budget input arrives — the first branch's evidence survives a drain.
"""

import json

import pytest

from pipelines.extended_research import (
    EXTENDED_RESEARCH,
    PLAN_MAX_QUERIES,
    PLAN_QUERY_MAX_CHARS,
    SYNTH_EVIDENCE_MAX_CHARS,
    build_evidence_block,
    parse_plan_queries,
)


def test_the_spec_declares_the_five_point_six_shape():
    spec = EXTENDED_RESEARCH
    assert spec.name == "extended_research"
    by_name = {s.name: s for s in spec.steps}
    assert list(by_name) == ["plan_queries", "search", "synthesize"]
    assert by_name["plan_queries"].required is False
    assert by_name["plan_queries"].tools == ()
    assert by_name["search"].tools == ("web_search", "search_knowledge")
    assert by_name["synthesize"].required is True
    assert by_name["synthesize"].tools == ()


def test_the_budget_sum_fits_the_deadline_minus_the_reserve():
    # ADR agentic-006 §6: the per-step wall-clock shares' sum fits the
    # segment deadline minus the verification reserve — the fractions are
    # the chosen semantics, pinned HERE, never a runtime knob.
    shares = sum(s.budget.wall_clock_share for s in EXTENDED_RESEARCH.steps)
    assert shares <= 0.75  # the judge's reserve: 0.25 of the clock, stated in the module docstring


def test_plan_queries_output_is_parsed_and_bounded():
    # The plan step's raw output is a JSON array of query strings; more
    # than PLAN_MAX_QUERIES entries is TRUNCATED (the tunable bound
    # truncates, it never refuses).
    raw = json.dumps([f"q{i}" for i in range(9)])
    queries = parse_plan_queries(raw)
    assert len(queries) == PLAN_MAX_QUERIES


def test_unparseable_plan_output_is_a_step_failure_not_a_fallback():
    with pytest.raises(RuntimeError, match="plan"):
        parse_plan_queries("not json at all")


def test_synthesize_evidence_block_is_bounded_and_keeps_the_first_branch():
    # The SHIPPED shape (4 branches x 2000 chars + question 2000 = ~10k)
    # cannot reach the 12000 bound — the drain is live for OVER-BUDGET
    # synthetic inputs only (a longer branch list; the pure function
    # accepts any sequence). The shipped-shape no-drain is recorded HERE,
    # not silently assumed.
    branches = [f"branch {i} " + "x" * 3000 for i in range(4)]
    block = build_evidence_block(branches, question="q" * 2000)
    assert len(block) <= SYNTH_EVIDENCE_MAX_CHARS
    assert "branch 0" in block  # the FIRST branch survives
    assert len(build_evidence_block(branches, question="")) <= SYNTH_EVIDENCE_MAX_CHARS


def test_the_drain_fires_on_an_over_budget_synthetic_input():
    # 8 branches x 3000 chars = 24k > 12000: the drain cuts the LATER
    # branches until the block fits — the FIRST branch survives a drain
    # (the floor rule: the earliest evidence is never the first cut).
    branches = [f"branch {i} " + "x" * 3000 for i in range(8)]
    block = build_evidence_block(branches, question="")
    assert len(block) <= SYNTH_EVIDENCE_MAX_CHARS
    assert "branch 0" in block
    assert "branch 7" not in block  # the LAST branch is cut first


def test_the_parse_happens_before_any_bound():
    """A bound applied to the RAW reply would cut a well-formed array
    mid-string and manufacture the very JSONDecodeError it was meant to
    cap (measured failure mode, 2026-11-27 review): the parse consumes
    the WHOLE reply, the per-query bound lands after, on each parsed
    query's text."""
    long_a, long_b = "a" * 250, "b" * 250
    raw = json.dumps([long_a, long_b, "", 42, None])
    queries = parse_plan_queries(raw)
    assert queries == [long_a[:PLAN_QUERY_MAX_CHARS], long_b[:PLAN_QUERY_MAX_CHARS]]
    assert all(len(q) <= PLAN_QUERY_MAX_CHARS for q in queries)


def test_an_over_bound_question_never_drains_all_the_evidence():
    """The question is bounded to its share BEFORE the drain sums it: a
    15k-char question pops NO evidence entry (the r2 review — an
    unbounded question drained every entry and still violated the
    bound)."""
    branches = tuple(f"branch {i} evidence" for i in range(4))
    block = build_evidence_block(branches, question="q" * 15000)
    assert "branch 0 evidence" in block
    assert len(block) <= SYNTH_EVIDENCE_MAX_CHARS
