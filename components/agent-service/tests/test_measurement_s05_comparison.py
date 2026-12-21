# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The comparison harness's pure helpers, pinned on fakes and the real set.

The selection rule (which assessment entries one pass runs), the arm
totals arithmetic, the runtime identity pin and the refusal executor are
judged here; the live pass itself runs against a real endpoint and is
the gate's evidence, not a CI test. Every pin names its production
change: a filter that widens, a sum that drops a field, an identity
that stops being checked — each flips exactly one test.
"""

import asyncio
import json

import pytest
from conftest import peer_missing

from capabilities.contract import OperationBudget, TransientError
from measurement.s05_pipeline_comparison import (
    ANSWERABLE_CASE_CLASSES,
    ASSESSMENT_SET_PATH,
    QUESTION_COUNT,
    RAG_BENCHMARKS_DIR,
    _assert_runtime_identities,
    _corpus_refusal_executor,
    answer_preview,
    arm_totals,
    build_comparison_registry,
    failure_record,
    load_assessment_questions,
)

EXPECTED_QUESTIONS = ("sample-ans-pub-1", "sample-cite-pub-1", "sample-mh-pub-1", "sample-mh-pub-2")
"""The assessment sample's four public, single-turn, answerable-surface
entries, in file order — the pass's question list."""

# The assessment subset lives in the rag-benchmarks tree (a repository
# peer): a component-only checkout has none, and these five pins skip
# (#2309). The file's other tests exercise the comparison's own arithmetic
# and need no peer.
_skips_without_benchmarks = pytest.mark.skipif(
    peer_missing(RAG_BENCHMARKS_DIR),
    reason="the rag-benchmarks tree is absent from this checkout (component-only layout)",
)


@_skips_without_benchmarks
def test_the_selection_takes_the_public_answerable_single_turn_entries():
    assert tuple(q["id"] for q in load_assessment_questions()) == EXPECTED_QUESTIONS
    assert len(load_assessment_questions()) == QUESTION_COUNT


@_skips_without_benchmarks
def test_the_selection_honours_the_count():
    first_two = load_assessment_questions(count=2)
    assert tuple(q["id"] for q in first_two) == EXPECTED_QUESTIONS[:2]


@_skips_without_benchmarks
def test_a_subset_too_small_for_the_count_is_an_error_not_a_short_list():
    with pytest.raises(ValueError, match="yields 4"):
        load_assessment_questions(count=99)


@_skips_without_benchmarks
def test_a_set_that_is_not_a_valid_assessment_set_refuses_at_load():
    with pytest.raises(ValueError, match="disagrees with the requested kind 'assessment'"):
        load_assessment_questions(path=ASSESSMENT_SET_PATH.parent / "tuning.sample.json")


def test_the_answerable_class_set_excludes_the_abstention_and_language_surfaces():
    assert "unanswerable" not in ANSWERABLE_CASE_CLASSES
    assert "representative_language" not in ANSWERABLE_CASE_CLASSES
    assert "ambiguous" not in ANSWERABLE_CASE_CLASSES


def test_arm_totals_count_outcomes_and_sum_spend():
    outcomes = [
        _outcome("answered", model_calls=1, tool_calls=2, wall=1.0),
        _outcome("answered", model_calls=3, tool_calls=0, wall=2.0),
        _outcome("error", model_calls=2, tool_calls=1, wall=0.5),
    ]
    totals = arm_totals(outcomes)
    assert totals["questions"] == 3
    assert totals["outcome_counts"] == {"answered": 2, "error": 1}
    assert totals["answered"] == 2
    assert totals["model_calls"] == 6
    assert totals["tool_calls"] == 3
    assert totals["wall_clock_seconds"] == 3.5


def test_arm_totals_over_no_questions_is_an_empty_arm_not_a_crash():
    totals = arm_totals([])
    assert totals == {
        "questions": 0,
        "outcome_counts": {},
        "answered": 0,
        "model_calls": 0,
        "tool_calls": 0,
        "wall_clock_seconds": 0,
    }


def test_the_answer_preview_is_bounded_and_refuses_blank():
    assert answer_preview("x" * 500) == "x" * 200
    assert answer_preview("  ") is None
    assert answer_preview(None) is None
    assert answer_preview("an answer") == "an answer"


def test_the_identity_pin_accepts_the_real_runtimes():
    from agent.loop import AgentLoop
    from agent.orchestrator import default_runtime_factory
    from measurement.probe import RUNTIME_ID
    from pipelines.driver import PipelineDriver
    from pipelines.extended_research import EXTENDED_RESEARCH

    _assert_runtime_identities(AgentLoop().runtime_id, PipelineDriver(EXTENDED_RESEARCH, {}).runtime_id)
    # The probe's recorded runtime and the orchestrator's shipped default
    # must AGREE — the simple arm cannot be the probe's path and not the
    # served path at once.
    assert default_runtime_factory().runtime_id == RUNTIME_ID


def test_the_identity_pin_refuses_a_foreign_runtime_id():
    with pytest.raises(ValueError, match="simple arm"):
        _assert_runtime_identities("some-other-loop", "pipeline:extended_research")
    with pytest.raises(ValueError, match="pipeline arm"):
        _assert_runtime_identities("custom-minimal-loop", "pipeline:some_other_plan")


def test_the_registry_carries_both_declared_tools():
    registry = build_comparison_registry(_NullWebPort(), _TINY_BUDGET)
    assert registry.names() == ("web_search", "search_knowledge")
    # The pipeline's fan-out scopes BOTH names — an unregistered one would
    # refuse at scoping time and end every pipeline run before it searched.
    scoped = registry.scoped(("web_search", "search_knowledge"))
    assert scoped.names() == ("web_search", "search_knowledge")


def test_the_corpus_refusal_raises_the_transient_error_the_dispatcher_maps():
    async def _scenario():
        with pytest.raises(TransientError, match="no retrieval stack is wired"):
            await _corpus_refusal_executor()({"query": "anything"})

    asyncio.run(_scenario())


def test_the_failure_record_names_the_producer_and_carries_the_error():
    record = failure_record("the endpoint answered 503")
    assert record["producer"] == "measurement.s05_pipeline_comparison"
    assert record["status"] == "failed"
    assert record["error"] == "the endpoint answered 503"
    assert record["captured_at_utc"]
    assert json.dumps(record)  # the record is JSON-serializable by contract


class _NullWebPort:
    """A port the registry builder never dials: registration only."""

    async def search(self, query, budget):  # pragma: no cover — registration never calls it
        raise AssertionError("the registry builder must not dial the web source")


_TINY_BUDGET = OperationBudget(timeout_ms=1000, max_results=1, max_result_bytes=1024)


def _outcome(outcome, *, model_calls, tool_calls, wall):
    from measurement.s05_pipeline_comparison import QuestionOutcome

    return QuestionOutcome(
        question_id="q",
        arm="simple",
        plan=None,
        outcome=outcome,
        steps=1,
        model_calls=model_calls,
        aux_model_calls=0,
        tool_calls=tool_calls,
        wall_clock_seconds=wall,
        prompt_tokens=10,
        completion_tokens=5,
        answer_preview=None,
        error=None,
    )
