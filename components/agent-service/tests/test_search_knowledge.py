# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The ``search_knowledge`` port: outcome mapping, budget, and the contract seam.

The capability drives retrieval-service through its port; the recorded empty
cases stay distinct and map onto the accepted contract surface (every empty
case is an ``insufficient_evidence`` answer); the budget and cancellation
declarations behave per the contract's limit semantics.
"""

import asyncio
import logging

import pytest
from pydantic import ValidationError

from assembly import build_search_capability
from capabilities.contract import (
    AuthorizationError,
    AuthorizedRepo,
    CallerContext,
    LegacyFileProvenance,
    OkfConceptProvenance,
    OperationBudget,
    OperationName,
    OutcomeCode,
    PreparedQuery,
    QueryPreparationStatus,
    SearchKnowledgeInput,
    TransientError,
)
from capabilities.retrieval import RerankerInputTooLongError, RetrieveAnswer, RetrievedRow
from capabilities.search_knowledge import SearchKnowledgeCapability

BUDGET = OperationBudget(timeout_ms=5000, max_results=5, max_result_bytes=1_000_000)


def context(graphs=("GRAPH",), labels=(), repos=()):
    return CallerContext(
        authorized_graph_names=tuple(graphs),
        authorized_repos=tuple(repos),
        requested_labels=tuple(labels),
    )


def prepared(text="What is the retirement age?", status=QueryPreparationStatus.TRANSLATED):
    return SearchKnowledgeInput(query=PreparedQuery(text=text, preparation_status=status))


def row(text="alpha", score=0.9, file_ids=("f1",), repo_id=None, bundle_version=None, key="c1", graph="GRAPH"):
    return RetrievedRow(
        chunk_key=key,
        text=text,
        score=score,
        file_ids=list(file_ids),
        graph_name=graph,
        repo_id=repo_id,
        bundle_version=bundle_version,
    )


class FakeRetrievalService:
    """The retrieval-service port double: records the calls, answers a script.

    A ``rows``/``degraded`` script is the answer; ``error`` raises instead;
    ``delay`` holds the call (budget and cancellation tests).
    """

    def __init__(self, rows=None, degraded=(), error=None, delay=0.0):
        self.rows = rows or []
        self.degraded = tuple(degraded)
        self.error = error
        self.delay = delay
        self.calls = []

    async def retrieve(self, *, query, graph_names, allowed_repos, k, labels, filter_strategy=None):
        self.calls.append(
            {
                "query": query,
                "graph_names": list(graph_names),
                "allowed_repos": allowed_repos,
                "k": k,
                "labels": list(labels),
                "filter_strategy": filter_strategy,
            }
        )
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.error is not None:
            raise self.error
        return RetrieveAnswer(rows=tuple(self.rows), degraded=self.degraded)

    async def read(self, *, graph_name, file_id, max_chunks, allowed_repos=None):
        return "", False


def make_capability(retrieval=None):
    retrieval = retrieval or FakeRetrievalService()
    return SearchKnowledgeCapability(retrieval)


# ---------------------------------------------------------------------
# The contract seam
# ---------------------------------------------------------------------


def test_non_prepared_query_is_refused_by_the_contract_before_execution():
    with pytest.raises(ValidationError):
        prepared(status=QueryPreparationStatus.PASSTHROUGH_UNKNOWN_LANGUAGE)
    with pytest.raises(ValidationError):
        prepared(status=QueryPreparationStatus.FALLBACK_TIMEOUT)
    with pytest.raises(ValidationError):
        prepared(status=QueryPreparationStatus.FALLBACK_ERROR)


def test_empty_authorized_set_is_an_authorization_failure():
    capability = make_capability()
    with pytest.raises(AuthorizationError):
        asyncio.run(capability.search_knowledge(context(graphs=()), prepared(), BUDGET))


def test_invalid_graph_name_is_refused_before_any_query():
    """A malformed graph name in the caller context is refused on the
    authorization channel - the refusal happens before any resolution, so
    it is indistinguishable from an unauthorized name."""
    retrieval = FakeRetrievalService()
    capability = make_capability(retrieval)
    with pytest.raises(AuthorizationError, match="charset guard"):
        asyncio.run(capability.search_knowledge(context(graphs=("GRAPH}; DROP",)), prepared(), BUDGET))
    assert retrieval.calls == []


def test_the_call_carries_the_per_call_fields_only():
    """The payload is per call: the query, the authorized graphs, the label
    narrowing, the budget's result count. The deployment's tuning (k of the
    retriever, thresholds, strategy) is the service's configuration."""
    retrieval = FakeRetrievalService()
    capability = make_capability(retrieval)
    asyncio.run(capability.search_knowledge(context(labels=("policy",)), prepared(text="q"), BUDGET))
    call = retrieval.calls[0]
    assert call["query"] == "q"
    assert call["graph_names"] == ["GRAPH"]
    assert call["labels"] == ["policy"]
    # The budget caps the RESULT, never the pool: the client sends no k.
    assert call["k"] is None
    assert call["filter_strategy"] is None


