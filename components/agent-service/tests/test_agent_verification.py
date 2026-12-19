# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The citation verification pipeline: the ledger, the mechanical
reference validity, the budgeted grounding judge, the tri-state verdict.

Mutation-sensitive pins: the ledger cites only successful tool results (an
error envelope or an insufficiency cites nothing, but marks the attempt),
dedup keeps the first served identity; the reference-validity check drops an
unauthorized repo and records it; the mechanical outcome decides BEFORE the
judge (no retrieval → unverified; nothing validly citable → ungrounded,
judge skipped); a settled tool fact (a non-retrieval success — the resumed
write) discharges the no-retrieval reason but never the degradation, and its
empty-ledger draft lands unverified, never ungrounded; every judge failure
mode (timeout, budget, malformed, exception) yields ``unverified`` — never
``grounded``; the payload is the projection contract verbatim
(``grounding_status``, derived ``is_grounded``, recorded ``translation_mode``,
the delivered set, the marking).
"""

import asyncio
import json
import time

import pytest
from conftest import FakeConceptSource, FakeMetadataSource, ScriptedLoopModel, run_budget

from agent.budget import RunBudgetMonitor
from agent.sources import (
    READ_SOURCE_DEFINITION,
    SEARCH_KNOWLEDGE_DEFINITION,
    WEB_SEARCH_DEFINITION,
)
from agent.verification import (
    JUDGE_OUTCOME_BUDGET_EXHAUSTED,
    JUDGE_OUTCOME_COMPLETED,
    JUDGE_OUTCOME_ERROR,
    JUDGE_OUTCOME_SKIPPED,
    JUDGE_OUTCOME_TIMEOUT,
    JUDGE_RESPONSE_FORMAT,
    POLICY_VERDICT_MARKED,
    TRANSLATION_MODE_NONE,
    VERDICT_GROUNDED,
    VERDICT_UNGROUNDED,
    VERDICT_UNVERIFIED,
    GroundingJudge,
    RetrievalLedger,
    VerificationPipeline,
    check_reference_validity,
    judge_messages,
    parse_judge_reply,
)
from capabilities.citations import provenance_identity
from capabilities.model import ModelTurn

# The deployment's DECLARATION of where each tool's scannable text lives
# (ADR agentic-018 step 1b): the ledger and the taint scan read the
# declaration, never the tool's name. The fixture is the registry's
# declaration, the same shape the run surface threads.
DECLARED_TEXT_FIELDS = {
    "search_knowledge": SEARCH_KNOWLEDGE_DEFINITION.text_fields,
    "read_source": READ_SOURCE_DEFINITION.text_fields,
    "web_search": WEB_SEARCH_DEFINITION.text_fields,
}


def _text_fields_of(name):
    return DECLARED_TEXT_FIELDS.get(name, ())


LEGACY_HIT = {
    "provenance": {"file_id": "f-1"},
    "text": "the grievance passage",
    "score": 0.9,
}
OKF_HIT = {
    "provenance": {"source": "okf-concept", "concept_id": "c-1", "repo_id": "r-1", "bundle_version": 3},
    "text": "the concept passage",
    "score": 0.8,
}
SEARCH_SUCCESS = {"result": {"outcome": "success", "hits": [LEGACY_HIT], "truncated": False}}
SEARCH_INSUFFICIENT = {"result": {"outcome": "insufficient_evidence", "hits": [], "truncated": False}}
READ_SUCCESS = {"result": {"outcome": "success", "provenance": {"file_id": "f-1"}, "content": "the full text"}}
SEARCH_ERROR = {"error": {"code": "authorization_refused", "operation": "search_knowledge", "message": "no"}}
WRITE_SUCCESS = {"result": {"outcome": "success", "appointment_id": "apt-1"}}


def _search_payload(hits):
    return {"result": {"outcome": "success", "hits": hits, "truncated": False}}


# ---------------------------------------------------------------------
# The evidence ledger: citations come only from successful results
# ---------------------------------------------------------------------


def test_the_ledger_cites_success_results_only():
    ledger = RetrievalLedger(text_fields_of=_text_fields_of)
    ledger.record("search_knowledge", _search_payload([LEGACY_HIT]))
    ledger.record("read_source", READ_SUCCESS)

    assert ledger.entries == [
        {"provenance": {"file_id": "f-1"}, "text": "the grievance passage", "score": 0.9}
    ]  # the read dedups to the same identity — first served wins


def test_the_ledger_records_an_error_envelope_as_citing_nothing():
    ledger = RetrievalLedger(text_fields_of=_text_fields_of)
    ledger.record("search_knowledge", SEARCH_ERROR)

    assert ledger.entries == []


def test_an_insufficiency_result_cites_nothing():
    ledger = RetrievalLedger(text_fields_of=_text_fields_of)
    ledger.record("search_knowledge", SEARCH_INSUFFICIENT)

    assert ledger.entries == []


def test_the_ledger_ignores_unregistered_tool_names_and_malformed_hits():
    ledger = RetrievalLedger(text_fields_of=_text_fields_of)
    ledger.record("registry_admin", {"result": {"anything": True}})
    ledger.record("search_knowledge", _search_payload([{"provenance": {"file_id": "f-1"}}]))  # no text
    ledger.record("search_knowledge", _search_payload([{"text": "no identity"}]))

    assert ledger.entries == []


def test_a_success_that_contributed_no_citable_entry_is_not_a_successful_retrieval():
    """The insufficiency decision reads what the ledger HOLDS, not what the
    outcome string claimed: a read whose content is empty/whitespace cites
    nothing, so counting it as served evidence would let the drafted text
    ship instead of the insufficiency response."""
    ledger = RetrievalLedger(text_fields_of=_text_fields_of)
    ledger.record("read_source", {"result": {"outcome": "success", "provenance": {"file_id": "f-1"}, "content": "   "}})
    ledger.record("read_source", {"result": {"outcome": "success", "provenance": {"file_id": "f-1"}, "content": None}})

    assert ledger.entries == []
    assert ledger.successful_retrievals == 0

    pipeline, _ = _pipeline(judge_turns=(ModelTurn(content="never asked"),))
    pipeline.record_tool_result(
        "read_source", {"result": {"outcome": "success", "provenance": {"file_id": "f-1"}, "content": "   "}}
    )
    verdict = asyncio.run(pipeline.finalize("a drafted confident answer"))

    assert verdict.insufficient_required is True
    assert verdict.insufficient_evidence["reasons"] == ["no_successful_retrieval"]


def test_an_executed_write_tool_is_a_settled_fact_that_discharges_no_retrieval():
    """The resumed simple segment's executed dispatch — the approved write
    the decision settled (book_slot) — is NOT a retrieval, but it IS a
    settled fact the run's answer states: the mechanical
    ``no_successful_retrieval`` reason must not fire on it, or the gate
    replaces the drafted answer about the booking with the standard message
    behind an honestly-empty RETRIEVAL ledger (the venue-class swallow on
    the simple-resume axis). The draft still verifies honestly: no citable
    entries were served, so the verdict stays ``unverified`` — the fact
    discharges the REPLACEMENT, never the grounding."""
    ledger = RetrievalLedger(text_fields_of=_text_fields_of, kind_of=_kind_authority(book_slot="fact"))
    ledger.record("book_slot", WRITE_SUCCESS)
    assert ledger.entries == []
    assert ledger.successful_retrievals == 0
    assert ledger.settled_facts == 1

    pipeline, _ = _pipeline(judge_turns=(ModelTurn(content="never asked"),), kind_of=_kind_authority(book_slot="fact"))
    pipeline.record_tool_result("book_slot", WRITE_SUCCESS)
    verdict = asyncio.run(pipeline.finalize("Your appointment is booked and confirmed."))

    assert verdict.insufficient_required is False
    assert verdict.insufficient_evidence["reasons"] == []
    assert verdict.status == VERDICT_UNVERIFIED


def test_a_degraded_retrieval_still_fires_beside_a_settled_fact():
    """A degraded run never delivers a confident answer — the settled tool
    fact discharges only the no-retrieval reason, never the degradation
    one (degraded beats grounded, and degraded beats settled)."""
    ledger = RetrievalLedger(text_fields_of=_text_fields_of, kind_of=_kind_authority(book_slot="fact"))
    ledger.record("book_slot", WRITE_SUCCESS)
    ledger.record("search_knowledge", {"result": {"outcome": "degraded_availability", "hits": [LEGACY_HIT]}})

    pipeline, _ = _pipeline(judge_turns=(ModelTurn(content="never asked"),), kind_of=_kind_authority(book_slot="fact"))
    pipeline.record_tool_result("book_slot", WRITE_SUCCESS)
    pipeline.record_tool_result(
        "search_knowledge", {"result": {"outcome": "degraded_availability", "hits": [LEGACY_HIT]}}
    )
    verdict = asyncio.run(pipeline.finalize("a drafted answer"))

    assert verdict.insufficient_required is True
    assert verdict.insufficient_evidence["reasons"] == ["degraded_availability"]


def test_a_refused_write_settles_nothing():
    """An error envelope is a refusal, not a fact: the dispatch executed
    nothing, the call's outcome is unsettled, and the gate keeps owning
    the drafted answer (the settled-fact discharge is for EXECUTED
    dispatches)."""
    ledger = RetrievalLedger(text_fields_of=_text_fields_of, kind_of=_kind_authority(book_slot="fact"))
    ledger.record("book_slot", SEARCH_ERROR)
    assert ledger.successful_retrievals == 0
    assert ledger.settled_facts == 0

    pipeline, _ = _pipeline(judge_turns=(ModelTurn(content="never asked"),), kind_of=_kind_authority(book_slot="fact"))
    pipeline.record_tool_result("book_slot", SEARCH_ERROR)
    verdict = asyncio.run(pipeline.finalize("a drafted confident answer"))

    assert verdict.insufficient_required is True
    assert verdict.insufficient_evidence["reasons"] == ["no_successful_retrieval"]


def test_a_turn_that_never_dispatched_a_tool_is_not_an_insufficiency():
    """The social carve-out's mechanical half: a turn the model answered
    WITHOUT dispatching any tool never claimed corpus evidence, so the
    ``no_successful_retrieval`` reason must not fire on it — otherwise the
    gate would replace a greeting answered socially with the standard
    message. The draft ships (the governed prompt owns when searching is
    due) and the verdict stays the honest ``unverified``: nothing citable
    was served, the judge is skipped, nothing is marked."""
    pipeline, _ = _pipeline(judge_turns=(ModelTurn(content="never asked"),))
    verdict = asyncio.run(pipeline.finalize("Hello! I am doing well, thank you."))

    assert verdict.insufficient_required is False
    assert verdict.insufficient_evidence["reasons"] == []
    assert verdict.status == VERDICT_UNVERIFIED


def test_the_ledger_counts_every_dispatch():
    """The dispatch counter the insufficiency decision keys on: every
    recorded result is a dispatch, whatever its outcome — the counter is
    the fact ``a turn that never dispatched a tool`` reads off the
    ledger."""
    ledger = RetrievalLedger(text_fields_of=_text_fields_of)
    assert ledger.dispatch_count == 0
    ledger.record("search_knowledge", SEARCH_INSUFFICIENT)
    ledger.record("search_knowledge", SEARCH_ERROR)
    assert ledger.dispatch_count == 2


def test_a_scratch_dispatch_never_counts_as_an_evidence_dispatch():
    """A scratch-kind tool settles nothing and cites nothing BY DECLARATION
    (``kernel_contracts.ToolKind``) — its dispatch claims no corpus
    evidence, so the insufficiency counter ignores it: a turn answered
    through a scratch tool (the pii pack's redact) is not the run that
    dispatched and got nothing citable back, and its draft ships instead
    of the insufficiency response."""

    def _kind_of(name):
        return "scratch" if name == "redact_text" else None

    ledger = RetrievalLedger(kind_of=_kind_of, text_fields_of=_text_fields_of)
    ledger.record("redact_text", {"result": {"outcome": "success", "text": "the redacted text"}})
    assert ledger.dispatch_count == 0
    # A non-scratch dispatch still counts beside it.
    ledger.record("search_knowledge", SEARCH_ERROR)
    assert ledger.dispatch_count == 1


def test_a_dispatch_that_found_nothing_is_still_an_insufficiency():
    """The carve-out covers the ZERO-dispatch turn only: a search that ran
    and found nothing citable is an evidence claim that came back empty —
    the insufficiency stands (the dispatch is what makes the replacement
    honest)."""
    pipeline, _ = _pipeline(judge_turns=(ModelTurn(content="never asked"),))
    pipeline.record_tool_result("search_knowledge", SEARCH_INSUFFICIENT)
    verdict = asyncio.run(pipeline.finalize("the corpus does not contain this"))

    assert verdict.insufficient_required is True
    assert verdict.insufficient_evidence["reasons"] == ["no_successful_retrieval"]


def test_all_duplicate_hits_do_not_count_as_a_successful_retrieval():
    ledger = RetrievalLedger(text_fields_of=_text_fields_of)
    ledger.record("search_knowledge", _search_payload([LEGACY_HIT]))
    ledger.record("search_knowledge", _search_payload([dict(LEGACY_HIT, text="duplicate of the first")]))

    assert ledger.successful_retrievals == 1  # only the dispatch that grew the ledger


def test_the_ledger_dedups_by_the_stable_identity():
    ledger = RetrievalLedger(text_fields_of=_text_fields_of)
    ledger.record("search_knowledge", _search_payload([OKF_HIT, dict(OKF_HIT, text="the same concept again")]))

    assert [provenance_identity(entry["provenance"]) for entry in ledger.entries] == [("r-1", "c-1")]


def test_a_read_without_resolved_provenance_cites_nothing():
    ledger = RetrievalLedger(text_fields_of=_text_fields_of)
    ledger.record("read_source", {"result": {"outcome": "success", "provenance": None, "content": None}})

    assert ledger.entries == []


# ---------------------------------------------------------------------
# Reference validity: mechanical, per citation, no LLM
# ---------------------------------------------------------------------


def test_a_legacy_citation_is_delivered_when_it_resolves():
    validity = check_reference_validity([LEGACY_HIT], frozenset())
    assert validity.invalid == () and len(validity.delivered) == 1


def test_an_okf_citation_outside_the_authorized_repos_is_dropped_and_recorded():
    validity = check_reference_validity([OKF_HIT], frozenset({"other-repo"}))

    assert validity.delivered == ()
    assert validity.invalid == ({"provenance": OKF_HIT["provenance"], "reason": "unauthorized_repo"},)


def test_an_okf_citation_inside_the_authorized_repos_is_delivered():
    validity = check_reference_validity([OKF_HIT], frozenset({"r-1"}))
    assert validity.invalid == () and len(validity.delivered) == 1


# ---------------------------------------------------------------------
# The judge: strict JSON, every failure mode degrades to unverified
# ---------------------------------------------------------------------


def test_the_judge_parses_only_the_strict_verdict_object():
    assert parse_judge_reply('{"verdict": "grounded"}') == (VERDICT_GROUNDED, [])
    assert parse_judge_reply('{"verdict": "ungrounded"}') == (VERDICT_UNGROUNDED, [])
    assert parse_judge_reply('{"verdict": "unverified"}') is None  # not a judge answer
    assert parse_judge_reply("grounded") is None
    assert parse_judge_reply('```json\n{"verdict": "grounded"}\n```') is None  # fenced: a judge error
    assert parse_judge_reply("") is None
    assert parse_judge_reply(None) is None


# ---------------------------------------------------------------------
# The judge's unsupported-assertion annotation (#2387): the verdict stays
# the ONLY load-bearing output and its error shapes stay exactly as
# strict as before; the annotation rides beside it, advisory, and an
# out-of-contract item is dropped item by item — never the verdict.
# ---------------------------------------------------------------------


def test_parse_judge_reply_returns_the_verdict_alone():
    assert parse_judge_reply('{"verdict": "grounded"}') == (VERDICT_GROUNDED, [])


def test_parse_judge_reply_carries_the_unsupported_quotes_when_ungrounded():
    assert parse_judge_reply(
        '{"verdict": "ungrounded", "unsupported": ["the optimal protection", "limits acute spikes"]}'
    ) == (VERDICT_UNGROUNDED, ["the optimal protection", "limits acute spikes"])


def test_parse_judge_reply_an_empty_annotation_list_parses():
    assert parse_judge_reply('{"verdict": "ungrounded", "unsupported": []}') == (VERDICT_UNGROUNDED, [])


def test_parse_judge_reply_drops_out_of_contract_items_not_the_verdict():
    assert parse_judge_reply('{"verdict": "ungrounded", "unsupported": ["ok", "", 7, "%s", "kept"]}' % ("x" * 201)) == (
        VERDICT_UNGROUNDED,
        ["ok", "kept"],
    )


def test_parse_judge_reply_caps_the_annotation_at_ten():
    items = [f"claim {i}" for i in range(12)]
    verdict, unsupported = parse_judge_reply(f'{{"verdict": "ungrounded", "unsupported": {json.dumps(items)}}}')
    assert verdict == VERDICT_UNGROUNDED
    assert len(unsupported) == 10


def test_parse_judge_reply_a_non_list_annotation_is_a_judge_error():
    """The annotation's STRUCTURE is contract: prose (or any non-list)
    dumped under the annotation key means the model ignored the schema —
    the old safety net stays armed, the run degrades to unverified."""
    assert parse_judge_reply('{"verdict": "ungrounded", "unsupported": "the optimal protection"}') is None


def test_parse_judge_reply_still_refuses_the_old_error_shapes():
    assert parse_judge_reply('{"verdict": "grounded", "extra": 1}') is None  # a third key: still a judge error


def test_the_judge_schema_names_the_unsupported_annotation():
    props = JUDGE_RESPONSE_FORMAT["json_schema"]["schema"]["properties"]
    assert props["unsupported"]["type"] == "array"
    assert props["unsupported"]["maxItems"] == 10


def test_the_judge_prompt_requests_the_quotes_when_ungrounded():
    system = judge_messages("the answer", [{"text": "the passage"}])[0]["content"]
    assert "unsupported" in system


def test_the_judge_result_carries_the_annotation_to_the_pipeline():
    monitor = RunBudgetMonitor(run_budget(max_total_tokens=5000))
    judge = GroundingJudge(
        model_client=ScriptedLoopModel(
            (
                ModelTurn(
                    content='{"verdict": "ungrounded", "unsupported": ["claim a"]}',
                    prompt_tokens=7,
                    completion_tokens=3,
                ),
            )
        ),
        monitor=monitor,
        timeout_seconds=5.0,
    )
    result = asyncio.run(judge.judge("the answer", [LEGACY_HIT]))
    assert result["verdict"] == VERDICT_UNGROUNDED
    assert result["unsupported"] == ["claim a"]


def test_a_grounded_verdict_annotated_with_noise_drops_the_annotation():
    """The verdict is authoritative: a model that marks grounded AND quotes
    'unsupported' assertions contradicts itself — the annotation is noise,
    dropped (logged), never projected."""
    monitor = RunBudgetMonitor(run_budget(max_total_tokens=5000))
    judge = GroundingJudge(
        model_client=ScriptedLoopModel(
            (
                ModelTurn(
                    content='{"verdict": "grounded", "unsupported": ["claim a"]}',
                    prompt_tokens=7,
                    completion_tokens=3,
                ),
            )
        ),
        monitor=monitor,
        timeout_seconds=5.0,
    )
    result = asyncio.run(judge.judge("the answer", [LEGACY_HIT]))
    assert result["verdict"] == VERDICT_GROUNDED
    assert result["unsupported"] == []


def test_an_annotated_ungrounded_verdict_projects_grounding_unsupported():
    pipeline, _ = _pipeline(
        judge_turns=(
            ModelTurn(
                content='{"verdict": "ungrounded", "unsupported": ["claim a", "claim b"]}',
            ),
        )
    )
    pipeline.record_tool_result("search_knowledge", SEARCH_SUCCESS)
    verdict = asyncio.run(pipeline.finalize("an answer"))
    assert verdict.status == VERDICT_UNGROUNDED
    assert verdict.payload()["grounding_unsupported"] == ["claim a", "claim b"]


def test_a_bare_ungrounded_verdict_projects_an_empty_annotation():
    pipeline, _ = _pipeline(
        judge_turns=(
            ModelTurn(
                content='{"verdict": "ungrounded"}',
            ),
        )
    )
    pipeline.record_tool_result("search_knowledge", SEARCH_SUCCESS)
    verdict = asyncio.run(pipeline.finalize("an answer"))
    assert verdict.status == VERDICT_UNGROUNDED
    assert verdict.payload()["grounding_unsupported"] == []


def test_the_judge_call_rides_the_aux_budget_and_the_remaining_bound():
    monitor = RunBudgetMonitor(run_budget(max_total_tokens=5000))
    judge_model = ScriptedLoopModel(
        (ModelTurn(content='{"verdict": "grounded"}', prompt_tokens=7, completion_tokens=3),)
    )
    judge = GroundingJudge(model_client=judge_model, monitor=monitor, timeout_seconds=5.0)
    result = asyncio.run(judge.judge("the answer", [LEGACY_HIT]))

    assert result == {
        "ran": True,
        "outcome": JUDGE_OUTCOME_COMPLETED,
        "verdict": VERDICT_GROUNDED,
        "unsupported": [],
    }
    assert (monitor.model_calls, monitor.aux_model_calls) == (1, 1)  # the fleet budget, aux-tallied
    assert (monitor.prompt_tokens, monitor.completion_tokens) == (7, 3)  # served usage recorded
    request = judge_model.requests[0]
    assert request["max_output_tokens"] == 5000  # the remaining allowance rides the call
    assert request["tool_definitions"] == ()  # the judge calls no tools
    assert request["messages"][1]["content"].startswith("ANSWER:")  # the answer rides the user message
    # The strict parse contract is enforced at the REQUEST, and the LITERAL
    # schema is pinned (not the constant): a test that compares the request
    # to the same constant the judge sends cannot distinguish "the judge
    # sends the exact contract" from "the judge sends whatever it sends".
    # The schema admits the verdict plus AT MOST the advisory `unsupported`
    # annotation — never a free-form reasoning field beside the verdict,
    # which is how a prose-first model fails.
    assert request["response_format"] == {
        "type": "json_schema",
        "json_schema": {
            "name": "grounding_verdict",
            "schema": {
                "type": "object",
                "properties": {
                    "verdict": {"enum": ["grounded", "ungrounded"]},
                    "unsupported": {
                        "type": "array",
                        "items": {"type": "string", "maxLength": 200},
                        "maxItems": 10,
                        "description": (
                            "Verbatim short quotes of the answer's factual assertions the cited "
                            "passages do not support. Present only when the verdict is ungrounded."
                        ),
                    },
                },
                "required": ["verdict"],
                "additionalProperties": False,
            },
        },
    }


def test_a_spent_model_call_budget_skips_the_judge_as_budget_exhausted():
    monitor = RunBudgetMonitor(run_budget(max_model_calls=1))
    monitor.take_model_call()  # the loop spent the fleet budget
    judge_model = ScriptedLoopModel(())
    judge = GroundingJudge(model_client=judge_model, monitor=monitor, timeout_seconds=5.0)
    result = asyncio.run(judge.judge("the answer", [LEGACY_HIT]))

    assert result == {"ran": False, "outcome": JUDGE_OUTCOME_BUDGET_EXHAUSTED, "verdict": None}
    assert judge_model.requests == []  # no call left the budget


def test_a_spent_token_budget_refuses_the_judge_before_it_claims_a_model_call():
    """No room for one more call: the judge is refused BEFORE the aux slot
    is consumed — the usage record never counts a call that never happened."""
    monitor = RunBudgetMonitor(run_budget(max_total_tokens=100))
    monitor.record_usage(60, 40)  # the token budget is spent exactly
    judge_model = ScriptedLoopModel(())
    judge = GroundingJudge(model_client=judge_model, monitor=monitor, timeout_seconds=5.0)
    result = asyncio.run(judge.judge("the answer", [LEGACY_HIT]))

    assert result == {"ran": False, "outcome": JUDGE_OUTCOME_BUDGET_EXHAUSTED, "verdict": None}
    assert (monitor.model_calls, monitor.aux_model_calls) == (0, 0)  # nothing was claimed
    assert judge_model.requests == []


def test_a_judge_timeout_yields_timeout_never_a_verdict():
    class HangingJudgeModel:
        async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None):
            await asyncio.Event().wait()  # forever

    judge = GroundingJudge(
        model_client=HangingJudgeModel(), monitor=RunBudgetMonitor(run_budget()), timeout_seconds=0.01
    )
    result = asyncio.run(judge.judge("the answer", [LEGACY_HIT]))

    assert result == {"ran": True, "outcome": JUDGE_OUTCOME_TIMEOUT, "verdict": None}


def test_a_judge_timeout_marks_the_run_usage_gap():
    """The response that carries the judge's served usage never arrived:
    the run's served totals must be reported as a lower bound, or the
    residual budget downstream would compute a remaining allowance that
    includes the tokens the timed-out call spent."""

    class HangingJudgeModel:
        async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None):
            await asyncio.Event().wait()  # forever

    monitor = RunBudgetMonitor(run_budget(max_total_tokens=5000))
    monitor.record_usage(100, 50)
    assert monitor.remaining_output_tokens() == 4850  # exact before the timeout
    judge = GroundingJudge(model_client=HangingJudgeModel(), monitor=monitor, timeout_seconds=0.01)
    asyncio.run(judge.judge("the answer", [LEGACY_HIT]))
    assert monitor.remaining_output_tokens() is None  # a bound cannot say what remains


def test_a_judge_error_still_records_the_served_usage():
    """An unparseable verdict is a judge failure, not unreportable usage:
    the call was served, so its tokens are accounted for."""
    judge_model = ScriptedLoopModel((ModelTurn(content="not a verdict", prompt_tokens=5, completion_tokens=2),))
    monitor = RunBudgetMonitor(run_budget())
    judge = GroundingJudge(model_client=judge_model, monitor=monitor, timeout_seconds=5.0)
    result = asyncio.run(judge.judge("the answer", [LEGACY_HIT]))
    assert result == {"ran": True, "outcome": JUDGE_OUTCOME_ERROR, "verdict": None}
    assert (monitor.prompt_tokens, monitor.completion_tokens) == (5, 2)


# ---------------------------------------------------------------------
# The pipeline: the mechanical outcome decides before the judge
# ---------------------------------------------------------------------


def _pipeline(
    monitor=None,
    judge_turns=(),
    authorized_repos=(),
    metadata_source=None,
    concept_source=None,
    kind_of=None,
):
    monitor = monitor if monitor is not None else RunBudgetMonitor(run_budget())
    pipeline = VerificationPipeline(
        policy=POLICY_VERDICT_MARKED,
        judge_timeout_ms=5000,
        judge_model_client=ScriptedLoopModel(judge_turns),
        monitor=monitor,
        authorized_repos=authorized_repos,
        metadata_source=metadata_source if metadata_source is not None else FakeMetadataSource(),
        concept_source=concept_source if concept_source is not None else FakeConceptSource(),
        kind_of=kind_of,
        text_fields_of=_text_fields_of,
    )
    return pipeline, monitor


def _kind_authority(**kinds):
    """The deployment's declaration: the named tools declare the given
    kind, every other name declares none (the classifier fails closed)."""
    return lambda name: kinds.get(name)


def test_a_source_whose_metadata_did_not_resolve_is_not_surfaced():
    """The D1 rule, in the governed path: no source surfaced, no confidence
    poison.

    The delivered citations still ride the payload (the evidence is a fact),
    but the CITATION CARD of a document that did not resolve does not: a
    deleted document (or a document repository that is down) must not become
    a source the reader sees.
    """
    pipeline, _monitor = _pipeline(
        judge_turns=(ModelTurn(content='{"verdict": "grounded"}'),),
        metadata_source=FakeMetadataSource(unresolved=("f-1",)),
        concept_source=FakeConceptSource(),
    )
    pipeline.record_tool_result(
        "search_knowledge",
        {
            "result": {
                "outcome": "success",
                "hits": [{"provenance": {"file_id": "f-1"}, "text": "the passage", "score": 0.9}],
                "truncated": False,
            }
        },
    )

    verdict = asyncio.run(pipeline.finalize("an answer"))

    assert verdict.payload()["source_documents"] == []
    # The evidence itself is untouched: the ledger still holds the entry.
    assert verdict.payload()["citations"][0]["provenance"] == {"file_id": "f-1"}


def test_no_retrieval_at_all_verifies_unverified_with_the_judge_skipped():
    pipeline, monitor = _pipeline(judge_turns=(ModelTurn(content="never asked"),))
    verdict = asyncio.run(pipeline.finalize("an answer with nothing behind it"))

    assert verdict.status == VERDICT_UNVERIFIED
    assert verdict.payload()["judge"] == {"ran": False, "outcome": JUDGE_OUTCOME_SKIPPED, "verdict": None}
    assert monitor.aux_model_calls == 0  # the judge never consumed the fleet budget
    assert verdict.payload()["marking"] == {"required": False, "reason": None}


def test_an_insufficiency_outcome_verifies_unverified_never_marked_ungrounded():
    """The recorded distinct abstention (every search returned
    insufficiency): the answer claims nothing, so it is ``unverified`` with
    no marking — never the ungrounded correction."""
    pipeline, monitor = _pipeline(judge_turns=(ModelTurn(content="never asked"),))
    pipeline.record_tool_result("search_knowledge", SEARCH_INSUFFICIENT)
    verdict = asyncio.run(pipeline.finalize("the corpus does not contain this"))

    assert verdict.status == VERDICT_UNVERIFIED
    payload = verdict.payload()
    assert payload["judge"]["outcome"] == JUDGE_OUTCOME_SKIPPED
    assert payload["marking"] == {"required": False, "reason": None}
    assert monitor.aux_model_calls == 0


def test_the_insufficiency_verdict_surfaces_no_source_documents():
    """The answer's basis (#2366): the panel reads as "what this answer
    rests on", and the insufficiency's delivered text is the standard
    message — it cites nothing — so the client-facing projection of the
    served pool must be EMPTY behind it. The diagnostics stay in
    ``citations`` (the evidence is a fact, recorded verbatim); only the
    ``source_documents`` projection empties — a degraded run with a served
    passage keeps its evidence on the diagnostic field and shows no panel
    row."""
    pipeline, _ = _pipeline(judge_turns=(ModelTurn(content="never asked"),))
    pipeline.record_tool_result(
        "search_knowledge",
        {"result": {"outcome": "degraded_availability", "hits": [LEGACY_HIT], "truncated": False}},
    )
    verdict = asyncio.run(pipeline.finalize("a drafted answer"))

    assert verdict.insufficient_required is True
    assert len(verdict.payload()["citations"]) == 1
    assert verdict.payload()["source_documents"] == []


def test_an_error_envelope_verifies_unverified_never_marked_ungrounded():
    """A retrieval attempt that failed (here: authorization refused) surfaced
    nothing citable — the honest answer over it is ``unverified``, not an
    ungrounded marking on a claim that was never made."""
    pipeline, _ = _pipeline(judge_turns=(ModelTurn(content="never asked"),))
    pipeline.record_tool_result("search_knowledge", SEARCH_ERROR)
    verdict = asyncio.run(pipeline.finalize("I could not retrieve the documents"))

    assert verdict.status == VERDICT_UNVERIFIED
    assert verdict.payload()["marking"] == {"required": False, "reason": None}


def test_retrieval_with_nothing_validly_citable_is_ungrounded_before_the_judge():
    pipeline, monitor = _pipeline(
        judge_turns=(ModelTurn(content="never asked"),),
        authorized_repos=(),  # r-1 not authorized
    )
    pipeline.record_tool_result("search_knowledge", _search_payload([OKF_HIT]))
    verdict = asyncio.run(pipeline.finalize("the answer"))

    assert verdict.status == VERDICT_UNGROUNDED
    assert verdict.payload()["judge"]["outcome"] == JUDGE_OUTCOME_SKIPPED
    assert verdict.payload()["invalid_citations"] == [
        {"provenance": OKF_HIT["provenance"], "reason": "unauthorized_repo"}
    ]
    assert verdict.payload()["marking"] == {"required": True, "reason": VERDICT_UNGROUNDED}
    assert monitor.aux_model_calls == 0


def test_a_grounded_judge_verdict_grounds_the_answer():
    pipeline, monitor = _pipeline(judge_turns=(ModelTurn(content='{"verdict": "grounded"}'),))
    pipeline.record_tool_result("search_knowledge", SEARCH_SUCCESS)
    verdict = asyncio.run(pipeline.finalize("the answer"))

    assert verdict.status == VERDICT_GROUNDED
    payload = verdict.payload()
    assert payload["grounding_status"] == VERDICT_GROUNDED
    assert payload["is_grounded"] is True
    assert payload["translation_mode"] == TRANSLATION_MODE_NONE
    assert payload["policy"] == POLICY_VERDICT_MARKED
    assert payload["judge"] == {
        "ran": True,
        "outcome": JUDGE_OUTCOME_COMPLETED,
        "verdict": VERDICT_GROUNDED,
        "unsupported": [],
    }
    assert payload["citations"] == [{"provenance": {"file_id": "f-1"}, "text": "the grievance passage", "score": 0.9}]
    assert payload["invalid_citations"] == []
    assert payload["marking"] == {"required": False, "reason": None}
    assert monitor.aux_model_calls == 1


def test_an_unsupported_judge_verdict_ungrounds_and_marks():
    pipeline, _ = _pipeline(judge_turns=(ModelTurn(content='{"verdict": "ungrounded"}'),))
    pipeline.record_tool_result("search_knowledge", SEARCH_SUCCESS)
    verdict = asyncio.run(pipeline.finalize("the answer"))

    assert verdict.status == VERDICT_UNGROUNDED
    payload = verdict.payload()
    assert payload["is_grounded"] is False
    assert payload["marking"] == {"required": True, "reason": VERDICT_UNGROUNDED}


def test_a_malformed_judge_reply_verifies_unverified():
    pipeline, _ = _pipeline(judge_turns=(ModelTurn(content="I am sure it is grounded."),))
    pipeline.record_tool_result("search_knowledge", SEARCH_SUCCESS)
    verdict = asyncio.run(pipeline.finalize("the answer"))

    assert verdict.status == VERDICT_UNVERIFIED
    payload = verdict.payload()
    assert payload["judge"]["outcome"] == JUDGE_OUTCOME_ERROR
    assert payload["is_grounded"] is False  # derived from the tri-state, not the judge's prose
    assert payload["marking"] == {"required": False, "reason": None}


def test_a_judge_exception_verifies_unverified_never_raises():
    class ExplodingJudgeModel:
        async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None):
            raise RuntimeError("the endpoint is gone")

    monitor = RunBudgetMonitor(run_budget())
    pipeline = VerificationPipeline(
        policy=POLICY_VERDICT_MARKED,
        judge_timeout_ms=5000,
        judge_model_client=ExplodingJudgeModel(),
        monitor=monitor,
        authorized_repos=(),
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
        text_fields_of=_text_fields_of,
    )
    pipeline.record_tool_result("search_knowledge", SEARCH_SUCCESS)
    verdict = asyncio.run(pipeline.finalize("the answer"))

    assert verdict.status == VERDICT_UNVERIFIED
    assert verdict.payload()["judge"]["outcome"] == JUDGE_OUTCOME_ERROR


def test_the_delivered_set_dedups_search_and_read_to_one_citation():
    pipeline, _ = _pipeline(judge_turns=(ModelTurn(content='{"verdict": "grounded"}'),))
    pipeline.record_tool_result("search_knowledge", SEARCH_SUCCESS)
    pipeline.record_tool_result("read_source", READ_SUCCESS)
    verdict = asyncio.run(pipeline.finalize("the answer"))

    assert len(verdict.payload()["citations"]) == 1


# ---------------------------------------------------------------------
# The projection contract: one dict, read verbatim
# ---------------------------------------------------------------------


def test_the_payload_is_the_projection_contract_verbatim():
    pipeline, _ = _pipeline(judge_turns=(ModelTurn(content='{"verdict": "grounded"}'),))
    pipeline.record_tool_result("search_knowledge", SEARCH_SUCCESS)
    payload = asyncio.run(pipeline.finalize("the answer")).payload()

    assert set(payload) == {
        "grounding_status",
        "is_grounded",
        "translation_mode",
        "policy",
        "judge",
        "citations",
        "invalid_citations",
        "insufficient_evidence",
        "grounding_unsupported",
        "findings",
        "source_documents",
        "marking",
    }
    # The additive fields: the insufficiency decision is explicit
    # (required false on a normal run, empty findings, and the delivered
    # citations projected onto the frontend envelope).
    assert payload["insufficient_evidence"] == {"required": False, "reasons": []}
    assert payload["findings"] == []
    assert payload["source_documents"] == [
        {
            "document_id": "f-1",
            # The DOCUMENT's name, as the document repository resolved it —
            # never the id (ADR agentic-009, F5).
            "document_name": "f-1 resolved.md",
            "url": "",
            "categoryLabels": [],
            "serviceLabels": [],
            "score": 0.9,
        }
    ]
    # The tri-state vocabulary is CLOSED — exactly these three values, the
    # only statuses the payload's grounding_status can ever carry.
    from agent import verification

    assert {verification.VERDICT_GROUNDED, verification.VERDICT_UNGROUNDED, verification.VERDICT_UNVERIFIED} == {
        "grounded",
        "ungrounded",
        "unverified",
    }


def test_the_marking_follows_the_policy_and_the_status():
    pipeline, _ = _pipeline(judge_turns=(ModelTurn(content='{"verdict": "ungrounded"}'),))
    pipeline.record_tool_result("search_knowledge", SEARCH_SUCCESS)
    verdict = asyncio.run(pipeline.finalize("the answer"))

    assert verdict.marking_required is True  # verdict-marked AND ungrounded
    assert verdict.payload()["marking"] == {"required": True, "reason": VERDICT_UNGROUNDED}


# ---------------------------------------------------------------------
# Coverage pins: the wiring the G1/FIX reviews' mutations could hide
# ---------------------------------------------------------------------


def test_the_authorized_repos_normalization_binds_the_caller_context_shape():
    """The governed wiring hands the pipeline the CallerContext's
    ``authorized_repos: tuple[AuthorizedRepo, ...]`` — the normalization to
    repo-id strings is the only line connecting that shape to the mechanical
    check (an AuthorizedRepo is unhashable, so a frozenset over the raw
    tuples would crash the check per request)."""
    from capabilities.contract import AuthorizedRepo

    pipeline, _ = _pipeline(
        judge_turns=(ModelTurn(content='{"verdict": "grounded"}'),),
        authorized_repos=(AuthorizedRepo(repo_id="r-1", graph_name="G"),),
        concept_source=FakeConceptSource({("r-1", "c-1"): {"title": "Hangar Access Notes", "labels": []}}),
    )
    pipeline.record_tool_result("search_knowledge", _search_payload([OKF_HIT]))
    verdict = asyncio.run(pipeline.finalize("the answer"))

    assert verdict.status == VERDICT_GROUNDED
    assert verdict.payload()["invalid_citations"] == []
    assert verdict.payload()["citations"][0]["provenance"]["concept_id"] == "c-1"
    # The CITATION CARD carries the concept's own name, read from the card
    # the OKF server served — the governed path asks its own platform, like
    # the no-agent lane does (ADR agentic-009, F5).
    assert verdict.payload()["source_documents"][0]["document_name"] == "Hangar Access Notes"


def test_a_mixed_ledger_ungrounds_mechanically_and_keeps_the_valid_entry():
    """A valid reference alongside one that fails the mechanical check: the
    answer is ``ungrounded`` BEFORE any judge runs (the invalid half of the
    decision), the valid entry still rides the delivered set, and the
    dropped one is recorded."""
    pipeline, monitor = _pipeline(judge_turns=(ModelTurn(content="never asked"),), authorized_repos=frozenset())
    pipeline.record_tool_result("search_knowledge", _search_payload([LEGACY_HIT, OKF_HIT]))
    verdict = asyncio.run(pipeline.finalize("the answer"))

    assert verdict.status == VERDICT_UNGROUNDED
    payload = verdict.payload()
    assert payload["judge"]["outcome"] == JUDGE_OUTCOME_SKIPPED
    assert monitor.aux_model_calls == 0
    assert payload["citations"] == [{"provenance": {"file_id": "f-1"}, "text": "the grievance passage", "score": 0.9}]
    assert payload["invalid_citations"] == [{"provenance": OKF_HIT["provenance"], "reason": "unauthorized_repo"}]


def test_a_wall_clock_spent_run_refuses_the_judge_before_it_claims_a_slot():
    """The wall-clock guard runs before the budget claim: a run whose clock
    is spent refuses the judge with nothing counted — removing the guard
    would let a judged call run past the deadline within its own timeout
    and still report a verdict."""
    monitor = RunBudgetMonitor(run_budget(wall_clock_seconds=0.001))
    time.sleep(0.01)  # the run's clock is spent before finalize
    judge_model = ScriptedLoopModel(())
    judge = GroundingJudge(model_client=judge_model, monitor=monitor, timeout_seconds=5.0)
    result = asyncio.run(judge.judge("the answer", [LEGACY_HIT]))

    assert result == {"ran": False, "outcome": JUDGE_OUTCOME_BUDGET_EXHAUSTED, "verdict": None}
    assert (monitor.model_calls, monitor.aux_model_calls) == (0, 0)
    assert judge_model.requests == []


def test_the_pipeline_converts_the_judge_timeout_knob_to_seconds():
    """``AGENT_VERDICT_JUDGE_TIMEOUT_MS`` is milliseconds: a 1 ms bound
    returns the timeout outcome near-instantly against a judge that would
    hang forever. A ms/s unit confusion (the bound read as seconds — an
    effectively unbounded judge) never answers inside the test's own
    0.5 s wait_for and reddens the suite."""

    class _HangingJudgeModel:
        async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None):
            await asyncio.Event().wait()  # forever

    pipeline = VerificationPipeline(
        policy=POLICY_VERDICT_MARKED,
        judge_timeout_ms=1,
        judge_model_client=_HangingJudgeModel(),
        monitor=RunBudgetMonitor(run_budget()),
        authorized_repos=(),
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
        text_fields_of=_text_fields_of,
    )
    pipeline.record_tool_result("search_knowledge", SEARCH_SUCCESS)

    async def scenario():
        return await asyncio.wait_for(pipeline.finalize("the answer"), timeout=0.5)

    verdict = asyncio.run(scenario())

    assert verdict.status == VERDICT_UNVERIFIED
    assert verdict.payload()["judge"]["outcome"] == JUDGE_OUTCOME_TIMEOUT


def test_a_cancelled_judge_propagates_the_cancellation_never_a_verdict():
    """The documented contract: a cancelled run has no verdict — the
    CancelledError out of the judged call propagates untouched through
    finalize (a defensive catch that swallowed it would emit an unverified
    verdict AFTER the cancellation, and reddens here)."""

    class _CancellingJudgeModel:
        async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None):
            raise asyncio.CancelledError

    pipeline = VerificationPipeline(
        policy=POLICY_VERDICT_MARKED,
        judge_timeout_ms=5000,
        judge_model_client=_CancellingJudgeModel(),
        monitor=RunBudgetMonitor(run_budget()),
        authorized_repos=(),
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
        text_fields_of=_text_fields_of,
    )
    pipeline.record_tool_result("search_knowledge", SEARCH_SUCCESS)

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(pipeline.finalize("the answer"))


def test_a_pipeline_defect_keeps_the_mechanical_decision_and_the_findings(monkeypatch):
    """The defensive catch must not bury the ledger's mechanical facts: over
    a degraded ledger with a recorded finding, an internal defect still
    yields the insufficiency decision and the finding — never a bare
    unverified verdict that would let a drafted answer ship unaudited."""
    from agent import verification as verification_module

    pipeline, _ = _pipeline(judge_turns=(ModelTurn(content="never asked"),))
    pipeline.record_tool_result(
        "search_knowledge",
        {"result": {"outcome": "degraded_availability", "hits": [dict(LEGACY_HIT, text="t")], "truncated": False}},
    )
    pipeline.record_finding(
        {
            "tool": "search_knowledge",
            "markers": ["role_reassignment"],
            "source": "search_hit",
            "identity": [None, "f-1"],
        }
    )

    def _defect(entries, authorized_repos):
        raise RuntimeError("the validity check exploded")

    monkeypatch.setattr(verification_module, "check_reference_validity", _defect)
    verdict = asyncio.run(pipeline.finalize("the answer"))

    assert verdict.status == VERDICT_UNVERIFIED  # degrades, never fabricates grounded
    assert verdict.insufficient_required is True
    assert verdict.insufficient_evidence["reasons"] == ["degraded_availability"]
    assert verdict.payload()["findings"] == [
        {
            "tool": "search_knowledge",
            "markers": ["role_reassignment"],
            "source": "search_hit",
            "identity": [None, "f-1"],
        }
    ]


def test_a_web_only_run_verifies_through_the_judge_and_projects_the_web_variant():
    """The D5 boundary at the pipeline level: web results enter the ledger
    (a web dispatch counts as a successful retrieval, so no insufficiency
    fires), survive the mechanical validity check (no ``repo_id``), and the
    judge reads their text as evidence. The projection carries the web
    variant — the boundary landed in S3-plan-3: the ``source_documents`` row
    projects with the url as its identity — while the delivered
    ``citations`` still carry the entry."""
    web_payload = {
        "result": {
            "outcome": "success",
            "hits": (
                {
                    "text": "the web snippet with the answer",
                    "provenance": {"source": "web", "url": "https://example.invalid/a", "title": "Page A"},
                    "score": 2.5,
                },
            ),
            "truncated": False,
        }
    }
    pipeline, _monitor = _pipeline(judge_turns=(ModelTurn(content='{"verdict": "grounded"}'),))
    pipeline.record_tool_result("web_search", web_payload)

    verdict = asyncio.run(pipeline.finalize("the drafted answer"))

    assert verdict.status == VERDICT_GROUNDED  # the judge ran, over the web text
    assert verdict.insufficient_required is False
    assert [entry["provenance"]["url"] for entry in verdict.delivered_citations] == ["https://example.invalid/a"]
    source_documents = verdict.payload()["source_documents"]
    assert len(source_documents) == 1
    assert source_documents[0]["url"] == "https://example.invalid/a"
    assert source_documents[0]["document_id"] == "https://example.invalid/a"


# ---------------------------------------------------------------------
# The DECLARED kind: the classifier reads the declaration, not a name
# ---------------------------------------------------------------------


def test_a_declared_retrieval_tool_settles_nothing():
    """A tool declared a RETRIEVAL settles nothing: it is the ledger's own
    currency, and its emptiness is exactly what the no_successful_retrieval
    reason reads. This is the case the name list could not express: a
    DISCOVERED tool whose name nobody knows."""
    ledger = RetrievalLedger(text_fields_of=_text_fields_of, kind_of=lambda _name: "retrieval")
    ledger.record("mcp_search_documents", {"result": {"outcome": "success", "hits": []}})
    assert ledger.settled_facts == 0


def test_a_ledger_without_a_kind_authority_settles_nothing():
    """The classifier FAILS CLOSED: the default authority declares no kind
    (and an explicit authority may declare none too), so an unclassified
    tool — a discovered tool above all — can never discharge the
    insufficiency reason by accident. There is no default that presumes a
    fact."""
    ledger = RetrievalLedger(text_fields_of=_text_fields_of)
    ledger.record("book_slot", WRITE_SUCCESS)
    assert ledger.settled_facts == 0
    # An explicit authority that declares none behaves the same way: the
    # contract is the DECLARATION, not the construction form.
    explicit = RetrievalLedger(text_fields_of=_text_fields_of, kind_of=lambda _name: None)
    explicit.record("mcp_anything", WRITE_SUCCESS)
    assert explicit.settled_facts == 0


# ---------------------------------------------------------------------
# The declared text: a tool that declared where its scannable text
# lives and served none is a RECORDED finding, never a silent pass
# ---------------------------------------------------------------------


def test_a_tool_that_declared_scannable_text_and_did_not_carry_it_is_recorded():
    """The contract finding: the declaration says where the text was to
    be, and a result that does not carry the field is a result nobody
    read and nobody scanned. The ledger RECORDS it (the verdict carries
    it) instead of passing quietly."""
    ledger = RetrievalLedger(text_fields_of=lambda _name: ("hits",))
    ledger.record("search_knowledge", {"result": {"outcome": "success", "truncated": False}})

    assert [finding["kind"] for finding in ledger.findings] == ["declared_text_missing"]
    assert ledger.findings[0]["tool"] == "search_knowledge"
    assert ledger.findings[0]["fields"] == ["hits"]


def test_a_declared_field_that_came_back_empty_is_not_a_contract_finding():
    """An EMPTY declared field is the tool's honest answer (a search that
    found nothing), not a broken contract: a finding on it would fire on
    every empty result the corpus serves."""
    ledger = RetrievalLedger(text_fields_of=lambda _name: ("hits",))
    ledger.record("search_knowledge", {"result": {"outcome": "success", "hits": [], "truncated": False}})

    assert ledger.findings == []


def test_a_declared_field_that_is_missing_fires_even_when_another_one_served():
    """The finding rides the MISSING field, not the absence of text: a
    tool that declares two fields and serves one of them keeps its broken
    declaration visible — the other field's text does not make the
    missing one less missing."""
    ledger = RetrievalLedger(text_fields_of=lambda _name: ("hits", "summary"))
    ledger.record(
        "search_knowledge",
        {"result": {"outcome": "success", "hits": [{"text": "the passage", "provenance": {"file_id": "f-1"}}]}},
    )

    assert [finding["kind"] for finding in ledger.findings] == ["declared_text_missing"]
    assert ledger.findings[0]["fields"] == ["summary"]


def test_a_contract_finding_is_counted_apart_from_the_injection_findings():
    """The finding is not only recorded: it is COUNTED, apart from the
    taint scan's injection findings, so the run's usage record carries it
    and a broken declaration reaches the operator instead of riding
    inside the injection count."""
    monitor = RunBudgetMonitor(run_budget(max_total_tokens=5000))
    ledger = RetrievalLedger(text_fields_of=lambda _name: ("hits",), monitor=monitor)
    ledger.record("search_knowledge", {"result": {"outcome": "success"}})

    assert monitor.contract_findings == 1
    assert monitor.injection_findings == 0


def test_an_insufficiency_is_not_a_contract_finding():
    """The corpus's honest "nothing served" is not a silent pass: the
    insufficiency outcome IS the record (the ledger's own currency), so
    no contract finding is raised on top of it."""
    ledger = RetrievalLedger(text_fields_of=lambda _name: ("hits",))
    ledger.record("search_knowledge", {"result": {"outcome": "insufficient_evidence", "hits": []}})

    assert ledger.findings == []


def test_an_error_envelope_is_not_a_contract_finding():
    """A refusal is a refusal: nothing was served, so nothing passed
    silently."""
    ledger = RetrievalLedger(text_fields_of=lambda _name: ("hits",))
    ledger.record("search_knowledge", {"error": {"code": "transient_failure", "message": "down"}})

    assert ledger.findings == []


def test_a_discovered_tool_that_serves_no_declared_text_is_recorded():
    """A discovered tool's answer carries no outcome vocabulary (the MCP
    servers speak their own shape): a declared field it does not carry
    is exactly the silent pass the contract finding exists for."""
    ledger = RetrievalLedger(text_fields_of=lambda _name: ("answer",))
    ledger.record("list_slots", {"result": {"slots": [{"id": "s-1"}]}})

    assert [finding["kind"] for finding in ledger.findings] == ["declared_text_missing"]
    assert ledger.findings[0]["tool"] == "list_slots"
