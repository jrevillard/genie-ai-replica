# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The governed answer path's mechanical decision, end to end on the loop.

Mutation-sensitive pins: a run whose ledger holds no successful retrieval
delivers the STANDARD insufficiency message (the model's drafted text is
discarded — it never rides the stream); a run with ANY degraded retrieval
delivers the same response with the degradation reason, even when valid
citations exist and the scripted judge would call it grounded
(degraded beats grounded); retrieval that happened but yielded no valid
citation stays the ungrounded path (claims without support, marked) — NOT
an insufficiency; the verdict lands after the last text event and before
the terminal in every case, and the event order on the seam is unchanged.
"""

import asyncio

from conftest import (
    AgentFakePort,
    FakeConceptSource,
    FakeMetadataSource,
    HangingLoopModel,
    ScriptedLoopModel,
    _governed_loop,
    canned_read_result,
    canned_search_result,
    multihop_turns,
    run_budget,
)

from agent.budget import RunBudgetMonitor
from agent.cancellation import CancellationToken
from agent.events import EventEmitter
from agent.governance import governed_run
from agent.loop import AgentLoop
from agent.registry import ToolDefinition, build_registry
from agent.runtime import OUTCOME_PAUSED, RunResult, build_run_inputs
from agent.verification import (
    INSUFFICIENCY_RESPONSE,
    REASON_DEGRADED_RETRIEVAL,
    REASON_NO_SUCCESSFUL_RETRIEVAL,
    VERDICT_UNGROUNDED,
    VERDICT_UNVERIFIED,
    VerificationPipeline,
)
from capabilities.contract import (
    AuthorizedRepo,
    LegacyFileProvenance,
    OkfConceptProvenance,
    OutcomeCode,
    QueryPreparationStatus,
    ReadSourceResult,
    SearchHit,
    SearchKnowledgeResult,
)
from capabilities.model import ModelTurn, ToolCallRequest

HOSTILE_DRAFT = "The complaint process definitely takes exactly seven days."

AUTHORIZED_REPOS = (AuthorizedRepo(repo_id="r-1", graph_name="G"),)


def _insufficient_read():
    """A read that resolved nothing — the scripted read call answers the
    contract's own insufficiency (no success recorded, nothing cited)."""
    return ReadSourceResult(outcome=OutcomeCode.INSUFFICIENT_EVIDENCE)


def _script(answer=HOSTILE_DRAFT):
    # The loop model's script: search → read → final answer. The judge is a
    # SEPARATE script (the verifier's own model client).
    return ScriptedLoopModel(multihop_turns(answer=answer))


def _kinds(collector):
    return [event.kind.value for event in collector]


def _verdict_payload(collector):
    return next(event.payload for event in collector if event.kind.value == "verdict")


def _delivered_text(collector):
    """The texts the client received — the DELIVERED answer, which is the
    core's decision: the runtime returns its draft, and the insufficiency
    rule may replace it."""
    return [event.payload["text"] for event in collector if event.kind.value == "text_message_content"]


# ---------------------------------------------------------------------
# No successful retrieval → the standard insufficiency response
# ---------------------------------------------------------------------


def test_no_retrieval_run_delivers_the_standard_message_not_the_draft():
    port = AgentFakePort(
        search_result=canned_search_result(outcome=OutcomeCode.INSUFFICIENT_EVIDENCE, hits=()),
        read_result=_insufficient_read(),
    )
    loop, collector, _, _ = _governed_loop(_script(), port, authorized_repos=AUTHORIZED_REPOS)

    result = asyncio.run(loop.run("How are complaints handled?"))

    assert result.outcome == "answered"
    # The drafted text is discarded: the delivered answer IS the standard
    # explicit insufficiency message — on the wire AND in the run's record
    # (the core rewrites the runtime's draft with what the user received).
    content = _delivered_text(collector)
    assert content == [INSUFFICIENCY_RESPONSE]
    assert result.final_text == INSUFFICIENCY_RESPONSE
    assert HOSTILE_DRAFT not in [event.payload.get("text", "") for event in collector]
    verdict = _verdict_payload(collector)
    assert verdict["grounding_status"] == VERDICT_UNVERIFIED
    assert verdict["insufficient_evidence"] == {
        "required": True,
        "reasons": [REASON_NO_SUCCESSFUL_RETRIEVAL],
    }
    assert verdict["judge"] == {"ran": False, "outcome": "skipped", "verdict": None}
    # Insufficiency is a successful answer type: unverified, never marked.
    assert verdict["marking"] == {"required": False, "reason": None}