def test_a_caller_with_no_repository_rows_sends_the_empty_ceiling():
    """Zero repository rows is the EMPTY fence, never no fence: [] drops
    every attributed chunk while unattributable rows still pass, so the
    legacy corpus is not narrowed away and no attributed chunk is served
    unfenced (#2978)."""
    retrieval = FakeRetrievalService()
    capability = make_capability(retrieval)
    asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET))
    assert retrieval.calls[0]["allowed_repos"] == []


def test_the_callers_repository_rows_are_the_ceiling():
    retrieval = FakeRetrievalService()
    capability = make_capability(retrieval)
    repos = (AuthorizedRepo(repo_id="r2", graph_name="GRAPH"), AuthorizedRepo(repo_id="r1", graph_name="GRAPH"))
    asyncio.run(capability.search_knowledge(context(repos=repos), prepared(), BUDGET))
    assert retrieval.calls[0]["allowed_repos"] == ["r1", "r2"]


# ---------------------------------------------------------------------
# The recorded empty cases, kept distinct on the contract surface
# ---------------------------------------------------------------------


def test_empty_retrieval_is_insufficient_evidence_with_no_documents_retrieved(caplog):
    capability = make_capability(FakeRetrievalService(rows=[]))
    with caplog.at_level("WARNING"):
        result = asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET))
    assert result.outcome == OutcomeCode.INSUFFICIENT_EVIDENCE
    assert result.hits == ()
    assert any("no_documents_retrieved" in record.message for record in caplog.records)


def test_a_degraded_channel_with_no_rows_is_still_no_documents_retrieved(caplog):
    """The recorded rule: a degraded answer is ``degraded_availability`` only
    when hits exist; with nothing retrieved the abstention stands."""
    capability = make_capability(FakeRetrievalService(rows=[], degraded=("bm25",)))
    with caplog.at_level("WARNING"):
        result = asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET))
    assert result.outcome == OutcomeCode.INSUFFICIENT_EVIDENCE
    assert any("no_documents_retrieved" in record.message for record in caplog.records)


def test_reranker_input_too_long_is_insufficient_evidence_with_the_recorded_reason(caplog):
    retrieval = FakeRetrievalService(error=RerankerInputTooLongError("TEI rejected input"))
    capability = make_capability(retrieval)
    with caplog.at_level("INFO"):
        result = asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET))
    assert result.outcome == OutcomeCode.INSUFFICIENT_EVIDENCE
    assert result.hits == ()
    assert any("reranker_input_too_long" in record.message for record in caplog.records)
    assert any("data ingestion issue" in record.message for record in caplog.records)


# ---------------------------------------------------------------------
# Success mapping: order, provenance
# ---------------------------------------------------------------------


