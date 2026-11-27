# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The extended-research pipeline (spec §5.6, ADR agentic-006 §8).

plan_queries (agent, no tools, optional) → search (fan-out, one run per
query, web_search + search_knowledge, branches optional) → synthesize
(agent, no tools, required). The verify row of §5.6 is NOT a step here:
it is the core's existing verification envelope (``governed_run``), which
runs after the final draft — the pipeline never re-implements it.

The prompts are code-declared constants (fixed pipelines first, spec
§5.1); the caps below are ADR agentic-006 §6's per-step shares AS FRACTIONS
of the run's effective clock, and the fraction-sum assertion is a TEST,
not a runtime knob.
"""

import json

from .base import PipelineSpec, StepBudget, StepSpec

PLAN_MAX_QUERIES = 4
PLAN_QUERY_MAX_CHARS = 200
BRANCH_EVIDENCE_MAX_CHARS = 2000
SYNTH_EVIDENCE_MAX_CHARS = 12000
# The envelope's verification (the judge) needs its share of the segment:
# the per-step fractions sum to 0.75, leaving THIS reserve of the clock
# for the judge — the envelope's own verification leg, outside any step.
VERIFICATION_RESERVE_FRACTION = 0.25

PLAN_INSTRUCTION = (
    "You plan web-search queries for a research question. Reply with ONLY "
    "a JSON array of 1 to 4 short query strings, no prose, no code fence."
)

SEARCH_INSTRUCTION = (
    "You search the web for one query. Call the search tools you are given, "
    "then reply with a compact summary of what you found (facts + their "
    "sources). No preamble."
)

SYNTHESIZE_INSTRUCTION_PREFIX = (
    "You synthesize a research answer from collected evidence. Use ONLY the "
    "evidence below and the question. Cite the sources inline as [n].\n\n"
    "Collected evidence:\n"
)


def parse_plan_queries(raw: str) -> list[str]:
    """The plan step's output → bounded queries. Unparseable output is a
    step FAILURE (the runner's contract) — never a silent fallback to
    the raw question."""
    try:
        parsed = json.loads(raw.strip())
    except json.JSONDecodeError as failed:
        raise RuntimeError(f"the plan step's output is not JSON: {failed}") from failed
    if not isinstance(parsed, list) or not parsed:
        raise RuntimeError("the plan step's output is not a non-empty JSON array")
    # The bound lands AFTER the parse, per QUERY: a bound applied to the
    # raw reply would cut a well-formed array mid-string and manufacture
    # the very parse failure it was meant to cap (the turn-bounds rule:
    # a bound truncates, it never refuses).
    queries = [q.strip()[:PLAN_QUERY_MAX_CHARS] for q in parsed if isinstance(q, str) and q.strip()]
    if not queries:
        raise RuntimeError("the plan step's output carried no usable query")
    return queries[:PLAN_MAX_QUERIES]


def build_evidence_block(branch_outputs, *, question: str) -> str:
    """The synthesize prompt's evidence block, bounded: branches are
    trimmed to ``BRANCH_EVIDENCE_MAX_CHARS``; the TOTAL (block + question)
    fits ``SYNTH_EVIDENCE_MAX_CHARS`` — later branches are cut FIRST, the
    FIRST branch's evidence survives a drain (the floor rule: the earliest
    evidence is never the first cut)."""
    trimmed = [out[:BRANCH_EVIDENCE_MAX_CHARS] for out in branch_outputs]
    entries = [f"[{i + 1}] {text}" for i, text in enumerate(trimmed)]
    while entries and sum(len(e) for e in entries) + len(question) > SYNTH_EVIDENCE_MAX_CHARS:
        entries.pop()  # the LAST branch is cut first
    return "\n\n".join(entries)


EXTENDED_RESEARCH = PipelineSpec(
    name="extended_research",
    steps=(
        StepSpec(
            name="plan_queries",
            kind="agent",
            tools=(),
            required=False,
            budget=StepBudget(max_model_calls=1, wall_clock_share=0.15),
        ),
        StepSpec(
            name="search",
            kind="fanout",
            tools=("web_search", "search_knowledge"),
            required=True,
            # The fan-out cap covers the SUM of its branches (the runner
            # reads one monitor): PLAN_MAX_QUERIES branches x a branch's
            # measured 3-call shape on the venue (two tool-call turns +
            # the final text turn), +2 margin — the 4- and 10-caps both
            # stopped healthy branches mid-loop (12 spent on a question
            # that would have answered).
            budget=StepBudget(max_model_calls=PLAN_MAX_QUERIES * 3 + 2, wall_clock_share=0.35),
        ),
        StepSpec(
            name="synthesize",
            kind="agent",
            tools=(),
            required=True,
            budget=StepBudget(max_model_calls=1, wall_clock_share=0.25),
        ),
    ),
)