def test_a_no_tool_call_turn_delivers_the_social_draft():
    """The social carve-out end to end (#2363): a turn the runtime answers
    WITHOUT dispatching any tool (a greeting) never claimed corpus
    evidence, so the mechanical gate does not replace the draft — the
    social answer ships, and the verdict stays the honest ``unverified``
    (nothing served, judge skipped, nothing marked). A factual question
    keeps its wall: the governed prompt mandates the search, and a run
    that searched and found nothing is still the standard message (the
    test above)."""
    greeting = "Hello! I am doing well, thank you for asking."
    loop, collector, _, _ = _governed_loop(
        ScriptedLoopModel((ModelTurn(content=greeting),)), AgentFakePort(), authorized_repos=AUTHORIZED_REPOS
    )

    result = asyncio.run(loop.run("Hello, how are you?"))

    assert result.outcome == "answered"
    assert _delivered_text(collector) == [greeting]
    assert result.final_text == greeting
    verdict = _verdict_payload(collector)
    assert verdict["grounding_status"] == VERDICT_UNVERIFIED
    assert verdict["insufficient_evidence"] == {"required": False, "reasons": []}
    assert verdict["marking"] == {"required": False, "reason": None}


class _PipelineShapedRuntime:
    """A runtime that carries the pipeline's declared-output shape: the
    answer it returns is the pipeline's own final step's product (the
    errand's confirm verdict — a TOOL fact), not a drafted RAG answer."""

    runtime_id = "pipeline:errand"
    delivers_declared_output = True

    async def run(self, inputs):
        # The delivery events belong to governed_run (the core emits what it
        # decided to deliver); the runtime returns its product only.
        return RunResult.from_monitor(
            inputs.monitor, "answered", final_text='{"booked": true, "appointment_id": "s1"}', error=None
        )


def test_a_pipeline_runtime_delivers_its_declared_output_past_the_gate():
    """The mechanical insufficiency gate is the SIMPLE run's rule: a drafted
    answer that no served evidence supports is replaced. A pipeline runtime
    DELIVERS ITS DECLARED OUTPUT — the resumed errand segment executes write
    tools and retrieves nothing, so its ledger is honestly empty, and the
    gate must not swallow the confirm verdict behind the standard message
    (the venue round-trip's live red: the booking settled, the answer read
    as an abstention). The verdict still marks what the ledger knows —
    unverified, the reasons recorded — verification degrades, it never
    fabricates grounding."""
    port = AgentFakePort(
        search_result=canned_search_result(outcome=OutcomeCode.INSUFFICIENT_EVIDENCE, hits=()),
        read_result=_insufficient_read(),
    )
    loop, collector, _, _ = _governed_loop(
        _script(), port, authorized_repos=AUTHORIZED_REPOS, runtime=_PipelineShapedRuntime()
    )

    result = asyncio.run(loop.run("q"))

    assert result.outcome == "answered"
    content = _delivered_text(collector)
    assert content == ['{"booked": true, "appointment_id": "s1"}']
    assert result.final_text == '{"booked": true, "appointment_id": "s1"}'
    assert INSUFFICIENCY_RESPONSE not in content
    verdict = _verdict_payload(collector)
    assert verdict["grounding_status"] == VERDICT_UNVERIFIED
    # Deliberate update (#2363): the stub runtime dispatched NOTHING, so the
    # ledger's decision now reads "never claimed evidence" (the social
    # carve-out's mechanical fact — the no_successful_retrieval reason
    # requires a dispatch) instead of the old empty-ledger requirement. The
    # REAL resumed errand segment dispatches its write tools, and its
    # settled-fact discharge keeps the same not-required verdict.
    assert verdict["insufficient_evidence"] == {"required": False, "reasons": []}
    # The bypass never silences verification: the delivered text is marked
    # like the simple run's insufficiency — a successful answer type,
    # unverified, never marked.
    assert verdict["marking"] == {"required": False, "reason": None}


def test_the_real_pipeline_driver_declares_its_output_delivery():
    """The governance gate reads the runtime's declaration — the real
    driver the orchestrator wires for every pipeline run must carry it,
    or the resumed errand's verdict swallows again behind the standard
    message."""
    from pipelines.driver import PipelineDriver

    assert getattr(PipelineDriver, "delivers_declared_output", False) is True


def test_every_search_insufficient_and_errors_yields_the_no_retrieval_reason():
    port = AgentFakePort(
        search_result=canned_search_result(outcome=OutcomeCode.INSUFFICIENT_EVIDENCE, hits=()),
        read_result=_insufficient_read(),
    )
    loop, collector, _, _ = _governed_loop(
        _script(answer="I found everything you need."), port, authorized_repos=AUTHORIZED_REPOS
    )

    result = asyncio.run(loop.run("q"))

    assert _delivered_text(collector) == [INSUFFICIENCY_RESPONSE]
    assert result.final_text == INSUFFICIENCY_RESPONSE
    assert _verdict_payload(collector)["insufficient_evidence"]["reasons"] == [REASON_NO_SUCCESSFUL_RETRIEVAL]