def test_success_keeps_the_service_order_and_scores():
    rows = [
        row(text="beta", score=0.6, file_ids=["f2"], key="c2"),
        row(text="alpha", score=0.7, file_ids=["f1"], key="c1"),
    ]
    capability = make_capability(FakeRetrievalService(rows=rows))
    result = asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET))
    assert result.outcome == OutcomeCode.SUCCESS
    assert [hit.score for hit in result.hits] == [0.6, 0.7]
    assert [hit.text for hit in result.hits] == ["beta", "alpha"]
    assert result.truncated is False
    assert result.query_preparation_status == QueryPreparationStatus.TRANSLATED


def test_an_okf_row_carries_okf_provenance_and_a_legacy_row_carries_legacy():
    rows = [
        row(text="alpha", score=0.7, file_ids=["f1"], repo_id="repo-1", bundle_version=7, key="c1"),
        row(text="beta", score=0.6, file_ids=["f2"], key="c2"),
    ]
    capability = make_capability(FakeRetrievalService(rows=rows))
    result = asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET))
    assert isinstance(result.hits[0].provenance, OkfConceptProvenance)
    assert result.hits[0].provenance.concept_id == "f1"
    assert result.hits[0].provenance.repo_id == "repo-1"
    assert result.hits[0].provenance.bundle_version == 7
    assert isinstance(result.hits[1].provenance, LegacyFileProvenance)
    assert result.hits[1].provenance.file_id == "f2"


def test_a_row_without_file_ids_is_skipped_and_its_resolvable_sibling_survives(caplog):
    """A row whose file_ids did not resolve never becomes a hit: the deployed
    path drops the unresolvable source at citation assembly (chatqna warns
    and skips it), so the port skips at minting."""
    rows = [row(text="alpha", score=0.9, file_ids=[], key="c1"), row(text="beta", score=0.5, file_ids=["f2"], key="c2")]
    capability = make_capability(FakeRetrievalService(rows=rows))
    with caplog.at_level("WARNING"):
        result = asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET))
    assert result.outcome == OutcomeCode.SUCCESS
    assert [(hit.text, hit.score) for hit in result.hits] == [("beta", 0.5)]
    assert isinstance(result.hits[0].provenance, LegacyFileProvenance)
    assert result.hits[0].provenance.file_id == "f2"
    skipped = [record for record in caplog.records if "c1" in record.message and "file_id" in record.message]
    assert skipped and skipped[0].levelno == logging.WARNING


def test_an_okf_row_whose_identity_did_not_resolve_is_skipped_not_cited_as_legacy(caplog):
    """A row served by an OKF graph with no repo_id is an UNATTRIBUTED OKF
    row (the identity join was unconfigured or degraded), never a legacy
    file: minting LegacyFileProvenance for it would hand the executor's
    legacy rule a citation the fence then admits on a deployment that also
    authorizes the legacy graph. It is skipped like an unresolvable row."""
    rows = [row(text="concept", score=0.9, file_ids=["entities/x"], repo_id=None, graph="OKF_a_v1")]
    capability = make_capability(FakeRetrievalService(rows=rows))
    reasons = []
    with caplog.at_level("WARNING"):
        result = asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET, abstention_sink=reasons.append))
    assert result.outcome == OutcomeCode.INSUFFICIENT_EVIDENCE
    assert result.hits == ()
    assert reasons == ["no_resolvable_candidates"]
    assert any("identity" in record.message for record in caplog.records)


def test_an_okf_row_without_file_ids_is_skipped_not_cited_with_an_empty_concept():
    """The OKF branch is guarded too: a resolved ``repo_id`` with no
    resolvable ``file_ids`` never mints ``OkfConceptProvenance(concept_id="")``
    - the empty identity would collapse the repository's hits in the
    no-agent dedup. The outcome and the sink reason are pinned with it."""
    rows = [row(text="alpha", score=0.9, file_ids=[], repo_id="repo-1", bundle_version=7)]
    capability = make_capability(FakeRetrievalService(rows=rows))
    reasons = []
    result = asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET, abstention_sink=reasons.append))
    assert result.outcome == OutcomeCode.INSUFFICIENT_EVIDENCE
    assert result.hits == ()
    assert reasons == ["no_resolvable_candidates"]


