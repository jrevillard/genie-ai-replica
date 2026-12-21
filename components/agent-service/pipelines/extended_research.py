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
of the run's effective clock — they sum to 0.75, leaving 0.25 of the
clock for the envelope's own verification leg (the judge), outside any
step. The fraction-sum assertion is a TEST, not a runtime knob.
"""

import json

from .base import PipelineSpec, PipelineStepError, StepBudget, StepSpec
from .parsing import parse_string_list_output
from .steps import run_agent_step, run_fanout_step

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
    "a JSON array of 1 to 4 short query strings, no prose, no code fence. "
    "Write the queries in the question's language."
)

# The plan step's request-level output constraint: guided JSON shaped to
# the array `parse_plan_queries` accepts — the 1-to-4 bound lives in the
# SCHEMA (the endpoint refuses a fifth query) as well as in the parser,
# and item-level minLength matches the parser's blank-item drop (a
# schema-valid all-blank array would otherwise be a step failure). The
# step is TOOLLESS (tools=(), one model call): plain guided JSON, the
# same shape the grounding judge rides — no tool-call interplay. A
# TOOL-CARRYING step must not take a response_format at all: the
# grammar would suppress the tool call (run_agent_step refuses it).
PLAN_RESPONSE_FORMAT = {
    "type": "json_schema",
    "json_schema": {
        "name": "search_plan",
        "schema": {
            "type": "array",
            "items": {"type": "string", "minLength": 1},
            "minItems": 1,
            "maxItems": PLAN_MAX_QUERIES,
        },
    },
}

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
    return parse_string_list_output(raw, step_label="plan", item_max=PLAN_QUERY_MAX_CHARS, max_items=PLAN_MAX_QUERIES)


def build_evidence_block(branch_outputs, *, question: str) -> str:
    """The synthesize prompt's evidence block, bounded: branches are
    trimmed to ``BRANCH_EVIDENCE_MAX_CHARS``; the TOTAL (block + question)
    fits ``SYNTH_EVIDENCE_MAX_CHARS`` — later branches are cut FIRST, the
    FIRST branch's evidence survives a drain (the floor rule: the earliest
    evidence is never the first cut). The question itself is bounded to
    its share (a third of the block budget) — an over-bound question
    would otherwise drain every entry and STILL violate the bound (the
    r2 review)."""
    question = question[: SYNTH_EVIDENCE_MAX_CHARS // 3]
    trimmed = [out[:BRANCH_EVIDENCE_MAX_CHARS] for out in branch_outputs]
    entries = [f"[{i + 1}] {text}" for i, text in enumerate(trimmed)]
    while entries and sum(len(e) for e in entries) + len(question) > SYNTH_EVIDENCE_MAX_CHARS:
        entries.pop()  # the LAST branch is cut first
    return "\n\n".join(entries)


def bind_executors(base_inputs, model_client, verifier, scoped) -> dict:
    """THIS pipeline's executor binding: the instructions and the parse/
    evidence hooks live HERE, beside the declaration — the driver stays
    kind-generic, and no other pipeline can collide with these step
    names. The scoped registries arrive from the wiring (the build-time
    refusal already happened); ``step_input`` carries ``question`` +
    ``prior_state``."""

    async def run_plan_queries(spec, step_input):
        raw = await run_agent_step(
            base_inputs,
            spec,
            scoped[spec.name],
            model_client,
            verifier,
            instruction=PLAN_INSTRUCTION,
            question=step_input["question"],
            response_format=PLAN_RESPONSE_FORMAT,
        )
        return json.dumps(parse_plan_queries(raw))

    async def run_synthesize(spec, step_input):
        branch_outputs = json.loads(step_input["prior_state"].get("search") or "[]")
        block = build_evidence_block(tuple(branch_outputs), question=step_input["question"])
        return await run_agent_step(
            base_inputs,
            spec,
            scoped[spec.name],
            model_client,
            verifier,
            instruction=SYNTHESIZE_INSTRUCTION_PREFIX + block,
            question=step_input["question"],
        )

    async def run_search(spec, step_input):
        # The plan step is OPTIONAL (§5.6): when it was skipped, prior_state
        # lacks plan_queries and this REQUIRED step refuses honestly — the
        # runner's contract ends the run naming the chain. Searching the raw
        # question instead would be the silent fallback the contract forbids.
        queries = json.loads(step_input["prior_state"].get("plan_queries") or "[]")
        if not queries:
            raise RuntimeError("the search fan-out has no queries (the plan step was skipped and produced none)")
        outputs = await run_fanout_step(
            base_inputs,
            spec,
            scoped[spec.name],
            model_client,
            verifier,
            branches=tuple(queries),
            branch_instruction=SEARCH_INSTRUCTION,
        )
        return json.dumps(outputs)

    async def run_agent(spec, step_input):
        if spec.name == "plan_queries":
            return await run_plan_queries(spec, step_input)
        if spec.name == "synthesize":
            return await run_synthesize(spec, step_input)
        raise PipelineStepError(f"pipeline step {spec.name!r} declares an agent step with no instruction wired")

    return {"agent": run_agent, "fanout": run_search}


EXTENDED_RESEARCH = PipelineSpec(
    name="extended_research",
    binder=bind_executors,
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
            # reads one monitor, and AUXILIARY claims — the per-branch
            # preparation translation — count through the same budget):
            # PLAN_MAX_QUERIES branches x a branch's measured shape (two
            # tool-call turns + the final text turn + one aux
            # translation on a non-English question), +2 margin — the
            # drafted 4- then 10- then 14-caps all stopped healthy
            # branches mid-loop (the venue runs are the evidence).
            budget=StepBudget(
                max_model_calls=PLAN_MAX_QUERIES * 5 + 2,
                wall_clock_share=0.35,
                # 4 branches x 2 tool-call turns x up to 2 registered tools
                max_tool_calls=PLAN_MAX_QUERIES * 4,
            ),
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