# ---------------------------------------------------------------------
# Degraded retrieval → insufficiency, even with citations and a grounded judge
# ---------------------------------------------------------------------


def _degraded_search():
    return SearchKnowledgeResult(
        outcome=OutcomeCode.DEGRADED_AVAILABILITY,
        hits=(SearchHit(provenance=LegacyFileProvenance(file_id="f-1"), text="the passage", score=0.9),),
        query_preparation_status=QueryPreparationStatus.PASSTHROUGH_ENGLISH,
    )


def test_a_degraded_run_reports_insufficiency_with_citations_carried_for_diagnostics():
    port = AgentFakePort(search_result=_degraded_search(), read_result=_insufficient_read())
    loop, collector, _, _ = _governed_loop(_script(), port, authorized_repos=AUTHORIZED_REPOS)

    result = asyncio.run(loop.run("How are complaints handled?"))

    assert result.outcome == "answered"
    # Never a confident answer, citations notwithstanding.
    assert _delivered_text(collector) == [INSUFFICIENCY_RESPONSE]
    assert result.final_text == INSUFFICIENCY_RESPONSE
    verdict = _verdict_payload(collector)
    assert verdict["insufficient_evidence"]["required"] is True
    # The degraded search's citations GREW the ledger, so the degradation
    # reason alone carries the decision (the no-success reason names a fact
    # that no longer holds).
    assert verdict["insufficient_evidence"]["reasons"] == [REASON_DEGRADED_RETRIEVAL]
    assert verdict["grounding_status"] == VERDICT_UNVERIFIED
    # The judge never ran (the answer it would evaluate is not delivered).
    assert verdict["judge"]["outcome"] == "skipped"
    # The valid citations ride for diagnostics (#2366: the source_documents
    # projection carries the ANSWER'S BASIS — the insufficiency's delivered
    # text cites nothing, so the client-facing projection is EMPTY and the
    # sources panel renders no row; the evidence itself stays on
    # `citations`, verbatim).
    assert verdict["citations"][0]["provenance"] == {"file_id": "f-1"}
    assert verdict["source_documents"] == []
    assert verdict["marking"] == {"required": False, "reason": None}


def test_the_ledger_reads_the_degraded_outcome_from_the_wire_shape():
    # The ledger classifies the RESULT envelope the executor serves (the
    # dumped model dict), not the pydantic type: the outcome string is what
    # counts. A dumped degraded result is exactly what the tool returns.
    payload = {
        "result": {
            "outcome": "degraded_availability",
            "hits": [{"provenance": {"file_id": "f-1"}, "text": "t", "score": 0.9}],
            "truncated": False,
        }
    }
    verifier = VerificationPipeline(
        policy="verdict-marked",
        judge_timeout_ms=5000,
        judge_model_client=ScriptedLoopModel(()),
        monitor=RunBudgetMonitor(run_budget()),
        authorized_repos=(),
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
        text_fields_of=lambda _name: ("hits",),
    )
    verifier.record_tool_result("search_knowledge", payload)

    verdict = asyncio.run(verifier.finalize("the answer"))

    assert verdict.insufficient_required is True
    # The degraded result's hits grew the ledger: the degradation reason
    # alone carries the decision.
    assert verdict.insufficient_evidence["reasons"] == [REASON_DEGRADED_RETRIEVAL]


# ---------------------------------------------------------------------
# Successful-but-invalid retrieval stays the ungrounded path
# ---------------------------------------------------------------------


def test_retrieval_that_yielded_no_valid_citation_stays_ungrounded_never_insufficient():
    # A successful search served an OKF concept from a repo OUTSIDE the
    # authorized set: retrieval happened, nothing valid survived.
    port = AgentFakePort(
        search_result=SearchKnowledgeResult(
            outcome=OutcomeCode.SUCCESS,
            hits=(
                SearchHit(
                    provenance=OkfConceptProvenance(concept_id="c-9", repo_id="other-repo", bundle_version=1),
                    text="t",
                    score=0.9,
                ),
            ),
            query_preparation_status=QueryPreparationStatus.PASSTHROUGH_ENGLISH,
        ),
        read_result=_insufficient_read(),
    )
    loop, collector, _, _ = _governed_loop(_script(), port, authorized_repos=AUTHORIZED_REPOS)

    result = asyncio.run(loop.run("q"))

    # NOT the insufficiency response: the drafted claim ships and is MARKED.
    assert result.final_text == HOSTILE_DRAFT
    verdict = _verdict_payload(collector)
    assert verdict["grounding_status"] == VERDICT_UNGROUNDED
    assert verdict["insufficient_evidence"] == {"required": False, "reasons": []}
    assert verdict["marking"] == {"required": True, "reason": VERDICT_UNGROUNDED}