def test_all_rows_unresolvable_is_insufficient_evidence_with_a_distinct_reason(caplog):
    """When every row lacks a resolvable file_id, the answer is an
    insufficiency with its OWN reason - never ``result_budget_exhausted``
    (the budget cut nothing) and never ``no_documents_retrieved`` (the
    service did return rows)."""
    rows = [row(text="alpha", score=0.9, file_ids=[])]
    capability = make_capability(FakeRetrievalService(rows=rows))
    reasons = []
    with caplog.at_level("WARNING"):
        result = asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET, abstention_sink=reasons.append))
    assert result.outcome == OutcomeCode.INSUFFICIENT_EVIDENCE
    assert result.hits == ()
    assert result.truncated is False
    assert any("no_resolvable_candidates" in record.message for record in caplog.records)
    assert reasons == ["no_resolvable_candidates"]
    assert not any("result_budget_exhausted" in record.message for record in caplog.records)
    assert not any("no_documents_retrieved" in record.message for record in caplog.records)


def test_a_drifted_identity_payload_is_a_transient_failure_not_a_raw_validation_error():
    """The hit's identity comes from the corpus: a payload that does not
    match the contract (a bundle version of the wrong type) surfaces as the
    contract's transient failure, never a raw pydantic error."""
    drifted = RetrievedRow(
        chunk_key="c1", text="alpha", score=0.9, file_ids=["f1"], repo_id="repo-1", bundle_version={"a": 1}
    )
    capability = make_capability(FakeRetrievalService(rows=[drifted]))
    with pytest.raises(TransientError, match="hit that does not match the contract"):
        asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET))


def test_a_drifted_text_payload_is_a_transient_failure_too():
    """A row whose text field is not a string is the same transient payload
    defect - never a raw pydantic error that matches no outcome code."""
    drifted = RetrievedRow(chunk_key="c1", text={"drifted": True}, score=0.9, file_ids=["f1"])
    capability = make_capability(FakeRetrievalService(rows=[drifted]))
    with pytest.raises(TransientError, match="hit that does not match the contract"):
        asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET))


def test_multi_graph_scope_is_one_call_and_the_rows_are_not_duplicated():
    """The service runs the per-graph legs and merges: the capability sends
    the whole authorized set in ONE call and maps the merged rows as served."""
    rows = [
        row(text="from-GRAPH", graph="GRAPH", key="g1"),
        row(text="from-OKF_gov_v1", graph="OKF_gov_v1", key="o1", repo_id="r1", bundle_version=1),
    ]
    retrieval = FakeRetrievalService(rows=rows)
    capability = make_capability(retrieval)
    result = asyncio.run(capability.search_knowledge(context(graphs=("GRAPH", "OKF_gov_v1")), prepared(), BUDGET))
    assert retrieval.calls[0]["graph_names"] == ["GRAPH", "OKF_gov_v1"]
    assert len(result.hits) == 2


# ---------------------------------------------------------------------
# Degradation mapping
# ---------------------------------------------------------------------


def test_a_degraded_channel_with_hits_is_degraded_availability():
    rows = [row(text="alpha", score=0.7)]
    capability = make_capability(FakeRetrievalService(rows=rows, degraded=("bm25",)))
    result = asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET))
    assert result.outcome == OutcomeCode.DEGRADED_AVAILABILITY
    assert len(result.hits) == 1


# ---------------------------------------------------------------------
# Failure mapping: transient
# ---------------------------------------------------------------------


def test_a_retrieval_failure_is_transient_with_no_fallback():
    capability = make_capability(FakeRetrievalService(error=RuntimeError("retrieval-service answered 500: boom")))
    with pytest.raises(TransientError, match="retrieval stage failed"):
        asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET))


# ---------------------------------------------------------------------
# The budget: timeout, result size, cancellation
# ---------------------------------------------------------------------