def test_a_successful_run_delivers_the_draft_with_no_insufficiency():
    port = AgentFakePort(search_result=canned_search_result(), read_result=canned_read_result())
    loop, collector, _, _ = _governed_loop(
        _script(answer="The grievance process takes thirty days."), port, authorized_repos=AUTHORIZED_REPOS
    )

    result = asyncio.run(loop.run("How are complaints handled?"))

    assert result.final_text == "The grievance process takes thirty days."
    verdict = _verdict_payload(collector)
    assert verdict["insufficient_evidence"] == {"required": False, "reasons": []}
    assert verdict["grounding_status"] == "grounded"


# ---------------------------------------------------------------------
# The seam order is unchanged in every case
# ---------------------------------------------------------------------


def test_the_event_order_is_unchanged_on_the_insufficiency_path():
    port = AgentFakePort(
        search_result=canned_search_result(outcome=OutcomeCode.INSUFFICIENT_EVIDENCE, hits=()),
        read_result=_insufficient_read(),
    )
    loop, collector, _, _ = _governed_loop(_script(), port, authorized_repos=AUTHORIZED_REPOS)
    asyncio.run(loop.run("q"))
    kinds = _kinds(collector)
    assert kinds == [
        "run_started",
        "tool_call_started",
        "tool_call_finished",
        "tool_call_started",
        "tool_call_finished",
        "text_message_started",
        "text_message_content",
        "text_message_finished",
        "verdict",
        "run_finished",
    ]
    assert kinds[kinds.index("verdict") - 1] == "text_message_finished"
    assert kinds[kinds.index("verdict") + 1] == "run_finished"


def test_the_insufficiency_decision_never_waits_for_the_judge():
    """The cheap mechanical decision runs BEFORE the text events: on an
    insufficiency ledger a judge that would hang forever cannot delay the
    first chunk — and the finalize that follows skips the judge anyway (the
    decision it recomputes is required), so the run completes."""
    port = AgentFakePort(
        search_result=canned_search_result(outcome=OutcomeCode.INSUFFICIENT_EVIDENCE, hits=()),
        read_result=_insufficient_read(),
    )
    loop, collector, _, _ = _governed_loop(
        _script(), port, judge_model=HangingLoopModel({}), authorized_repos=AUTHORIZED_REPOS
    )

    result = asyncio.run(asyncio.wait_for(loop.run("q"), timeout=5))

    assert _delivered_text(collector) == [INSUFFICIENCY_RESPONSE]
    assert result.final_text == INSUFFICIENCY_RESPONSE
    verdict = _verdict_payload(collector)
    assert verdict["judge"] == {"ran": False, "outcome": "skipped", "verdict": None}
    assert verdict["insufficient_evidence"]["required"] is True


# ---------------------------------------------------------------------
# The paused outcome: governed, never a failure terminal
# ---------------------------------------------------------------------


def test_a_paused_run_takes_no_failure_terminal():
    """ADR agentic-006 §3: governance recognizes the paused outcome — the
    governed run returns it WITHOUT the run_error failure terminal. The
    envelope emits nothing on this path: the orchestrator owns the pause
    pair (design §3.2 — a runtime never emits run_paused, and the envelope
    does not either), so the stream here keeps the handshake only."""
    collected: list = []

    async def _executor(arguments):
        return {"ok": True}

    registry = build_registry(
        ((ToolDefinition(name="book_slot", description="d", parameters={"type": "object"}), _executor),),
        approval={"book_slot": None},
    )
    inputs = build_run_inputs(
        question="q",
        instruction="the production prompt",
        registry=registry,
        monitor=RunBudgetMonitor(run_budget()),
        token=CancellationToken(),
        emitter=EventEmitter(run_id="run-1", sink=collected.append),
        model_client=ScriptedLoopModel(
            (ModelTurn(tool_calls=(ToolCallRequest(call_id="c-1", name="book_slot", arguments={"slot": "s1"}),)),)
        ),
    )
    result = asyncio.run(governed_run(AgentLoop(), inputs))

    assert result.outcome == OUTCOME_PAUSED
    assert _kinds(collected) == ["run_started"]