def test_budget_timeout_is_transient_without_partial_results():
    capability = make_capability(FakeRetrievalService(rows=[row()], delay=10))
    budget = OperationBudget(timeout_ms=100, max_results=5, max_result_bytes=1_000_000)
    with pytest.raises(TransientError, match="budget"):
        asyncio.run(capability.search_knowledge(context(), prepared(), budget))


def test_max_results_truncates_and_flags():
    rows = [row(text=f"t{i}", score=0.9 - i / 100, file_ids=[f"f{i}"], key=f"c{i}") for i in range(4)]
    retrieval = FakeRetrievalService(rows=rows)
    capability = make_capability(retrieval)
    budget = OperationBudget(timeout_ms=5000, max_results=2, max_result_bytes=1_000_000)
    result = asyncio.run(capability.search_knowledge(context(), prepared(), budget))
    assert retrieval.calls[0]["k"] is None
    assert result.truncated is True
    assert len(result.hits) == 2


def test_max_result_bytes_truncates_and_flags():
    rows = [
        row(text="x" * 1000, score=0.9, file_ids=["f1"], key="c1"),
        row(text="y" * 1000, score=0.8, file_ids=["f2"], key="c2"),
    ]
    capability = make_capability(FakeRetrievalService(rows=rows))
    budget = OperationBudget(timeout_ms=5000, max_results=5, max_result_bytes=1200)
    result = asyncio.run(capability.search_knowledge(context(), prepared(), budget))
    assert result.truncated is True
    assert len(result.hits) == 1


def test_cancellation_propagates_unchanged():
    capability = make_capability(FakeRetrievalService(rows=[row()], delay=10))

    async def cancel_midflight():
        task = asyncio.ensure_future(capability.search_knowledge(context(), prepared(), BUDGET))
        await asyncio.sleep(0.05)
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            return "cancelled"
        return "completed"

    assert asyncio.run(cancel_midflight()) == "cancelled"


def test_budget_tighter_than_one_hit_yields_insufficiency_not_a_validation_error():
    """A max_result_bytes smaller than one hit truncates the result empty -
    the answer is an insufficiency (truncated=True), never an empty SUCCESS
    (which the contract validator would reject)."""
    rows = [row(text="x" * 1000, score=0.9, file_ids=["f1"])]
    capability = make_capability(FakeRetrievalService(rows=rows))
    budget = OperationBudget(timeout_ms=5000, max_results=5, max_result_bytes=10)
    result = asyncio.run(capability.search_knowledge(context(), prepared(), budget))
    assert result.outcome == OutcomeCode.INSUFFICIENT_EVIDENCE
    assert result.hits == ()
    assert result.truncated is True


# ---------------------------------------------------------------------
# Boot assembly
# ---------------------------------------------------------------------


def test_create_requires_the_retrieval_service_url():
    with pytest.raises(ValueError, match="AGENT_RETRIEVAL_SERVICE_URL"):
        build_search_capability({"AGENT_RETRIEVAL_SERVICE_URL": ""})


def test_create_wires_the_contract_surface():
    """The assembled capability realizes the contract's port signature."""

    class Transport:
        async def post_json(self, url, headers, payload, timeout_s):
            return 200, {"results": [], "degraded": {}}

        async def get_json(self, url, headers, timeout_s):
            return 200, {}

        async def post_stream(self, url, headers, payload, timeout_s):
            yield b""

    capability = build_search_capability({"AGENT_RETRIEVAL_SERVICE_URL": "http://retrieval.invalid"}, Transport())
    assert capability.name == OperationName.SEARCH_KNOWLEDGE
    # The port interface is satisfied: search_knowledge(context, request, budget).
    import inspect

    signature = inspect.signature(capability.search_knowledge)
    parameters = list(signature.parameters)
    # The protocol call is the first three parameters; the abstention sink
    # is OPTIONAL and defaults to None.
    assert parameters[:3] == ["context", "request", "budget"]
    assert parameters[3] == "abstention_sink"
    assert signature.parameters["abstention_sink"].default is None


# ---------------------------------------------------------------------
# The abstention sink
# ---------------------------------------------------------------------


def _sink_outcome(reason: str):
    """A capability configured to end in the recorded insufficiency that
    carries ``reason`` on its log surface."""
    if reason == "no_documents_retrieved":
        retrieval = FakeRetrievalService(rows=[])
    elif reason == "reranker_input_too_long":
        retrieval = FakeRetrievalService(error=RerankerInputTooLongError("TEI rejected input"))
    elif reason == "no_resolvable_candidates":
        retrieval = FakeRetrievalService(rows=[row(file_ids=[])])
    else:
        raise AssertionError(f"no scripted outcome for {reason!r}")
    return make_capability(retrieval)


@pytest.mark.parametrize(
    "reason, budget",
    [
        ("no_documents_retrieved", BUDGET),
        ("reranker_input_too_long", BUDGET),
        # A budget tighter than one hit empties the result: the reason is the
        # size breach, not a retrieval failure.
        ("result_budget_exhausted", OperationBudget(timeout_ms=5000, max_results=10, max_result_bytes=10)),
        ("no_resolvable_candidates", BUDGET),
    ],
)
def test_sink_receives_the_exact_reason_at_each_insufficient_site(reason, budget):
    """The optional per-call kwarg hands the recorded reason to the caller -
    the same string the log surface carries, at every insufficiency site."""
    capability = _sink_outcome("no_documents_retrieved" if reason == "result_budget_exhausted" else reason)
    if reason == "result_budget_exhausted":
        capability = make_capability(FakeRetrievalService(rows=[row(text="x" * 1000)]))
    received = []
    result = asyncio.run(capability.search_knowledge(context(), prepared(), budget, abstention_sink=received.append))
    assert received == [reason]
    assert result.outcome == OutcomeCode.INSUFFICIENT_EVIDENCE


def test_sink_default_none_leaves_the_executor_call_unchanged():
    """The three-argument protocol call still works: the executor passes no
    sink and the capability neither raises nor calls anything."""
    capability = _sink_outcome("no_documents_retrieved")
    result = asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET))
    assert result.outcome == OutcomeCode.INSUFFICIENT_EVIDENCE


def test_sink_is_per_call_never_shared_state():
    """Two concurrent runs with different sinks each receive only their own
    reason - the sink travels with the call."""
    capability = _sink_outcome("no_documents_retrieved")
    first, second = [], []

    async def scenario():
        return await asyncio.gather(
            capability.search_knowledge(context(), prepared(), BUDGET, abstention_sink=first.append),
            capability.search_knowledge(context(), prepared(), BUDGET, abstention_sink=second.append),
        )

    asyncio.run(scenario())
    assert first == ["no_documents_retrieved"]
    assert second == ["no_documents_retrieved"]


def test_a_raising_sink_fails_the_turn_loudly():
    """A sink that raises is not swallowed: a silently lost reason is the
    drift the hook exists to prevent."""

    def exploding_sink(reason):
        raise RuntimeError("sink broke")

    capability = _sink_outcome("no_documents_retrieved")
    with pytest.raises(RuntimeError, match="sink broke"):
        asyncio.run(capability.search_knowledge(context(), prepared(), BUDGET, abstention_sink=exploding_sink))


def test_score_calibrator_property_exposes_the_injected_calibrator():
    """The pipeline reads the calibration knob from the calibrator the host
    injected (single reader of RERANKER_SCORE_CALIBRATION - no second config
    that could drift). The property exposes ONLY the calibrate callable."""
    from capabilities.score_calibration import ScoreCalibrator

    calibrator = ScoreCalibrator(calibration="sigmoid", temperature=2.0)
    capability = SearchKnowledgeCapability(FakeRetrievalService(), score_calibrator=calibrator)
    assert capability.score_calibrator is calibrator
