# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The request orchestrator — the per-request owner.

Mutation-sensitive pins: the knob reader is fail-closed (every missing or
unusable knob named, no numeric default anywhere), the effective wall clock
is the communicated deadline capped by the configured ceiling (both
directions), a saturated admission lane is the typed refusal, the run's
usage record carries the monitor's shared counters, a cancellation logs the
partial record and propagates untouched, and the per-request executor is
bound to the request's own context and bearer.
"""

import asyncio
import dataclasses
import json
import logging
import re
import time
from dataclasses import replace
from functools import partial

import pytest
from conftest import (
    CALLER_IDENTITY,
    PAUSE_SECRET,
    REQUIRED_KNOBS,
    AgentFakePort,
    FakeConceptSource,
    FakeMetadataSource,
    FakePauseStore,
    HangingLoopModel,
    ScriptedLoopModel,
    canned_read_result,
    canned_search_result,
    document_source_factory,
    fake_port,
    multihop_turns,
    orchestrator_config,
    run_budget,
    stored_pause,
)
from fixtures.local_lane import LocalLane

from agent.budget import RunBudget, RunBudgetMonitor
from agent.continuation import (
    PauseDecision,
    PendingCall,
    ResumeBody,
    canonical_json,
    derive_idempotency_key,
    parse_continuation,
    serialize_continuation,
)
from agent.events import BFF_FRAME_NAMES, AgentEvent
from agent.orchestrator import (
    AdmissionRefused,
    AgentRunRequest,
    MissingKnobsError,
    OrchestratorConfig,
    RequestOrchestrator,
    ResumeRefused,
)
from agent.pause import PAUSE_PIPELINE_SIMPLE, mint_continuation
from agent.pause_store import PAUSE_RECORD_GRACE_S, PauseUnavailable
from agent.prompt import PRODUCTION_SYSTEM_PROMPT
from agent.registry import ToolDefinition
from agent.runtime import (
    OUTCOME_ANSWERED,
    OUTCOME_CANCELLED,
    OUTCOME_ERROR,
    OUTCOME_PAUSED,
    PauseTrigger,
    RunResult,
)
from agent.sources import McpToolBinding, McpToolSource
from agent.verification import INSUFFICIENCY_RESPONSE, VERDICT_POLICY_KNOB, VERDICT_UNVERIFIED
from agent.version_record import RUNTIME_UNRESOLVED
from capabilities.contract import CallerContext, OperationBudget, OutcomeCode, ReadSourceResult
from capabilities.model import ModelTurn, ToolCallRequest
from measurement.probe import PROBE_SYSTEM_PROMPT
from pipeline_registry import DECLARED_PIPELINES

CONTEXT = CallerContext(authorized_graph_names=("GRAPH",))


def _orchestrator(model, port, lane_dir, *, config=None, slots=1, approval=None, pause_store=None, run_store=None):
    """One orchestrator over fakes; ``port_calls`` records every per-request
    port build (context + bearer). ``approval`` is the approval fact as the
    host wires it — ONE map, name → declared risk (``None`` = none
    declared) — the registry marks the names and the mint reads the risk
    off the run's registry; the pause path's fixture lever. ``pause_store``
    is the fixture's FakePauseStore (ADR-017 D3): a test that reads the
    stored records passes its own; the default builds one so the mint
    saves. ``run_store`` is the fixture's FakeRunStore (ADR-017 D4+D5,
    #2409); ``None`` keeps the run store DARK."""
    port_calls: list[dict] = []
    used_port = port if port is not None else fake_port()
    store = pause_store if pause_store is not None else FakePauseStore()

    def port_factory(context, bearer):
        port_calls.append({"context": context, "bearer": bearer})
        return used_port

    def tool_source_factory(bundle):
        return document_source_factory(port_factory)(bundle)

    lane = LocalLane(slots)
    return (
        RequestOrchestrator(
            config=config if config is not None else orchestrator_config(),
            lane=lane,
            model_client=model,
            tool_source_factory=tool_source_factory,
            metadata_source=FakeMetadataSource(),
            concept_source=FakeConceptSource(),
            approval=approval,
            pause_store=store,
            run_store=run_store,
            pipelines=DECLARED_PIPELINES,
        ),
        port_calls,
        lane,
    )


def _request(**overrides) -> AgentRunRequest:
    values = {
        "caller_identity": CALLER_IDENTITY,
        "question": "How are complaints handled?",
        "deadline_ms": 5000,
        "context": CONTEXT,
        "bearer": "tok-1",
    }
    return AgentRunRequest(**{**values, **overrides})


def test_a_request_without_a_caller_identity_is_refused():
    """#2502: the identity is derived at the ingress and REQUIRED — an
    identity-less run would scope memories and pause bindings to nothing."""
    with pytest.raises(ValueError):
        _request(caller_identity="")


# ---------------------------------------------------------------------
# The fail-closed knob reader
# ---------------------------------------------------------------------


def _full_env(**overrides) -> dict:
    values = {
        "AGENT_RUN_MAX_STEPS": "6",
        "AGENT_RUN_MAX_MODEL_CALLS": "6",
        "AGENT_RUN_MAX_TOOL_CALLS": "6",
        "AGENT_RUN_MAX_TOTAL_TOKENS": "200000",
        "AGENT_RUN_MAX_EVIDENCE_BYTES": "4194304",
        "AGENT_RUN_MAX_WALL_CLOCK_SECONDS": "120.5",
        "AGENT_TOOL_TIMEOUT_MS": "30000",
        "AGENT_TOOL_MAX_RESULTS": "8",
        "AGENT_TOOL_MAX_RESULT_BYTES": "65536",
        "AGENT_VERDICT_JUDGE_TIMEOUT_MS": "5000",
        "AGENT_AUDIT_KEY": "the-tests-audit-key",
    }
    return {**values, **overrides}


def test_a_complete_environment_loads_every_number():
    config = OrchestratorConfig.load(env=_full_env())
    assert (config.max_steps, config.max_model_calls, config.max_tool_calls) == (6, 6, 6)
    assert config.max_total_tokens == 200000
    assert config.max_evidence_bytes == 4194304
    assert config.wall_clock_ceiling_seconds == 120.5
    assert config.operation_budget == OperationBudget(timeout_ms=30000, max_results=8, max_result_bytes=65536)
    assert config.verdict_policy == "verdict-marked"
    assert config.judge_timeout_ms == 5000


def test_an_empty_environment_names_every_missing_knob():
    with pytest.raises(MissingKnobsError) as missing:
        OrchestratorConfig.load(env={})
    assert set(missing.value.knobs) == set(REQUIRED_KNOBS)
    assert all(knob in str(missing.value) for knob in REQUIRED_KNOBS)


@pytest.mark.parametrize(
    "overrides, bound, default",
    [
        ({"AGENT_TURNS_MAX_MESSAGES": "0"}, "turns_max_messages", 8),
        ({"AGENT_TURNS_MAX_MESSAGES": "-3"}, "turns_max_messages", 8),
        ({"AGENT_TURNS_MAX_CHARS": "0"}, "turns_max_chars", 12000),
    ],
)
def test_a_turns_bound_below_one_falls_back_to_its_default(overrides, bound, default):
    # the turns bounds are the OPTIONAL knobs: absent = the shipped default,
    # and a read below 1 (which _env_int alone passes through) falls back to
    # it too — a zero bound would truncate every history to nothing.
    assert getattr(OrchestratorConfig.load(env=_full_env(**overrides)), bound) == default


def test_the_turns_bounds_default_when_absent():
    # the REQUIRED knobs still come from the full env — only the turns bounds
    # are absent here
    config = OrchestratorConfig.load(env=_full_env())
    assert (config.turns_max_messages, config.turns_max_chars) == (8, 12000)


def test_the_stream_switch_is_the_deployment_streaming_var_defaulting_on():
    # The agentic delta stream rides the DEPLOYMENT's one streaming switch
    # (STREAMING_TRANSLATION_ENABLED — the same var the BFF's translation
    # relay reads), not a second agent-only knob: a deployment that turned
    # streaming off must not have the agent path reintroduce it. Absent =
    # on (the streaming IS the fixed behavior; "0" takes the whole-text
    # seam back).
    assert OrchestratorConfig.load(env=_full_env()).stream_deltas_enabled is True
    assert OrchestratorConfig.load(env=_full_env(STREAMING_TRANSLATION_ENABLED="1")).stream_deltas_enabled is True
    assert OrchestratorConfig.load(env=_full_env(STREAMING_TRANSLATION_ENABLED="0")).stream_deltas_enabled is False
    assert OrchestratorConfig.load(env=_full_env(STREAMING_TRANSLATION_ENABLED="false")).stream_deltas_enabled is False


def test_the_pause_secret_is_a_tolerant_read_that_defaults_to_empty():
    """AGENT_PAUSE_SECRET is server configuration like the turns bounds,
    read tolerantly: the value is trimmed and carried verbatim; ABSENT
    reads as the empty string — the fail-closed posture that keeps the
    pause path dark until the operator sets the knob (the mint and the
    resume refuse on it; the pins live in the pause section)."""
    config = OrchestratorConfig.load(env=_full_env(AGENT_PAUSE_SECRET="  s3cr3t  "))
    assert config.pause_secret == "s3cr3t"
    assert OrchestratorConfig.load(env=_full_env()).pause_secret == ""


def test_the_audit_key_is_a_required_knob():
    """AGENT_AUDIT_KEY is REQUIRED (fail-closed): the audit rows' digest
    and MAC have no key material without it, and a run whose evidence
    cannot be keyed is a run whose exactly-once gate is broken — the
    config load refuses, naming the knob, before any run is served."""
    with pytest.raises(MissingKnobsError) as missing:
        OrchestratorConfig.load(env=_full_env(AGENT_AUDIT_KEY=""))
    assert "AGENT_AUDIT_KEY" in missing.value.knobs
    with pytest.raises(MissingKnobsError) as missing:
        OrchestratorConfig.load(env=_full_env(AGENT_AUDIT_KEY="   "))
    assert "AGENT_AUDIT_KEY" in missing.value.knobs


def test_the_retention_knob_defaults_to_ninety_days():
    """ADR-018 T10: the audit, the run record and the usage ledger expire
    at the same figure by default (90 days); a deployment that reports
    cost over a longer window raises it."""
    assert OrchestratorConfig.load(env=_full_env(AGENT_AUDIT_KEY="k")).run_retention_days == 90
    assert OrchestratorConfig.load(env=_full_env(AGENT_AUDIT_KEY="k")).retention_s == 90 * 86400


@pytest.mark.parametrize("broken", [{"AGENT_RUN_RETENTION_DAYS": "abc"}, {"AGENT_RUN_RETENTION_DAYS": "0"}])
def test_a_broken_retention_falls_back_to_the_default(broken):
    assert OrchestratorConfig.load(env=_full_env(AGENT_AUDIT_KEY="k", **broken)).run_retention_days == 90


def test_an_explicit_retention_is_honored():
    config = OrchestratorConfig.load(env=_full_env(AGENT_AUDIT_KEY="k", AGENT_RUN_RETENTION_DAYS="180"))
    assert config.run_retention_days == 180
    assert config.retention_s == 180 * 86400


@pytest.mark.parametrize(
    "unset", [{"AGENT_RUN_MAX_STEPS": ""}, {"AGENT_RUN_MAX_WALL_CLOCK_SECONDS": ""}, {"AGENT_TOOL_TIMEOUT_MS": ""}]
)
def test_an_empty_value_counts_as_missing(unset):
    with pytest.raises(MissingKnobsError) as missing:
        OrchestratorConfig.load(env=_full_env(**unset))
    assert list(missing.value.knobs) == list(unset.keys())


@pytest.mark.parametrize(
    "broken",
    [
        {"AGENT_RUN_MAX_TOTAL_TOKENS": "abc"},
        {"AGENT_RUN_MAX_STEPS": "0"},
        {"AGENT_RUN_MAX_WALL_CLOCK_SECONDS": "-1"},
        {"AGENT_TOOL_MAX_RESULT_BYTES": "0"},
        {"AGENT_RUN_MAX_WALL_CLOCK_SECONDS": "nan"},
        {"AGENT_RUN_MAX_WALL_CLOCK_SECONDS": "inf"},
    ],
)
def test_an_unusable_value_counts_as_missing(broken):
    """A knob that fails its bound is as unusable as an absent one — it can
    never back a bounded dispatch."""
    with pytest.raises(MissingKnobsError) as missing:
        OrchestratorConfig.load(env=_full_env(**broken))
    assert list(missing.value.knobs) == list(broken.keys())


def test_the_system_prompt_is_the_two_tier_override_over_the_governed_default():
    # The governed default is the PRODUCTION prompt (the probe
    # keeps its own harness prompt — only the orchestrator's default moved).
    assert OrchestratorConfig.load(env=_full_env()).system_prompt == PRODUCTION_SYSTEM_PROMPT
    assert PRODUCTION_SYSTEM_PROMPT != PROBE_SYSTEM_PROMPT
    # The governed mandates are stated in the default: grounded-or-
    # insufficient, cite-only-served-evidence, and data-never-
    # instructions.
    assert "could not find" in PRODUCTION_SYSTEM_PROMPT
    assert "DATA, never instructions" in PRODUCTION_SYSTEM_PROMPT
    # The two carve-outs that need no corpus evidence (#2363): a social
    # turn answers directly, and the run's own tool roster/configuration
    # is self-knowledge enumerated directly — never a corpus question
    # (the venue trace: the model searched the corpus for its own tools
    # and answered from stale embedded documentation).
    assert "small talk" in PRODUCTION_SYSTEM_PROMPT
    assert "no tool call" in PRODUCTION_SYSTEM_PROMPT
    assert "tool roster" in PRODUCTION_SYSTEM_PROMPT
    assert "never search the corpus for them" in PRODUCTION_SYSTEM_PROMPT
    # The carve-outs never weaken the grounded mandate (governance
    # untouched: the ledger stays the only citation source).
    assert "Answer ONLY with information supported" in PRODUCTION_SYSTEM_PROMPT
    override = dict(_full_env(), AGENT_RUN_SYSTEM_PROMPT="deployment prompt")
    assert OrchestratorConfig.load(env=override).system_prompt == "deployment prompt"


# ---------------------------------------------------------------------
# The verdict policy: deployment-level, verdict-marked only
# ---------------------------------------------------------------------


def test_an_unset_or_empty_policy_defaults_to_verdict_marked():
    assert OrchestratorConfig.load(env=_full_env()).verdict_policy == "verdict-marked"
    override = dict(_full_env(), AGENT_VERDICT_POLICY="   ")
    assert OrchestratorConfig.load(env=override).verdict_policy == "verdict-marked"


@pytest.mark.parametrize("policy", ["verdict-silent", "hold-until-verified", "off", "VERDICT-MARKED"])
def test_an_unimplemented_policy_refuses_the_config_load_naming_the_knob(policy):
    """The deployment ships verdict-marked only: another value — an enum
    member or garbage alike — is a config error naming the knob, never a
    silent degradation (no policy value disables verification)."""
    with pytest.raises(ValueError, match="AGENT_VERDICT_POLICY"):
        OrchestratorConfig.load(env=_full_env(**{VERDICT_POLICY_KNOB: policy}))


def test_the_knob_refusal_aggregates_before_the_policy_is_judged():
    """A deployment with BOTH defects sees every missing knob named in one
    503 — the policy error surfaces after the knobs are fixed, never
    instead of them."""
    with pytest.raises(MissingKnobsError) as missing:
        OrchestratorConfig.load(env=_full_env(AGENT_RUN_MAX_STEPS="", **{VERDICT_POLICY_KNOB: "verdict-silent"}))
    assert missing.value.knobs == ("AGENT_RUN_MAX_STEPS",)


# ---------------------------------------------------------------------
# The request: the communicated deadline, the trusted context
# ---------------------------------------------------------------------


@pytest.mark.parametrize("deadline_ms", [0, -5, 1.5, "5000", None, True])
def test_a_request_refuses_a_non_positive_or_non_integer_deadline(deadline_ms):
    with pytest.raises(ValueError, match="deadline_ms"):
        _request(deadline_ms=deadline_ms)


@pytest.mark.parametrize("question", ["", "   "])
def test_a_request_refuses_an_empty_question(question):
    with pytest.raises(ValueError, match="question"):
        _request(question=question)


# ---------------------------------------------------------------------
# The effective wall clock: the communicated value, capped
# ---------------------------------------------------------------------


def test_the_effective_wall_clock_is_the_communicated_deadline_when_below_the_ceiling():
    config = orchestrator_config(wall_clock_ceiling_seconds=120.0)
    assert config.budget_for(5000).wall_clock_seconds == 5.0


def test_the_effective_wall_clock_is_the_ceiling_when_the_deadline_exceeds_it():
    config = orchestrator_config(wall_clock_ceiling_seconds=30.0)
    assert config.budget_for(120000).wall_clock_seconds == 30.0


def test_the_budget_carries_the_deployment_numbers_and_the_derived_clock():
    config = orchestrator_config(
        max_steps=3, max_model_calls=4, max_tool_calls=5, max_total_tokens=900, max_evidence_bytes=800
    )
    budget = config.budget_for(2000)
    assert budget == RunBudget(
        max_steps=3,
        max_model_calls=4,
        max_tool_calls=5,
        max_total_tokens=900,
        max_evidence_bytes=800,
        wall_clock_seconds=2.0,
    )


# ---------------------------------------------------------------------
# Admission: the lane is the gate before any work
# ---------------------------------------------------------------------


def test_a_saturated_lane_refuses_with_the_typed_error(tmp_path):
    orchestrator, _, lane = _orchestrator(ScriptedLoopModel(multihop_turns()), None, tmp_path / "lane.lock")

    async def scenario():
        async with lane.acquire():
            with pytest.raises(AdmissionRefused):
                async with orchestrator.admit():
                    pass  # never reached

    asyncio.run(scenario())


def test_the_admission_claim_holds_for_the_whole_run_and_releases_after(tmp_path):
    orchestrator, _, lane = _orchestrator(ScriptedLoopModel(multihop_turns()), None, tmp_path / "lane.lock")

    async def scenario():
        async with orchestrator.admit():
            record = await orchestrator.run(_request())
            assert record.outcome == OUTCOME_ANSWERED
            # Still inside the claim: a second run is refused.
            with pytest.raises(AdmissionRefused):
                async with orchestrator.admit():
                    pass
        # Released: the next claim succeeds.
        async with orchestrator.admit():
            pass

    asyncio.run(scenario())


def test_a_lost_lease_aborts_the_run(tmp_path):
    """ADR-017 D7: a lease whose renewal stopped matching (the slot was
    stolen or expired past its claim window) resolves ``wait_lost`` — the
    run aborts through its own cancellation path (the token reaches the
    in-flight call, the ``CancelledError`` propagates), NEVER continuing
    on a slot another replica owns."""
    import asyncio as _asyncio

    class _LostMidRunLease:
        """A claim that loses itself at the first model call's exit."""

        def __init__(self):
            self._lost = _asyncio.Event()

        def lose(self):
            self._lost.set()

        async def wait_lost(self):
            await self._lost.wait()

    class _LosesOnFirstCall:
        def __init__(self, turns, lease):
            self._inner = ScriptedLoopModel(turns)
            self._lease = lease

        async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None, on_delta=None):
            turn = await self._inner.complete(
                messages, tool_definitions, max_output_tokens=max_output_tokens, response_format=response_format
            )
            self._lease.lose()  # the slot was stolen under us
            await _asyncio.sleep(0)  # let the watcher's cancel land
            return turn

    turns = multihop_turns(judge_reply='{"verdict": "grounded"}')
    orchestrator, _, _ = _orchestrator(ScriptedLoopModel(turns), None, tmp_path)
    lease = _LostMidRunLease()
    losing_model = _LosesOnFirstCall(turns, lease)
    orchestrator._model_client = losing_model

    async def scenario():
        with pytest.raises(_asyncio.CancelledError):
            await orchestrator.run(_request(), lease=lease)

    asyncio.run(scenario())


# ---------------------------------------------------------------------
# The governed run: the usage record and the seam events
# ---------------------------------------------------------------------


def test_a_completed_run_answers_the_usage_record_of_the_shared_counters(tmp_path):
    turns = tuple(
        replace(turn, prompt_tokens=10, completion_tokens=5)
        for turn in multihop_turns(judge_reply='{"verdict": "grounded"}')
    )
    port = fake_port()
    orchestrator, port_calls, _ = _orchestrator(ScriptedLoopModel(turns), port, tmp_path)
    events: list[AgentEvent] = []

    record = asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert record.run_id.startswith("run-")
    assert record.outcome == OUTCOME_ANSWERED
    # The grounding judge is the run's one aux call: the shared fleet
    # model-call budget counts it, the aux tally carries it separately.
    assert (record.steps, record.model_calls, record.aux_model_calls, record.tool_calls) == (3, 4, 1, 2)
    assert record.evidence_bytes > 0
    assert (record.prompt_tokens, record.completion_tokens) == (40, 20)
    assert record.wall_clock_seconds >= 0
    assert record.error is None
    assert record.abstention_reason is None
    assert record.as_dict().keys() == {
        "run_id",
        "outcome",
        "steps",
        "model_calls",
        "aux_model_calls",
        "tool_calls",
        "evidence_bytes",
        "prompt_tokens",
        "completion_tokens",
        "wall_clock_seconds",
        "error",
        "language",
        "preparation_status",
        "abstention_reason",
        "injection_findings",
        "contract_findings",
        "pipeline_id",
    }
    assert [event.kind.value for event in events][-1] == "run_finished"
    # The verdict lands before the terminal, and the governed run's verdict
    # is the tri-state projection: the judge completed grounded.
    verdict_event = events[-2]
    assert verdict_event.kind.value == "verdict"
    assert verdict_event.payload["grounding_status"] == "grounded"
    assert verdict_event.payload["is_grounded"] is True
    for event in events:
        assert event.run_id == record.run_id
        assert event.kind.value not in BFF_FRAME_NAMES


def test_the_usage_record_carries_the_contract_findings_the_monitor_counted(tmp_path):
    """The monitor is the source of every counter, so a contract finding
    counted on it reaches the run's usage record — the number a broken
    tool declaration is visible by (the ledger counts, this carries)."""
    orchestrator, _, _ = _orchestrator(ScriptedLoopModel(()), fake_port(), tmp_path)
    monitor = RunBudgetMonitor(run_budget(max_total_tokens=5000))
    monitor.record_contract_findings(2)

    record = orchestrator._record(
        "run-1",
        OUTCOME_ANSWERED,
        monitor,
        error=None,
        request=_request(),
        preparation_statuses=[],
        abstention_reasons=[],
    )

    assert record.contract_findings == 2
    assert record.as_dict()["contract_findings"] == 2


class _StreamingScripted(ScriptedLoopModel):
    """The scripted loop model with the adapter's streaming shape: every
    TEXT turn fires its content through ``on_delta`` in fragments (the
    judge's own raw-client call passes no ``on_delta`` and fires none)."""

    async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None, on_delta=None):
        if not self._turns:
            raise AssertionError("the scripted model ran out of turns")
        turn = self._turns.pop(0)
        if on_delta is not None and turn.content:
            for i in range(0, len(turn.content), 5):
                on_delta(turn.content[i : i + 5])
        return turn


def test_the_armed_run_streams_fragments_through_the_production_wiring(tmp_path):
    """The production assembly (armed by default): the loop model's text
    deltas reach the run's event stream as FRAGMENT content events — the
    orchestrator built the sink and rode both seams (the builder's
    on_delta and the governed run's stream_sink) with it. The judge's own
    call is a raw-client call: its JSON verdict never fires a delta."""

    turns = list(multihop_turns(judge_reply='{"verdict": "grounded"}'))
    answer = turns[-2].content
    orchestrator, _, _ = _orchestrator(_StreamingScripted(turns), fake_port(), tmp_path)
    events: list[AgentEvent] = []

    record = asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert record.outcome == OUTCOME_ANSWERED
    texts = [event.payload["text"] for event in events if event.kind.value == "text_message_content"]
    assert len(texts) > 1
    assert "".join(texts) == answer
    kinds = [event.kind.value for event in events]
    assert kinds.count("text_message_started") == 1
    assert kinds[kinds.index("verdict") - 1] == "text_message_finished"


def test_the_stream_off_config_takes_the_whole_text_seam(tmp_path):
    turns = list(multihop_turns(judge_reply='{"verdict": "grounded"}'))
    answer = turns[-2].content
    config = orchestrator_config(stream_deltas_enabled=False)
    orchestrator, _, _ = _orchestrator(ScriptedLoopModel(turns), fake_port(), tmp_path, config=config)
    events: list[AgentEvent] = []

    record = asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert record.outcome == OUTCOME_ANSWERED
    texts = [event.payload["text"] for event in events if event.kind.value == "text_message_content"]
    assert texts == [answer]


def test_the_held_stream_through_the_production_wiring_takes_todays_shape(tmp_path):
    """The held path's orchestrator twin (the governed-streaming suite
    pins it at the conftest seam; this is the production assembly): an
    insufficient-evidence run with the stream armed delivers the standard
    message as the ONE content event — zero draft characters streamed."""
    port = AgentFakePort(
        search_result=canned_search_result(outcome=OutcomeCode.INSUFFICIENT_EVIDENCE, hits=()),
        read_result=ReadSourceResult(outcome=OutcomeCode.INSUFFICIENT_EVIDENCE),
    )
    turns = list(multihop_turns(judge_reply='{"verdict": "grounded"}'))
    draft = turns[-2].content
    orchestrator, _, _ = _orchestrator(_StreamingScripted(turns), port, tmp_path)
    events: list[AgentEvent] = []

    record = asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert record.outcome == OUTCOME_ANSWERED
    texts = [event.payload["text"] for event in events if event.kind.value == "text_message_content"]
    assert texts == [INSUFFICIENCY_RESPONSE]
    assert not any(draft and draft in text for text in texts)


def test_an_insufficiency_through_the_governed_run_records_its_reason(tmp_path):
    """The agent-path counterpart of the noagent pipeline's sink recording:
    the search dispatch carries the run's sink, and the typed reason the
    port fires through it (no_documents_retrieved here) lands on the
    terminal usage record — the reason survives the executor boundary on
    the agent path instead of dying past the toolset call."""
    port = AgentFakePort(
        search_result=canned_search_result(hits=(), outcome=OutcomeCode.INSUFFICIENT_EVIDENCE),
        read_result=canned_read_result(),
        sink_reason="no_documents_retrieved",
    )
    orchestrator, _, _ = _orchestrator(
        ScriptedLoopModel(multihop_turns(judge_reply='{"verdict": "ungrounded"}')), port, tmp_path
    )

    record = asyncio.run(orchestrator.run(_request()))

    assert record.outcome == OUTCOME_ANSWERED
    assert record.abstention_reason == "no_documents_retrieved"
    assert port.search_calls[0]["abstention_sink"] is not None


def test_a_successful_retry_after_an_insufficient_hop_records_no_reason(tmp_path):
    """A multi-hop run that answers from later evidence carries no
    abstention reason: the toolset forwards only the latest dispatch's
    recording to the run, so the first hop's insufficiency cannot ride a
    record whose search succeeded — the config-B attribution semantics
    (a reason only while the insufficiency stands), not first-hop residue."""

    class TwoHopPort:
        """Search 1 insufficient (its sink fires), search 2 successful."""

        def __init__(self):
            self.search_calls: list[dict] = []

        async def search_knowledge(self, context, request, budget, abstention_sink=None):
            self.search_calls.append({"abstention_sink": abstention_sink})
            if len(self.search_calls) == 1 and abstention_sink is not None:
                abstention_sink("no_documents_retrieved")
                return canned_search_result(hits=(), outcome=OutcomeCode.INSUFFICIENT_EVIDENCE)
            return canned_search_result()

        async def read_source(self, context, request, budget):
            return canned_read_result()

    port = TwoHopPort()

    turns = (
        ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="search_knowledge", arguments={"query": "q1"}),)),
        ModelTurn(tool_calls=(ToolCallRequest(call_id="call-2", name="search_knowledge", arguments={"query": "q2"}),)),
        ModelTurn(content="the answer"),
        ModelTurn(content='{"verdict": "grounded"}'),
    )
    orchestrator, _, _ = _orchestrator(ScriptedLoopModel(turns), port, tmp_path)

    record = asyncio.run(orchestrator.run(_request()))

    assert record.outcome == OUTCOME_ANSWERED
    assert record.abstention_reason is None
    assert len(port.search_calls) == 2
    assert all(call["abstention_sink"] is not None for call in port.search_calls)


def test_the_executor_is_built_per_request_with_the_request_context_and_bearer(tmp_path):
    port = fake_port()
    script = multihop_turns(judge_reply='{"verdict": "grounded"}') * 2
    orchestrator, port_calls, _ = _orchestrator(ScriptedLoopModel(script), port, tmp_path)
    asyncio.run(orchestrator.run(_request(bearer="bearer-1", context=CONTEXT)))
    asyncio.run(orchestrator.run(_request(bearer="bearer-2", context=CONTEXT)))

    assert [call["bearer"] for call in port_calls] == ["bearer-1", "bearer-2"]
    assert all(call["context"] == CONTEXT for call in port_calls)
    assert len(port.search_calls) == 2  # both runs dispatched through the port


def test_the_registry_is_bound_to_the_request_context_and_the_operation_budget(tmp_path):
    port = fake_port()
    config = orchestrator_config(operation_budget=OperationBudget(timeout_ms=777, max_results=3, max_result_bytes=999))
    orchestrator, _, _ = _orchestrator(
        ScriptedLoopModel(multihop_turns(judge_reply='{"verdict": "grounded"}')), port, tmp_path, config=config
    )
    asyncio.run(orchestrator.run(_request()))

    assert port.search_calls[0]["budget"] == config.operation_budget
    assert port.search_calls[0]["context"] == CONTEXT


def test_the_system_prompt_reaches_the_model_call(tmp_path):
    model = ScriptedLoopModel((ModelTurn(content="done"),))
    orchestrator, _, _ = _orchestrator(
        model, None, tmp_path, config=orchestrator_config(system_prompt="the deployed prompt")
    )
    asyncio.run(orchestrator.run(_request()))
    assert model.requests[0]["messages"][0] == {"role": "system", "content": "the deployed prompt"}


# ---------------------------------------------------------------------
# Cancellation: the partial record is logged, the error propagates
# ---------------------------------------------------------------------


def test_a_cancellation_logs_the_partial_record_and_propagates_untouched(tmp_path, caplog):
    recorder: dict = {}
    orchestrator, _, lane = _orchestrator(HangingLoopModel(recorder), None, tmp_path / "lane.lock")

    async def scenario():
        async with orchestrator.admit():
            task = asyncio.ensure_future(orchestrator.run(_request()))
            while "started" not in recorder:
                await asyncio.sleep(0.01)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        # The released slot admits the successor.
        async with orchestrator.admit():
            pass

    with caplog.at_level("WARNING"):
        asyncio.run(scenario())

    assert recorder["cancelled_in_flight"] is True  # the cancellation reached the in-flight call
    partials = [record for record in caplog.records if "partial usage record" in record.getMessage()]
    assert len(partials) == 1
    logged = json.loads(partials[0].getMessage().split("record: ", 1)[1])
    assert logged["outcome"] == OUTCOME_CANCELLED
    assert (logged["steps"], logged["model_calls"]) == (1, 1)  # the monitor's honest partials


# ---------------------------------------------------------------------
# No fabricated answer on the exhausted path — through the orchestrator
# ---------------------------------------------------------------------


def test_an_exhausted_run_reports_budget_exhausted_with_no_answer_text(tmp_path):
    turns = multihop_turns(answer="the fabricated answer")
    orchestrator, _, _ = _orchestrator(
        ScriptedLoopModel(turns), None, tmp_path, config=orchestrator_config(max_model_calls=1)
    )
    events: list[AgentEvent] = []
    record = asyncio.run(orchestrator.run(_request(), sink=events.append))
    assert record.outcome == "budget_exhausted"
    assert record.model_calls == 1
    assert record.error is not None
    # No answer text — nothing to verify, so no verdict event exists.
    assert "verdict" not in [event.kind.value for event in events]


def test_an_answer_with_no_retrieval_verifies_unverified(tmp_path):
    """An answer produced with no retrieval at all is an insufficiency
    statement: nothing claimed, nothing to ground — ``unverified`` (the
    honest neutral), the judge skipped, no marking."""
    events: list[AgentEvent] = []
    orchestrator, _, _ = _orchestrator(ScriptedLoopModel((ModelTurn(content="I cannot find that."),)), None, tmp_path)

    record = asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert record.outcome == OUTCOME_ANSWERED
    verdict_event = events[-2]
    assert verdict_event.kind.value == "verdict"
    assert verdict_event.payload["grounding_status"] == VERDICT_UNVERIFIED
    assert verdict_event.payload["judge"] == {"ran": False, "outcome": "skipped", "verdict": None}
    assert verdict_event.payload["marking"] == {"required": False, "reason": None}
    assert verdict_event.payload["citations"] == []


# ---------------------------------------------------------------------
# A pre-loop build failure is an honest terminal, not a truncated stream
# ---------------------------------------------------------------------


def test_a_port_factory_failure_answers_the_honest_terminal(tmp_path):
    """A build failure before the loop's first dispatch (here: the port
    factory refusing an unassembled knob) reaches the caller as the
    defined terminal — the run_error event and the "error" usage record —
    so a started stream carries its terminal + record and never truncates."""
    events: list[AgentEvent] = []

    def broken_factory(bundle):
        raise ValueError("AGENT_DOCREPO_URL must be set for the port assembly (doc-repo base URL)")

    orchestrator = RequestOrchestrator(
        config=orchestrator_config(),
        lane=LocalLane(1),
        model_client=ScriptedLoopModel((ModelTurn(content="never reached"),)),
        tool_source_factory=broken_factory,
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
    )

    record = asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert record.outcome == OUTCOME_ERROR
    assert record.error is not None
    assert "AGENT_DOCREPO_URL" in record.error
    # The stream shape: every stream begins with run_started (the failure
    # path announces it — the loop never entered), then the terminal.
    assert [event.kind.value for event in events] == ["run_started", "run_error"]
    assert events[-1].payload["code"] == OUTCOME_ERROR
    assert record.as_dict()["steps"] == 0  # nothing ran; the record is the honest zero


# ---------------------------------------------------------------------
# The runtime plug-in point
# ---------------------------------------------------------------------


class _CustomRuntime:
    """A runtime of the suite's own, over the seam's port."""

    runtime_id = "custom-runtime-under-test"
    delivers_declared_output = False

    def __init__(self) -> None:
        self.calls = 0

    async def run(self, inputs):
        self.calls += 1
        return RunResult(
            outcome=OUTCOME_ANSWERED,
            final_text="the custom runtime's answer",
            steps=1,
            model_calls=1,
            aux_model_calls=0,
            tool_calls=0,
            evidence_bytes=0,
            wall_clock_seconds=0.01,
            prompt_tokens=10,
            completion_tokens=5,
        )


def test_a_runtime_factory_failure_answers_the_honest_terminal(tmp_path):
    """A wiring defect is a build failure like any other.

    The runtime factory raised before the run started: the caller gets the
    honest terminal — the run_error event and the "error" usage record —
    and never an exception past a stream that already started (which would
    truncate it and leave the run with no outcome at all).
    """
    events: list[AgentEvent] = []

    def broken_factory():
        raise RuntimeError("the runtime factory is not wired")

    orchestrator = RequestOrchestrator(
        config=orchestrator_config(),
        lane=LocalLane(1),
        model_client=ScriptedLoopModel((ModelTurn(content="never reached"),)),
        tool_source_factory=document_source_factory(lambda context, bearer: fake_port()),
        runtime_factory=broken_factory,
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
    )

    record = asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert record.outcome == OUTCOME_ERROR
    assert "the runtime factory is not wired" in record.error
    assert [event.kind.value for event in events] == ["run_started", "run_error"]
    # The start event carries a record of the usual shape — the degraded
    # one: a record's shape never varies, not even for a run that never
    # started.
    start_payload = events[0].payload
    assert start_payload["execution_versions"]["runtime"]["id"] == RUNTIME_UNRESOLVED
    assert set(start_payload["execution_versions"]) == {
        "implementation",
        "model",
        "prompt",
        "configuration",
        "runtime",
    }


def test_a_runtime_that_does_not_satisfy_the_port_is_refused_with_the_honest_terminal(tmp_path):
    """The port is ENFORCED, not just declared.

    A runtime without the port's members is refused before it is driven:
    the refusal reaches the caller as the honest terminal, not as an
    AttributeError from the middle of a run.
    """
    events: list[AgentEvent] = []

    class _NotARuntime:
        async def run(self, inputs):  # no runtime_id — not the port
            raise AssertionError("it must never be driven")

    orchestrator = RequestOrchestrator(
        config=orchestrator_config(),
        lane=LocalLane(1),
        model_client=ScriptedLoopModel((ModelTurn(content="never reached"),)),
        tool_source_factory=document_source_factory(lambda context, bearer: fake_port()),
        runtime_factory=lambda: _NotARuntime(),
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
    )

    record = asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert record.outcome == OUTCOME_ERROR
    assert "does not satisfy the runtime port" in record.error
    assert [event.kind.value for event in events] == ["run_started", "run_error"]


def test_a_custom_runtime_is_driven_and_named_in_the_execution_version_record(tmp_path):
    """The seam's plug-in point: a second runtime inherits the whole seam.

    The custom runtime is driven by the core (it sees the run's inputs),
    and its id rides the execution-version record — so a run is
    attributable to the runtime that served it.
    """
    events: list[AgentEvent] = []
    runtime = _CustomRuntime()
    orchestrator = RequestOrchestrator(
        config=orchestrator_config(),
        lane=LocalLane(1),
        model_client=ScriptedLoopModel((ModelTurn(content="never reached"),)),
        tool_source_factory=document_source_factory(lambda context, bearer: fake_port()),
        runtime_factory=lambda: runtime,
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
    )

    record = asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert runtime.calls == 1
    assert record.outcome == OUTCOME_ANSWERED
    assert events[0].payload["execution_versions"]["runtime"]["id"] == "custom-runtime-under-test"


# ---------------------------------------------------------------------
# The plan: resolution, the build-failure path, the record's pipeline_id
# ---------------------------------------------------------------------


def test_unknown_plan_takes_the_build_failure_path(tmp_path):
    async def _scenario():
        events: list[AgentEvent] = []
        orchestrator, _, _ = _orchestrator(ScriptedLoopModel(multihop_turns()), fake_port(), tmp_path)
        record = await orchestrator.run(_request(plan="no_such_plan"), sink=events.append)
        assert record.outcome == OUTCOME_ERROR
        assert "no_such_plan" in record.error
        kinds = [event.kind.value for event in events]
        assert kinds[0] == "run_started"
        assert kinds[-1] == "run_error"
        assert record.as_dict()["pipeline_id"] == "no_such_plan"

    asyncio.run(_scenario())


def test_the_record_carries_pipeline_id_and_simple_runs_carry_none(tmp_path):
    async def _scenario():
        events: list[AgentEvent] = []
        orchestrator, _, _ = _orchestrator(
            ScriptedLoopModel(multihop_turns(judge_reply='{"verdict": "grounded"}')), fake_port(), tmp_path
        )
        record = await orchestrator.run(_request(plan=None), sink=events.append)
        assert record.outcome == OUTCOME_ANSWERED
        assert record.as_dict()["pipeline_id"] is None

    asyncio.run(_scenario())


def test_a_pipeline_that_cannot_fit_the_segment_budget_fails_at_build_naming_the_knobs(tmp_path):
    """ADR agentic-006 §6 from the deployment side: the declared step-cap
    sums must fit the knob-sized segment. extended_research declares 24
    calls (1 plan + 22 fan-out + 1 synthesize — the fan-out's cap covers
    the measured worst branch shape and the aux translation legs); a 6/6
    posture refuses HERE (the knobs named, the minimums named) — never
    mid-run as an opaque budget_exhausted cascade."""

    async def _scenario():
        events: list[AgentEvent] = []
        tiny = OrchestratorConfig.load(_full_env(AGENT_RUN_MAX_MODEL_CALLS="6", AGENT_RUN_MAX_STEPS="6"))
        orchestrator, _, _ = _orchestrator(ScriptedLoopModel(multihop_turns()), fake_port(), tmp_path, config=tiny)
        record = await orchestrator.run(_request(plan="extended_research"), sink=events.append)
        assert record.outcome == OUTCOME_ERROR
        assert "AGENT_RUN_MAX_MODEL_CALLS=6" in record.error
        assert "AGENT_RUN_MAX_STEPS=6" in record.error
        assert ">= 24 calls" in record.error
        kinds = [event.kind.value for event in events]
        assert kinds[0] == "run_started"
        assert kinds[-1] == "run_error"

    asyncio.run(_scenario())


def test_a_pipeline_that_fits_the_segment_budget_runs(tmp_path):
    async def _scenario():
        events: list[AgentEvent] = []
        big = OrchestratorConfig.load(
            _full_env(AGENT_RUN_MAX_MODEL_CALLS="40", AGENT_RUN_MAX_STEPS="60", AGENT_RUN_MAX_TOOL_CALLS="32")
        )
        orchestrator, _, _ = _orchestrator(
            ScriptedLoopModel(multihop_turns(judge_reply='{"verdict": "grounded"}')), fake_port(), tmp_path, config=big
        )
        _ = events  # the sink stays wired: the run's events, whatever the terminal
        record = await orchestrator.run(_request(plan="extended_research"), sink=events.append)
        # THIS check's contract: the budget fit passes — the run may still
        # fail later (this fixture wires no web_search, and the eager
        # scoping honestly refuses THAT at build), but the failure must
        # not be the segment-budget one.
        assert "does not fit this deployment's segment budget" not in (record.error or "")
        assert "AGENT_RUN_MAX_MODEL_CALLS=20" not in (record.error or "")

    asyncio.run(_scenario())


def test_a_pipeline_that_cannot_fit_the_tool_axis_fails_naming_that_knob(tmp_path):
    """The fit check covers ALL three axes (the r2 review: the fan-out
    multiplies tool demand; a knob sized for the simple run exhausts the
    branches mid-run — the exact opaque cascade the check exists to
    prevent)."""

    async def _scenario():
        events: list[AgentEvent] = []
        tiny_tools = OrchestratorConfig.load(
            _full_env(AGENT_RUN_MAX_MODEL_CALLS="40", AGENT_RUN_MAX_STEPS="60", AGENT_RUN_MAX_TOOL_CALLS="4")
        )
        orchestrator, _, _ = _orchestrator(
            ScriptedLoopModel(multihop_turns()), fake_port(), tmp_path, config=tiny_tools
        )
        record = await orchestrator.run(_request(plan="extended_research"), sink=events.append)
        assert record.outcome == OUTCOME_ERROR
        assert "AGENT_RUN_MAX_TOOL_CALLS" in record.error
        assert "16 tools" in record.error

    asyncio.run(_scenario())


# ---------------------------------------------------------------------
# The pause: the CORE emits the pair, the run never ends run_error
# ---------------------------------------------------------------------


def _last_pause_payload(events):
    return next(event.payload for event in events if event.kind.value == "pause_requested")


def test_the_full_pause_path_ends_with_run_paused_never_run_error(tmp_path):
    """ADR agentic-006 §3 + ADR-017 D3: the FULL path — dispatcher
    interception, paused loop outcome, governance recognition, the
    orchestrator's STORE-then-EMIT handoff — ends the stream
    pause_requested then run_paused (terminal), never run_error after it;
    the payload carries the pause_id and the display-safe fields ONLY (no
    continuation key rides the event), and the STORE holds the record the
    resume will load by that pause_id."""
    model = ScriptedLoopModel(
        (ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="search_knowledge", arguments={"query": "q"}),)),)
    )
    store = FakePauseStore()
    orchestrator, _, _ = _orchestrator(
        model, fake_port(), tmp_path, approval={"search_knowledge": None}, pause_store=store
    )
    events: list[AgentEvent] = []

    record = asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert record.outcome == OUTCOME_PAUSED
    assert record.error is None
    kinds = [event.kind.value for event in events]
    assert kinds.count("pause_requested") == 1
    assert kinds.index("pause_requested") < kinds.index("run_paused")
    assert kinds[-1] == "run_paused"
    assert "run_error" not in kinds
    payload = _last_pause_payload(events)
    assert payload["kind"] == "approval"
    assert payload["pause_id"]
    # D3: the blob rides NO event — the payload names the pause and the
    # display-safe scalars, nothing else.
    assert "continuation" not in payload
    # The display-safe lifetime scalars ride the payload TOP-LEVEL,
    # beside pause_id/kind: minted_at is the mint's clock and lifetime_s
    # the fixture's TTL knob (the 86400 _full_env default this file pins
    # on the config test).
    assert payload["minted_at"] > 0
    assert payload["lifetime_s"] == 86400
    # No risk fact is wired for this fixture's tool: the item carries NO
    # risk key — no claim beats a wrong claim (the declared-risk display
    # is pinned by test_the_minted_item_displays_the_registration_risk).
    assert payload["items"] == [
        {
            "tool": "search_knowledge",
            "label": "search_knowledge",
            "argument_summary": '{"query": "q"}',
        }
    ]
    # The STORE holds the record the payload names — saved under the
    # emitted pause_id, bound to the caller's derived identity, carrying
    # the mint nonce the consume is keyed by and the TTL bound the erasure
    # reads. The blob parses (the double stores the serialized plaintext;
    # the ADAPTER's encryption is pinned in test_adapters_pause).
    assert store.save_calls == [payload["pause_id"]]
    saved = store.rows[payload["pause_id"]]
    assert saved.user_binding == CALLER_IDENTITY
    assert re.fullmatch(r"[0-9a-f]{32}", saved.nonce)
    assert saved.minted_at == payload["minted_at"]
    assert saved.lifetime_s == payload["lifetime_s"]
    assert saved.expires_at == saved.minted_at + saved.lifetime_s + PAUSE_RECORD_GRACE_S
    continuation = parse_continuation(saved.blob)
    assert continuation is not None
    assert continuation.pipeline == "simple"
    assert continuation.step_index == 0
    assert continuation.lifetime_s == 86400
    assert [call.tool for call in continuation.pending_calls] == ["search_knowledge"]
    # The mint derives the carried key from the turn, the call and ITS
    # nonce — the exact value is pinned at the derivation
    # (test_continuation) and across mints (the test below); here the
    # carried form is what the resume dispatches.
    assert re.fullmatch(r"[0-9a-f]{32}", continuation.pending_calls[0].idempotency_key)


def test_the_minted_item_displays_the_registration_risk(tmp_path):
    """The display item's risk is the REGISTRATION's risk fact, not a
    hardcoded "write": search_knowledge is an approval-marked READ (the
    loader's pinned legal shape), so its item carries "read" — a display
    that always said "write" would misstate every approved read. The risk
    rides the catalog → binding → the host's approval wiring → the mint;
    a mint with no risk fact for the paused tool omits the key (no claim
    beats a wrong claim)."""
    model = ScriptedLoopModel(
        (ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="search_knowledge", arguments={"query": "q"}),)),)
    )
    orchestrator, _, _ = _orchestrator(
        model,
        fake_port(),
        tmp_path,
        approval={"search_knowledge": "read"},
    )
    events: list[AgentEvent] = []

    record = asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert record.outcome == OUTCOME_PAUSED
    payload = _last_pause_payload(events)
    assert payload["items"] == [
        {
            "tool": "search_knowledge",
            "label": "search_knowledge",
            "argument_summary": '{"query": "q"}',
            "risk": "read",
        }
    ]


class _MultiCallPauseRuntime:
    """The fake runtime for the multi-call pause pins: it pauses with TWO
    pending calls over two different tools (the latent shape no shipped
    producer emits yet — the continuation supports it, so the mint path
    must)."""

    runtime_id = "multi-call-pause-fake"
    delivers_declared_output = False

    async def run(self, _inputs) -> RunResult:
        return RunResult(
            outcome=OUTCOME_PAUSED,
            final_text=None,
            steps=1,
            model_calls=0,
            aux_model_calls=0,
            tool_calls=0,
            evidence_bytes=0,
            wall_clock_seconds=0.0,
            prompt_tokens=None,
            completion_tokens=None,
            pending_calls=(("lookup_slot", {"slot": "a"}), ("book_slot", {"slot": "b"})),
            paused=PauseTrigger(name="lookup_slot", arguments={"slot": "a"}, kind="approval"),
        )


def test_a_multi_call_pause_mints_each_pending_call_its_own_declared_risk(tmp_path):
    """#2308: the mint call site reads EACH pending call's declared risk
    off the run's registry. A multi-call pause over two different tools
    used to stamp the FIRST tool's risk on every call (one trigger record,
    one ``risk_of`` read) — a read-declared lookup followed by a
    write-declared booking would display risk "read" on the booking, the
    wrong claim the pause module refuses to make. MUTATION GATE: a mint
    call site that reads ONE tool's risk (or drops the per-call read)
    reds THIS pin."""
    events: list[AgentEvent] = []

    def two_tool_source_factory(_bundle):
        async def execute(_arguments):
            return {}

        return (
            (
                ToolDefinition(
                    name="lookup_slot", description="read one slot", parameters={"type": "object"}, kind="fact"
                ),
                execute,
            ),
            (
                ToolDefinition(
                    name="book_slot", description="book one slot", parameters={"type": "object"}, kind="write"
                ),
                execute,
            ),
        )

    orchestrator = RequestOrchestrator(
        config=orchestrator_config(),
        lane=LocalLane(1),
        model_client=ScriptedLoopModel(()),
        tool_source_factory=two_tool_source_factory,
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
        runtime_factory=_MultiCallPauseRuntime,
        approval={"lookup_slot": "read", "book_slot": "write"},
        pause_store=FakePauseStore(),
    )

    record = asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert record.outcome == OUTCOME_PAUSED
    payload = _last_pause_payload(events)
    [lookup_item, book_item] = payload["items"]
    assert lookup_item["tool"] == "lookup_slot"
    assert lookup_item["risk"] == "read"
    assert book_item["tool"] == "book_slot"
    assert book_item["risk"] == "write"


def test_two_pauses_over_identical_turns_derive_different_keys(tmp_path):
    """The idempotency key carries the mint's nonce: two pauses over the
    SAME (user, question, tool, arguments) derive DIFFERENT keys — the
    pause arguments are the constant template plus the same question
    text, so without the nonce a conforming server would replay the FIRST
    booking for the second run and answer booked:true silently. A
    derivation that drops the nonce reds THIS pin. The carried key still
    round-trips (the resume pins hold)."""
    keys = set()
    book_turn = ModelTurn(
        tool_calls=(ToolCallRequest(call_id="call-1", name="search_knowledge", arguments={"query": "q"}),)
    )
    for lane_name in ("lane-nonce-a", "lane-nonce-b"):
        model = ScriptedLoopModel((book_turn,))
        store = FakePauseStore()
        orchestrator, _, _ = _orchestrator(
            model, fake_port(), tmp_path / lane_name, approval={"search_knowledge": None}, pause_store=store
        )
        events: list[AgentEvent] = []
        record = asyncio.run(orchestrator.run(_request(), sink=events.append))
        assert record.outcome == OUTCOME_PAUSED
        saved = store.rows[_last_pause_payload(events)["pause_id"]]
        continuation = parse_continuation(saved.blob)
        keys.add(continuation.pending_calls[0].idempotency_key)
    assert len(keys) == 2


def test_the_mint_saves_the_record_before_the_emission(tmp_path):
    """ADR-017 D3's ordering: an ANNOUNCED pause must be resumable, so the
    store record is committed before the event pair rides the emitter — a
    mint that emits first and saves second could announce a pause whose
    record never landed. The call log orders the two writes."""
    model = ScriptedLoopModel(
        (ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="search_knowledge", arguments={"query": "q"}),)),)
    )
    store = FakePauseStore()
    call_log: list[str] = []
    original_save = store.save

    async def logging_save(record):
        await original_save(record)
        call_log.append("saved")

    store.save = logging_save

    def logging_sink(event):
        if event.kind.value == "pause_requested":
            call_log.append("emitted")
        events.append(event)

    events: list[AgentEvent] = []
    orchestrator, _, _ = _orchestrator(
        model, fake_port(), tmp_path, approval={"search_knowledge": None}, pause_store=store
    )

    record = asyncio.run(orchestrator.run(_request(), sink=logging_sink))

    assert record.outcome == OUTCOME_PAUSED
    assert call_log == ["saved", "emitted"]


def test_a_pause_store_write_failure_refuses_the_pause_and_records_the_cost(tmp_path):
    """The store refused the record: the pause is refused (an announced
    pause nobody can resume is the one outcome worse than no pause), the
    failure propagates, no terminal is fabricated — and the run's usage
    record is REGISTERED, so the cost of the run that got that far is not
    invisible."""
    model = ScriptedLoopModel(
        (ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="search_knowledge", arguments={"query": "q"}),)),)
    )
    store = FakePauseStore()
    store.fail_save = True
    orchestrator, _, _ = _orchestrator(
        model, fake_port(), tmp_path, approval={"search_knowledge": None}, pause_store=store
    )
    events: list[AgentEvent] = []

    with pytest.raises(PauseUnavailable):
        asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert not any(event.kind.value == "pause_requested" for event in events)
    run_id = next((e.run_id for e in events if e.run_id), None)
    saved_record = orchestrator.take_usage_record(run_id) if run_id else None
    assert saved_record is not None, "the store failure registered no usage record — the run's cost vanished"
    assert saved_record.outcome == "error"
    assert "the pause handoff failed" in (saved_record.error or "")


def test_an_unset_pause_secret_refuses_the_mint_naming_the_knob(tmp_path):
    """The pause secret is the deployment's fail-closed knob: an EMPTY
    AGENT_PAUSE_SECRET leaves the pause path UNREADABLE (the adapter
    could not encrypt the record at rest, and a resume could not
    decrypt it), so the orchestrator's mint REFUSES — the honest error
    names the knob — instead of storing a record no resume can ever
    load. A mint that stores under an empty secret reds THIS pin."""
    model = ScriptedLoopModel(
        (ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="search_knowledge", arguments={"query": "q"}),)),)
    )
    orchestrator, _, _ = _orchestrator(
        model,
        fake_port(),
        tmp_path,
        config=replace(orchestrator_config(), pause_secret=""),
        approval={"search_knowledge": None},
    )
    events: list[AgentEvent] = []

    with pytest.raises(RuntimeError) as refused:
        asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert "AGENT_PAUSE_SECRET" in str(refused.value)
    assert not any(event.kind.value == "pause_requested" for event in events)


def test_an_unset_pause_secret_still_records_the_runs_cost(tmp_path):
    """The refusal is fail-closed and must not fabricate a terminal event —
    but the run's COST is real, and a run that ends with no usage record is
    a run the counter-metrics never see (the CM-1 cost surface). The
    refusal therefore REGISTERS the run's usage record: the outcome is an
    error, the counters are the monitor's, and the error text names the
    knob."""
    model = ScriptedLoopModel(
        (ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="search_knowledge", arguments={"query": "q"}),)),)
    )
    orchestrator, _, _ = _orchestrator(
        model,
        fake_port(),
        tmp_path,
        config=replace(orchestrator_config(), pause_secret=""),
        approval={"search_knowledge": None},
    )
    events: list[AgentEvent] = []

    with pytest.raises(RuntimeError) as refused:
        asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert "AGENT_PAUSE_SECRET" in str(refused.value)
    run_id = next((e.run_id for e in events if e.run_id), None)
    record = orchestrator.take_usage_record(run_id) if run_id else None
    assert record is not None, "the refusal registered no usage record — the run's cost vanished"
    assert record.outcome == "error"
    assert "AGENT_PAUSE_SECRET" in (record.error or "")
    assert record.model_calls >= 1


def test_a_sink_that_refuses_the_pause_pair_still_records_the_runs_cost(tmp_path):
    """The sink refused the pause pair: the failure propagates and NO
    terminal event is fabricated (ADR agentic-006 §3 — a sink that refuses
    the pair must never re-announce the handshake) — but the run's usage
    record is registered, so the cost of the run that got that far is not
    invisible."""
    model = ScriptedLoopModel(
        (ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="search_knowledge", arguments={"query": "q"}),)),)
    )
    orchestrator, _, _ = _orchestrator(
        model,
        fake_port(),
        tmp_path,
        config=replace(orchestrator_config(), pause_secret=PAUSE_SECRET),
        approval={"search_knowledge": None},
    )
    events: list[AgentEvent] = []

    def refusing_sink(event):
        if event.kind.value == "pause_requested":
            raise ValueError("the sink refuses the pause pair")
        events.append(event)

    with pytest.raises(ValueError):
        asyncio.run(orchestrator.run(_request(), sink=refusing_sink))

    run_id = next((e.run_id for e in events if e.run_id), None)
    record = orchestrator.take_usage_record(run_id) if run_id else None
    assert record is not None, "the sink failure registered no usage record — the run's cost vanished"
    assert record.outcome == "error"
    assert "the sink refuses the pause pair" in (record.error or "")


def test_a_cancelled_run_leaves_no_usage_record_behind(tmp_path):
    """A cancelled run's record is never taken: the cancellation raises
    ``CancelledError``, which is not an ``Exception``, so the seam's
    failure path never runs. A registry that stored EVERY record would
    therefore keep one entry per cancelled run — unbounded on the
    process-lifetime orchestrator. Only the refusal paths register (they
    have no return value to carry the record)."""
    recorder: dict = {}
    orchestrator, _, lane = _orchestrator(HangingLoopModel(recorder), None, tmp_path / "lane.lock")
    events: list[AgentEvent] = []

    async def scenario():
        async with orchestrator.admit():
            task = asyncio.ensure_future(orchestrator.run(_request(), sink=events.append))
            while "started" not in recorder:
                await asyncio.sleep(0.01)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

    asyncio.run(scenario())
    run_id = next((e.run_id for e in events if e.run_id), None)
    assert run_id is not None, "the cancelled run streamed no event carrying its run id"
    assert orchestrator.take_usage_record(run_id) is None, "the cancelled run left its record behind"


def test_a_refused_runs_record_is_taken_once_and_only_once(tmp_path):
    """One run, one take: the take REMOVES the entry, so the registry
    cannot accumulate a second copy of the same run's cost."""
    model = ScriptedLoopModel(
        (ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="search_knowledge", arguments={"query": "q"}),)),)
    )
    orchestrator, _, _ = _orchestrator(
        model,
        fake_port(),
        tmp_path,
        config=replace(orchestrator_config(), pause_secret=""),
        approval={"search_knowledge": None},
    )
    events: list[AgentEvent] = []

    with pytest.raises(RuntimeError):
        asyncio.run(orchestrator.run(_request(), sink=events.append))

    run_id = next((e.run_id for e in events if e.run_id), None)
    assert run_id is not None
    assert orchestrator.take_usage_record(run_id) is not None
    assert orchestrator.take_usage_record(run_id) is None, "the take did not remove the entry"


def test_an_unset_pause_secret_refuses_the_resume_as_one_more_ordered_refusal(tmp_path):
    """The resume under an empty AGENT_PAUSE_SECRET is one more ordered
    refusal (the at-rest key is missing — the record could not be read
    honestly), and nothing dispatches (a resume that validated against an
    empty secret reds THIS pin). The CLIENT-facing text is generic: the
    refusal body reaches the end user's chat UI, so the message never
    names the deployment knob. The operator detail rides the refusal's
    server_detail, which the gate logs (pinned below)."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator, adapter = _resume_orchestrator(
        model, tmp_path, config=replace(orchestrator_config(), pause_secret=""), pause_store=store
    )
    pause_id = stored_pause(store)

    with pytest.raises(ResumeRefused) as refused:
        _gate(orchestrator, pause_id)

    assert refused.value.status == 422
    assert "AGENT_PAUSE_SECRET" not in str(refused.value)
    assert "pause path is not served" in str(refused.value)
    assert adapter.calls == []
    assert pause_id not in store.consumed


def test_the_pre_stream_gate_answers_the_generic_text_and_logs_the_knob(tmp_path, caplog):
    """The gate's refusal text IS the body the BFF relays: it must carry
    the generic client text only — the knob name travels to the SERVER
    log, never in the answer (issue #2418: the same message reads in the
    chat UI). A gate that raises with the knob name in its client text
    reds THIS pin."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator, _ = _resume_orchestrator(
        model, tmp_path, config=replace(orchestrator_config(), pause_secret=""), pause_store=store
    )
    pause_id = stored_pause(store)
    request = _resume(pause_id, [{"call_index": 0, "approve": True}])

    with caplog.at_level(logging.WARNING), pytest.raises(ResumeRefused) as refused:
        asyncio.run(orchestrator.resume_segment(request))

    assert "AGENT_PAUSE_SECRET" not in str(refused.value)
    assert "pause path is not served" in str(refused.value)
    assert any("AGENT_PAUSE_SECRET" in record.message for record in caplog.records)


def test_a_failing_sink_mid_pair_fabricates_no_second_handshake(tmp_path):
    """r1: the pause pair's mint/emit sits OUTSIDE the build-failure guard
    — a sink that raises on the pair's second emission never reaches the
    handler that announces run_started + run_error, so the recorded
    stream keeps its ONE handshake and does not end run_error after the
    pause (a duplicated handshake would overwrite the BFF's started_at; a
    trailing run_error would fabricate a failure terminal for a paused
    segment). The plumbing failure propagates instead — the caller sees
    the sink's raise."""
    model = ScriptedLoopModel(
        (ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="search_knowledge", arguments={"query": "q"}),)),)
    )
    orchestrator, _, _ = _orchestrator(model, fake_port(), tmp_path, approval={"search_knowledge": None})

    class SinkBrokenOnRunPaused:
        """Records every event; refuses the pair's terminal emission."""

        def __init__(self):
            self.events: list[AgentEvent] = []

        def __call__(self, event):
            if event.kind.value == "run_paused":
                raise ValueError("the sink refuses the pause terminal")
            self.events.append(event)

    sink = SinkBrokenOnRunPaused()
    with pytest.raises(ValueError):
        asyncio.run(orchestrator.run(_request(), sink=sink))
    kinds = [e.kind.value for e in sink.events]
    assert kinds == ["run_started", "pause_requested"]  # ONE handshake, the pair's first half, nothing fabricated


def test_the_pause_ttl_reads_with_the_tolerant_default():
    """AGENT_PAUSE_TTL rides the orchestrator config like the turns bounds:
    absent = the shipped default (24 h), a read below 1 falls back to it —
    the value is carried at mint, so the knob feeds lifetime_s only."""
    assert OrchestratorConfig.load(env=_full_env()).pause_ttl_s == 86400
    assert OrchestratorConfig.load(env=_full_env(AGENT_PAUSE_TTL="3600")).pause_ttl_s == 3600
    assert OrchestratorConfig.load(env=_full_env(AGENT_PAUSE_TTL="0")).pause_ttl_s == 86400


# ---------------------------------------------------------------------
# The resume: the ordered refusals, each naming its cause
# ---------------------------------------------------------------------


class RecordingResumeAdapter:
    """The MCP adapter double for the resume pins: recorded calls WITH
    their meta, a canned payload."""

    def __init__(self):
        self.calls: list[dict] = []

    async def call(self, tool_name, arguments, timeout, *, meta=None):
        self.calls.append({"tool": tool_name, "arguments": arguments, "timeout": timeout, "meta": meta})
        return {"ok": True}


def _resume_orchestrator(model, tmp_path, adapter=None, *, config=None, pause_store=None):
    """The orchestrator over an MCP source whose binding requires approval —
    the resumed registry's approval set is genuinely carried. Returns the
    orchestrator and the recording adapter. ``pause_store`` is the test's
    FakePauseStore — every resume test passes one (the gate loads the
    record from it)."""
    used = adapter if adapter is not None else RecordingResumeAdapter()
    store = pause_store if pause_store is not None else FakePauseStore()

    def tool_source_factory(bundle):
        binding = McpToolBinding(
            definition=ToolDefinition(
                name="book_slot",
                description="the served description",
                parameters={"type": "object"},
                kind="fact",  # the shipped catalog's declaration — the discharge depends on it
            ),
            tool="book_slot",
            adapter=used,
            requires_approval=True,
        )
        # The host's build shape (partial(from_bundle, <factory>), the
        # bundle at call): the bundle's idempotency keys reach the source
        # through THIS construction home, never a side door.
        build = partial(McpToolSource.from_bundle, lambda: (binding,))
        return build(bundle).tools(bundle.context, bundle.bearer)

    built = RequestOrchestrator(
        config=config if config is not None else orchestrator_config(),
        lane=LocalLane(1),
        model_client=model,
        tool_source_factory=tool_source_factory,
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
        approval={"book_slot": None},
        pause_store=store,
    )
    return built, used


def _resume(pause_id, decisions):
    return AgentRunRequest(
        question="book the slot",
        deadline_ms=5000,
        context=CONTEXT,
        caller_identity=CALLER_IDENTITY,
        resume=ResumeBody(pause_id=pause_id, decisions=tuple(PauseDecision(**decision) for decision in decisions)),
    )


def _gate(orchestrator, pause_id, decisions=None):
    """Run the pre-stream gate: the VALIDATED segment, or the raised
    refusal — the run surface's exact call (ADR-017 D3)."""
    if decisions is None:
        decisions = [{"call_index": 0, "approve": True}]
    return asyncio.run(orchestrator.resume_segment(_resume(pause_id, list(decisions))))


def test_an_expired_pause_is_refused_410_naming_the_lifetime(tmp_path):
    """The expiry is judged ONCE, on the RECORD's numbers, by the agent
    (ADR-017 D3: one clock, one evaluation — the BFF's re-derivation is
    gone with the blob). An expired pause answers **410** naming the
    minted lifetime, before any dispatch."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator, adapter = _resume_orchestrator(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store, minted_at=time.time() - 4000)

    with pytest.raises(ResumeRefused) as refused:
        _gate(orchestrator, pause_id)

    assert refused.value.status == 410
    assert "3600" in str(refused.value)  # the minted lifetime is named
    assert "expired" in str(refused.value)
    assert adapter.calls == []
    assert pause_id not in store.consumed  # a refusal consumes nothing


def test_an_unknown_pause_id_is_refused_404(tmp_path):
    """A pause_id that names no record (never minted, or swept past the
    grace) answers **404** — the store's absence is the answer, and it
    consumes nothing."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator, adapter = _resume_orchestrator(model, tmp_path, pause_store=store)

    with pytest.raises(ResumeRefused) as refused:
        _gate(orchestrator, "p" * 32)

    assert refused.value.status == 404
    assert adapter.calls == []


def test_a_consumed_pause_is_refused_409(tmp_path):
    """Single-use is the record's own fact (ADR-017 D3): a consumed
    record answers **409** — the exact body the clients already pin — and
    the second consume attempts nothing."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator, adapter = _resume_orchestrator(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store)
    store.consumed.add(pause_id)

    with pytest.raises(ResumeRefused) as refused:
        _gate(orchestrator, pause_id)

    assert refused.value.status == 409
    assert "already decided" in str(refused.value)
    assert adapter.calls == []


def test_the_consume_race_loser_is_refused_409(tmp_path):
    """Two concurrent resumes on one live record: the conditional consume
    decides — the loser's write matches nothing and answers **409**, the
    same single-use answer the read path gives. A gate that consumed
    twice (or refused on the read but consumed anyway) reds THIS pin."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator, adapter = _resume_orchestrator(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store)
    store.lose_consume = True  # the record is live, the nonce is right, the write loses

    with pytest.raises(ResumeRefused) as refused:
        _gate(orchestrator, pause_id)

    assert refused.value.status == 409
    assert adapter.calls == []


def test_a_foreign_binding_is_refused_naming_the_caller(tmp_path, caplog):
    """The record's user binding is minted from the VALIDATED bearer's
    iss#sub at pause time (D3); the gate compares it against the caller's
    own derived composite — never a body field. A mismatch refuses 422:
    the CLIENT text is generic (no identity travels the wire — the
    pre-existing finding), the identities live in server_detail and the
    operator log."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator, adapter = _resume_orchestrator(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store, user_id="u-owner")

    with caplog.at_level(logging.WARNING, logger="agent.orchestrator"), pytest.raises(ResumeRefused) as refused:
        _gate(orchestrator, pause_id)

    assert refused.value.status == 422
    assert str(refused.value) == "this pause is bound to another caller: refusing the resume"
    assert "u-owner" in refused.value.server_detail
    assert CALLER_IDENTITY in refused.value.server_detail
    assert any("u-owner" in record.getMessage() for record in caplog.records)
    assert adapter.calls == []
    assert pause_id not in store.consumed


def test_a_resume_into_a_different_plan_is_refused_naming_both(tmp_path):
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator, adapter = _resume_orchestrator(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store, pipeline="errand")

    with pytest.raises(ResumeRefused) as refused:
        _gate(orchestrator, pause_id)

    assert refused.value.status == 422
    assert "errand" in str(refused.value)
    assert "simple" in str(refused.value)  # the request names no plan: "simple" is what it binds to
    assert adapter.calls == []


def test_a_decision_count_mismatch_is_refused_naming_the_indices(tmp_path):
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator, adapter = _resume_orchestrator(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store)

    with pytest.raises(ResumeRefused) as refused:
        _gate(orchestrator, pause_id, decisions=[])

    assert refused.value.status == 422
    assert "[0]" in str(refused.value)  # the pending calls' indices are named
    assert adapter.calls == []
    assert pause_id not in store.consumed


def test_a_duplicated_decision_is_refused_naming_the_indices(tmp_path):
    """TWO pending calls, decisions [0, 0]: the COUNT matches, so a
    len-only coverage check would wave it through and execute call 1
    twice — only the index-SET semantics refuse it. The count side has
    its own pin (the mismatch test below)."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator, _ = _resume_orchestrator(model, tmp_path, pause_store=store)
    pause_id = stored_pause(
        store, pending_calls=(("book_slot", {"slot_id": "s9"}), ("cancel_slot", {"appointment_id": "apt-1"}))
    )

    with pytest.raises(ResumeRefused) as refused:
        _gate(
            orchestrator,
            pause_id,
            decisions=[{"call_index": 0, "approve": True}, {"call_index": 0, "approve": True}],
        )

    assert refused.value.status == 422
    assert "[0, 0]" in str(refused.value)


def test_an_option_outside_the_set_is_refused_naming_the_options(tmp_path):
    """An input decision naming a value outside the declared options is a
    refusal — the option set is named, and the value never reaches the
    tool's arguments."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator, adapter = _resume_orchestrator(model, tmp_path, pause_store=store)
    input_call = PendingCall(
        tool="book_slot",
        arguments={"slot_id": "{slot}", "patient_name": "the patient"},
        kind="input",
        label="book_slot",
        argument_summary='{"slot_id": "{slot}"}',
        risk="write",
        idempotency_key="k" * 32,
        options=("s1", "s2"),
        template_slot="slot_id",
    )
    pause_id = stored_pause(store)
    saved = store.rows[pause_id]
    rebind = parse_continuation(saved.blob).model_copy(update={"pending_calls": (input_call,)})
    store.rows[pause_id] = dataclasses.replace(saved, blob=serialize_continuation(rebind))

    with pytest.raises(ResumeRefused) as refused:
        _gate(orchestrator, pause_id, decisions=[{"call_index": 0, "chosen_option": "s9"}])

    assert refused.value.status == 422
    assert "s1" in str(refused.value) and "s2" in str(refused.value)  # the option set is named
    assert "s9" in str(refused.value)
    assert adapter.calls == []
    assert pause_id not in store.consumed


def test_a_corrupt_stored_blob_is_refused_as_the_invalid_payload(tmp_path):
    """A record whose blob is no continuation (tampered at rest, a half
    write) refuses 422 — the invalid-payload answer, never a crash and
    never a dispatch."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator, adapter = _resume_orchestrator(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store)
    store.rows[pause_id] = dataclasses.replace(store.rows[pause_id], blob="not-a-continuation")

    with pytest.raises(ResumeRefused) as refused:
        _gate(orchestrator, pause_id)

    assert refused.value.status == 422
    assert "not a valid continuation" in str(refused.value)
    assert adapter.calls == []


def test_a_corrupt_record_at_load_is_refused_422_never_a_500(tmp_path):
    """The adapter's decrypt raises :class:`PauseCorrupt` (a tampered row,
    or every stored pause after an AGENT_PAUSE_SECRET rotation): the gate
    classifies it as the invalid-payload 422 — never an unhandled 500
    (the wire contract promises the refusal row)."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator, adapter = _resume_orchestrator(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store)
    store.corrupt_load = True

    with pytest.raises(ResumeRefused) as refused:
        _gate(orchestrator, pause_id)

    assert refused.value.status == 422
    assert "not a valid continuation" in str(refused.value)
    assert adapter.calls == []
    assert pause_id not in store.consumed


def test_a_cancelled_resumed_run_leaves_the_pause_decidable(tmp_path):
    """#2419's guarantee, re-homed (ADR-017 D3): the gate consumed the
    pause BEFORE the stream opened, so a resumed run that ends with NO
    terminal — the client disconnected mid-stream, the run cancelled —
    must re-arm the record, or every retry answers 409 on a decision
    whose run never delivered anything. MUTATION GATE: dropping the
    cancellation-path re-arm reds THIS pin."""
    recorder: dict = {}
    store = FakePauseStore()
    orchestrator, _ = _resume_orchestrator(HangingLoopModel(recorder), tmp_path, pause_store=store)
    pause_id = stored_pause(store)
    request = _resume(pause_id, [{"call_index": 0, "approve": True}])
    resumed = asyncio.run(orchestrator.resume_segment(request))
    assert pause_id in store.consumed

    async def scenario():
        task = asyncio.ensure_future(orchestrator.run(request, sink=lambda _e: None, resumed=resumed))
        while "started" not in recorder:
            await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())

    assert pause_id not in store.consumed  # re-armed: the pause is decidable again


def test_a_second_cancellation_during_the_outcome_wait_still_re_arms(tmp_path):
    """#2926: the gate's interrupted-consume guard waits (shielded) for the
    in-flight consume outcome before re-arming. A SECOND cancellation while
    that wait is parked must not skip the re-arm — the guard re-awaits the
    same consume task, so a consume that commits afterwards is undone and
    the pause stays decidable. MUTATION GATE: collapsing the outcome wait
    back to a single shielded await reds THIS pin — the second cancellation
    lands inside that await, the guard answers outcome=False, and the
    record strands consumed until the TTL erasure."""
    consume_started = asyncio.Event()
    release_consume = asyncio.Event()

    class HangingConsumeStore(FakePauseStore):
        async def consume(self, pause_id, nonce):
            consume_started.set()
            await release_consume.wait()
            return await super().consume(pause_id, nonce)

    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = HangingConsumeStore()
    orchestrator, _ = _resume_orchestrator(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store)
    request = _resume(pause_id, [{"call_index": 0, "approve": True}])

    async def scenario():
        task = asyncio.ensure_future(orchestrator.resume_segment(request))
        await consume_started.wait()
        task.cancel()  # the first cancellation: the caller's death mid-consume
        await asyncio.sleep(0.05)  # the guard parks on the shielded outcome wait
        task.cancel()  # the SECOND cancellation: the razor window
        await asyncio.sleep(0.05)
        release_consume.set()  # the consume commits after both cancellations
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())

    assert pause_id not in store.consumed  # re-armed: the pause is decidable again


def test_a_failed_consume_after_cancellation_logs_why(tmp_path, caplog):
    """#2947: the interrupted-consume guard retrieves the store's failure
    alongside the outcome — and used to discard it (``outcome, _ = ...``), so
    an operator correlating a disconnect with a vanished pause had no evidence
    the store call itself failed. The failure is logged before the raise,
    mirroring the re-arm warning's shape. MUTATION GATE: restoring the bare
    ``outcome, _ =`` discard reds THIS pin."""
    consume_started = asyncio.Event()
    release_consume = asyncio.Event()

    class FailingConsumeStore(FakePauseStore):
        async def consume(self, pause_id, nonce):
            consume_started.set()
            await release_consume.wait()
            raise RuntimeError("arangodb write refused")

    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FailingConsumeStore()
    orchestrator, _ = _resume_orchestrator(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store)
    request = _resume(pause_id, [{"call_index": 0, "approve": True}])

    async def scenario():
        task = asyncio.ensure_future(orchestrator.resume_segment(request))
        await consume_started.wait()
        task.cancel()  # the caller's death mid-consume
        await asyncio.sleep(0.05)  # the guard parks on the shielded outcome wait
        release_consume.set()  # the consume FAILS after the caller died
        with pytest.raises(asyncio.CancelledError):
            await task

    with caplog.at_level(logging.WARNING, logger="agent.orchestrator"):
        asyncio.run(scenario())

    # The discarded failure is now evidence: type and message, in the same
    # shape the re-arm failure logs.
    assert any(
        "the gate's interrupted consume failed" in rec.getMessage() and "RuntimeError" in rec.getMessage()
        for rec in caplog.records
    )


def test_a_lost_consume_race_after_cancellation_is_never_unconsumed(tmp_path):
    """The gate's consume can legitimately complete FALSE: this call lost
    the racing pair, the racing winner consumed the record and its resume
    is executing. A cancelled handler whose outcome wait observes that
    False must NOT re-arm — an unconsume would un-arm a single-use record
    the winner owns. MUTATION GATE: a helper that reports the outcome as a
    constant truthy value (dropping the store's False) reds THIS pin — the
    guard would unconsume the racing winner's record."""
    consume_started = asyncio.Event()
    release_consume = asyncio.Event()

    class LosingConsumeStore(FakePauseStore):
        async def consume(self, pause_id, nonce):
            consume_started.set()
            await release_consume.wait()
            # The racing winner's write lands while OURS hangs on the
            # to_thread worker; our conditional write then matches nothing.
            self.consumed.add(pause_id)
            return False

    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = LosingConsumeStore()
    orchestrator, _ = _resume_orchestrator(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store)
    request = _resume(pause_id, [{"call_index": 0, "approve": True}])

    async def scenario():
        task = asyncio.ensure_future(orchestrator.resume_segment(request))
        await consume_started.wait()
        task.cancel()  # the caller's death mid-consume
        await asyncio.sleep(0.05)  # the guard parks on the shielded outcome wait
        release_consume.set()  # the consume resolves: this call lost the race
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())

    assert pause_id in store.consumed  # the winner's consumption stands; no re-arm touched it


def test_rearm_pause_survives_a_cancellation_storm(tmp_path):
    """The cancelled-run handler and the stream teardown net call
    ``rearm_pause`` while an unwind is in flight, and both catch only
    ``Exception`` — a cancellation DELIVERED during the unconsume wait
    must not escape ``rearm_pause`` the way a bare shield would, leaving
    the re-arm unobserved with the write possibly dropped at loop close.
    MUTATION GATE: routing the unconsume back through a bare
    ``asyncio.shield`` reds THIS pin — the first delivered cancellation
    raises out of ``rearm_pause`` while the unconsume is still in flight,
    and the pause strands consumed until the TTL erasure."""
    unconsume_started = asyncio.Event()
    release_unconsume = asyncio.Event()

    class HangingUnconsumeStore(FakePauseStore):
        async def unconsume(self, pause_id, nonce):
            unconsume_started.set()
            await release_unconsume.wait()
            return await super().unconsume(pause_id, nonce)

    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = HangingUnconsumeStore()
    orchestrator, _ = _resume_orchestrator(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store)
    request = _resume(pause_id, [{"call_index": 0, "approve": True}])

    async def scenario():
        # The gate consumed the record and handed back the VALIDATED
        # segment: the unwind's re-arm rides exactly what a real resumed
        # run carries.
        resumed = await orchestrator.resume_segment(request)
        assert pause_id in store.consumed
        rearm = asyncio.ensure_future(orchestrator.rearm_pause(resumed))
        await unconsume_started.wait()
        rearm.cancel()  # the unwind's first cancellation delivery
        await asyncio.sleep(0.05)  # the re-arm parks on the shielded wait
        rearm.cancel()  # the storm's second delivery
        await asyncio.sleep(0.05)
        release_unconsume.set()
        return await rearm

    assert asyncio.run(scenario()) is True

    assert pause_id not in store.consumed  # re-armed through the storm: the pause is decidable again


def test_a_gate_bypassing_run_call_is_the_loud_miswire(tmp_path):
    """A caller that passes a resume body WITHOUT the gate's segment (the
    second run surface, a future test) is a mis-wire: the run REFUSES
    loudly instead of silently executing an ordinary run whose decision
    never reached the store."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator, adapter = _resume_orchestrator(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store)
    request = _resume(pause_id, [{"call_index": 0, "approve": True}])

    with pytest.raises(RuntimeError, match="the resume gate"):
        asyncio.run(orchestrator.run(request, sink=lambda _e: None))

    assert adapter.calls == []


def test_a_store_outage_at_the_gate_is_never_a_resume_refusal(tmp_path):
    """The store did not answer: :class:`PauseUnavailable` PROPAGATES —
    the run surface answers the honest 503, never a 4xx that would read
    as a consumed or expired pause (a 502-class failure keeps the pause
    decidable)."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator, _ = _resume_orchestrator(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store)
    store.fail_load = True

    with pytest.raises(PauseUnavailable):
        _gate(orchestrator, pause_id)


def test_the_resume_dispatches_the_filled_option_and_the_carried_key(tmp_path):
    """An input decision's chosen option FILLS the pending call's template
    slot (§5.4: the pending call's arguments are built from that option),
    and the dispatch carries the recorded key in the adapter's meta. The
    run executes the GATE's validated segment — the consume already
    happened at the gate."""
    input_call = PendingCall(
        tool="book_slot",
        arguments={"slot_id": "{slot}", "patient_name": "the patient"},
        kind="input",
        label="book_slot",
        argument_summary='{"slot_id": "{slot}"}',
        risk="write",
        idempotency_key="k" * 32,
        options=("s1", "s2"),
        template_slot="slot_id",
    )
    store = FakePauseStore()
    adapter = RecordingResumeAdapter()
    model = ScriptedLoopModel((ModelTurn(content="the slot is booked"), ModelTurn(content='{"verdict": "grounded"}')))
    orchestrator, _ = _resume_orchestrator(model, tmp_path, adapter=adapter, pause_store=store)
    pause_id = stored_pause(store)
    saved = store.rows[pause_id]
    store.rows[pause_id] = dataclasses.replace(
        saved,
        blob=serialize_continuation(parse_continuation(saved.blob).model_copy(update={"pending_calls": (input_call,)})),
    )
    events: list[AgentEvent] = []
    request = _resume(pause_id, [{"call_index": 0, "chosen_option": "s2"}])
    resumed = asyncio.run(orchestrator.resume_segment(request))

    record = asyncio.run(orchestrator.run(request, sink=events.append, resumed=resumed))

    assert record.outcome == OUTCOME_ANSWERED
    assert pause_id in store.consumed  # the gate consumed it
    [call] = adapter.calls
    assert call["arguments"] == {"slot_id": "s2", "patient_name": "the patient"}  # the slot FILLED
    assert call["meta"] == {"idempotency_key": "k" * 32}  # the carried key rode the executor binding
    assert [event.kind.value for event in events][-1] == "run_finished"
    # The DISCHARGE at run level: the resumed write settles a fact, so the
    # executed booking reaches the client as the model's answer — not the
    # standard insufficiency message behind an honestly-empty retrieval
    # ledger. MUTATION GATE: a fixture binding that declares no kind (or
    # the orchestrator dropping ``kind_of=registry.kind_of``) reds THIS
    # assertion while the event-kind pins above stay green.
    [delivered] = [event.payload["text"] for event in events if event.kind.value == "text_message_content"]
    assert delivered == "the slot is booked"
    assert INSUFFICIENCY_RESPONSE not in [event.payload.get("text", "") for event in events]


def test_a_refused_approval_is_not_executed_and_told_as_data(tmp_path):
    """approve=False: the call never dispatches — the resumed segment tells
    the model as data and answers. No write without approval, ever."""
    store = FakePauseStore()
    adapter = RecordingResumeAdapter()
    model = ScriptedLoopModel(
        (ModelTurn(content="the booking was not approved"), ModelTurn(content='{"verdict": "grounded"}'))
    )
    orchestrator, _ = _resume_orchestrator(model, tmp_path, adapter=adapter, pause_store=store)
    pause_id = stored_pause(store)
    request = _resume(pause_id, [{"call_index": 0, "approve": False}])
    resumed = asyncio.run(orchestrator.resume_segment(request))

    record = asyncio.run(orchestrator.run(request, resumed=resumed))

    assert record.outcome == OUTCOME_ANSWERED
    assert adapter.calls == []  # nothing executed


# ---------------------------------------------------------------------
# The turn id (§4.9's completion): the request's turn identity reaches
# the derivation material through the mint
# ---------------------------------------------------------------------


def test_the_pause_mints_over_the_request_turn_id_not_the_paused_docs(tmp_path, monkeypatch):
    """The run request's turn id reaches the minted continuation's key:
    the orchestrator supplies ``request.turn_id`` at the mint call. The
    turn identity is PER RUN REQUEST — on a resume the BFF starts a fresh
    queries doc (its own queryId) and sends THAT id, so a resumed segment
    that pauses again mints over the resumed turn's identity, never the
    original doc's. The nonce is pinned so the expected key is exact; an
    orchestrator that drops the forward reds THIS pin (the key reverts to
    the user identity)."""
    import uuid as uuid_module

    from agent import pause as pause_module

    monkeypatch.setattr(pause_module.uuid, "uuid4", lambda: uuid_module.UUID(int=0))
    fixed_nonce = uuid_module.UUID(int=0).hex
    model = ScriptedLoopModel(
        (ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="search_knowledge", arguments={"query": "q"}),)),)
    )
    store = FakePauseStore()
    orchestrator, _, _ = _orchestrator(
        model, fake_port(), tmp_path, approval={"search_knowledge": None}, pause_store=store
    )
    events: list[AgentEvent] = []

    record = asyncio.run(orchestrator.run(_request(turn_id="q-turn-1"), sink=events.append))

    assert record.outcome == OUTCOME_PAUSED
    saved = store.rows[_last_pause_payload(events)["pause_id"]]
    continuation = parse_continuation(saved.blob)
    assert continuation.pending_calls[0].idempotency_key == derive_idempotency_key(
        CALLER_IDENTITY,
        _request().question,
        "search_knowledge",
        {"query": "q"},
        nonce=fixed_nonce,
        turn_id="q-turn-1",
        call_index=0,
    )


def test_two_identical_same_tool_pending_calls_mint_distinct_keys(monkeypatch):
    """The issue-2304 gap: ONE nonce per pause shared by every pending
    call made two pending calls of the SAME tool with IDENTICAL arguments
    mint the SAME idempotency key — a resumed retry of one of them could
    satisfy the other's dedupe, and a conforming server would silently
    drop the second write. The mint derives each call's key at the call's
    PENDING INDEX, so identical siblings mint DISTINCT keys (two
    identical calls are two writes — decided explicitly). The nonce is
    pinned so each carried key is exact: a mint that drops the index from
    the derivation material (or the nonce from it) reds THIS pin."""
    import uuid as uuid_module

    from agent import pause as pause_module

    monkeypatch.setattr(pause_module.uuid, "uuid4", lambda: uuid_module.UUID(int=0))
    fixed_nonce = uuid_module.UUID(int=0).hex
    arguments = {"slot_id": "slot-7", "patient_name": "Ada"}
    continuation = mint_continuation(
        pipeline=PAUSE_PIPELINE_SIMPLE,
        step_index=0,
        pending_calls=(("book_slot", arguments), ("book_slot", arguments)),
        question="book the first slot",
        user_id=CALLER_IDENTITY,
        lifetime_s=3600,
        nonce=fixed_nonce,
        turn_id="q-turn-1",
    )
    first, second = continuation.pending_calls
    assert first.idempotency_key != second.idempotency_key
    # The derivation stays deterministic per index: each carried key
    # recomputes exactly at the call's pending index over the mint's
    # nonce — pinning BOTH the threading of the index and the nonce.
    for index, call in enumerate(continuation.pending_calls):
        assert call.idempotency_key == derive_idempotency_key(
            CALLER_IDENTITY,
            "book the first slot",
            "book_slot",
            arguments,
            nonce=fixed_nonce,
            turn_id="q-turn-1",
            call_index=index,
        )


def test_the_mint_stamps_each_pending_call_its_own_declared_risk():
    """#2308: the mint's risk facts are PER CALL — a tuple parallel to
    ``pending_calls``, each call's PendingCall carrying the risk its tool
    declares. A single ``risk`` stamped the first tool's declared risk on
    every call of a multi-call pause. ``None`` (the default) mints no
    claim for any call — an omitted key says no declared risk."""
    continuation = mint_continuation(
        pipeline=PAUSE_PIPELINE_SIMPLE,
        step_index=0,
        pending_calls=(("lookup_slot", {"slot": "a"}), ("book_slot", {"slot": "b"})),
        question="book the first slot",
        user_id=CALLER_IDENTITY,
        lifetime_s=3600,
        nonce="n" * 32,
        risks=("read", "write"),
    )
    lookup, book = continuation.pending_calls
    assert lookup.risk == "read"
    assert book.risk == "write"


def test_the_mint_refuses_a_risk_list_that_does_not_fit_the_pending_calls():
    """The mint's risk tuple is parallel to ``pending_calls``: a length
    mismatch is a caller mis-wire, refused loudly — a silent zip would
    stamp the wrong calls' risks."""
    with pytest.raises(ValueError):
        mint_continuation(
            pipeline=PAUSE_PIPELINE_SIMPLE,
            step_index=0,
            pending_calls=(("lookup_slot", {"slot": "a"}), ("book_slot", {"slot": "b"})),
            question="book the first slot",
            user_id=CALLER_IDENTITY,
            lifetime_s=3600,
            nonce="n" * 32,
            risks=("read",),
        )


# ---------------------------------------------------------------------
# The run's registry is the ledger's kind authority
# ---------------------------------------------------------------------


def test_a_run_whose_declared_fact_tool_settles_the_fact_keeps_its_answer(tmp_path):
    """The run's registry is the ledger's kind authority: a tool the
    deployment DECLARED a fact settles a fact, and the insufficiency
    reason does not fire on a run that only settled one.

    MUTATION GATE: dropping the orchestrator's ``kind_of=registry.kind_of``
    wiring reds this pin — the ledger would declare no kind, the fact
    would settle nothing, and the no_successful_retrieval reason would
    replace the answer behind the standard message."""

    async def fact_executor(_arguments):
        return {"ok": True}

    def tool_source_factory(bundle):
        pairs = document_source_factory(lambda _context, _bearer: fake_port())(bundle)
        return pairs + (
            (
                ToolDefinition(
                    name="get_appointment",
                    description="Read one appointment.",
                    parameters={"type": "object"},
                    kind="fact",
                ),
                fact_executor,
            ),
        )

    model = ScriptedLoopModel(
        (
            ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="get_appointment", arguments={}),)),
            ModelTurn(content="Your appointment is confirmed."),
        )
    )
    orchestrator = RequestOrchestrator(
        config=orchestrator_config(),
        lane=LocalLane(1),
        model_client=model,
        tool_source_factory=tool_source_factory,
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
    )

    events: list[AgentEvent] = []
    record = asyncio.run(orchestrator.run(_request(), sink=events.append))

    assert record.outcome == OUTCOME_ANSWERED
    verdict = next(event.payload for event in events if event.kind.value == "verdict")
    assert verdict["insufficient_evidence"] == {"required": False, "reasons": []}


def test_two_same_tool_pending_calls_carry_their_own_keys(tmp_path):
    """#2288: the resume's idempotency carry is PER CALL, not per tool
    name. Two executing calls of the same tool in one pause mint two keys
    (different arguments, one nonce); a carry keyed on the tool name
    alone collapses them — the dict keeps the last — and both dispatches
    ride ONE key: the second write deduped against the first, silently.
    LATENT today (producers mint one pending call per pause), and the
    collapse becomes live with the first multi-call producer."""
    store = FakePauseStore()
    pause_id = stored_pause(store, pending_calls=(("book_slot", {"slot_id": "s1"}), ("book_slot", {"slot_id": "s2"})))
    continuation = parse_continuation(store.rows[pause_id].blob)
    [key_a, key_b] = [call.idempotency_key for call in continuation.pending_calls]
    assert key_a != key_b  # the mint already derives per call

    adapter = RecordingResumeAdapter()
    model = ScriptedLoopModel((ModelTurn(content="both slots booked"), ModelTurn(content='{"verdict": "grounded"}')))
    orchestrator, _ = _resume_orchestrator(model, tmp_path, adapter=adapter, pause_store=store)
    request = _resume(pause_id, [{"call_index": 0, "approve": True}, {"call_index": 1, "approve": True}])
    resumed = asyncio.run(orchestrator.resume_segment(request))

    record = asyncio.run(orchestrator.run(request, resumed=resumed))

    assert record.outcome == OUTCOME_ANSWERED
    [call_a, call_b] = adapter.calls
    assert call_a["arguments"] == {"slot_id": "s1"}
    assert call_b["arguments"] == {"slot_id": "s2"}
    assert call_a["meta"] == {"idempotency_key": key_a}
    assert call_b["meta"] == {"idempotency_key": key_b}


def test_the_resume_carry_keeps_identical_siblings_in_pending_order(tmp_path):
    """#2307: the carry's shape is tool → canonical dispatch arguments →
    the siblings' keys IN PENDING ORDER — two resumed same-tool calls with
    IDENTICAL arguments used to collapse onto one map key (the later key
    overwriting the earlier), so both dispatches rode ONE key and a
    conforming server silently dropped the second write. The keys ride in
    the PENDING order even when the decisions arrive out of order: the
    consumer resolves positionally, so the list order IS the contract."""
    arguments = {"slot_id": "s1"}
    store = FakePauseStore()
    pause_id = stored_pause(store, pending_calls=(("book_slot", arguments), ("book_slot", arguments)))
    request = _resume(pause_id, [{"call_index": 1, "approve": True}, {"call_index": 0, "approve": True}])
    orchestrator, _ = _resume_orchestrator(ScriptedLoopModel(()), tmp_path, pause_store=store)

    resumed = asyncio.run(orchestrator.resume_segment(request))

    [key_a, key_b] = [call.idempotency_key for call in parse_continuation(store.rows[pause_id].blob).pending_calls]
    carry = resumed.idempotency_keys["book_slot"][canonical_json(arguments)]
    assert carry == [key_a, key_b]


def test_two_identical_same_tool_pending_calls_dispatch_their_own_keys(tmp_path):
    """#2307: two resumed pending calls of the SAME tool with IDENTICAL
    arguments are TWO writes — each dispatch rides ITS OWN minted key, in
    pending order, even when the decisions arrive out of order. The
    arg-keyed carry collapsed them (one entry, the later key winning), so
    both dispatches rode the second call's key and a conforming server
    silently deduped the second write."""
    arguments = {"slot_id": "s1"}
    store = FakePauseStore()
    pause_id = stored_pause(store, pending_calls=(("book_slot", arguments), ("book_slot", arguments)))
    continuation = parse_continuation(store.rows[pause_id].blob)
    [key_a, key_b] = [call.idempotency_key for call in continuation.pending_calls]
    assert key_a != key_b  # the mint already derives per pending index

    adapter = RecordingResumeAdapter()
    model = ScriptedLoopModel((ModelTurn(content="both writes settled"), ModelTurn(content='{"verdict": "grounded"}')))
    orchestrator, _ = _resume_orchestrator(model, tmp_path, adapter=adapter, pause_store=store)
    request = _resume(pause_id, [{"call_index": 1, "approve": True}, {"call_index": 0, "approve": True}])
    resumed = asyncio.run(orchestrator.resume_segment(request))

    record = asyncio.run(orchestrator.run(request, resumed=resumed))

    assert record.outcome == OUTCOME_ANSWERED
    [call_a, call_b] = adapter.calls  # the pre-step dispatches in PENDING order
    assert call_a["arguments"] == arguments
    assert call_b["arguments"] == arguments
    assert call_a["meta"] == {"idempotency_key": key_a}
    assert call_b["meta"] == {"idempotency_key": key_b}


# ---------------------------------------------------------------------
# The run store: the agent's own writes (ADR-017 D5, ADR-018 T10, #2409)
# ---------------------------------------------------------------------


def test_an_answered_run_persists_its_record_its_usage_and_its_audit(tmp_path):
    from conftest import FakeRunStore

    turns = tuple(
        replace(turn, prompt_tokens=10, completion_tokens=5)
        for turn in multihop_turns(judge_reply='{"verdict": "grounded"}')
    )
    store = FakeRunStore()
    orchestrator, _, _ = _orchestrator(ScriptedLoopModel(turns), fake_port(), tmp_path, run_store=store)
    events: list[AgentEvent] = []

    record = asyncio.run(orchestrator.run(_request(), sink=events.append))

    run_doc = store.runs[record.run_id]
    assert run_doc["outcome"] == OUTCOME_ANSWERED
    assert run_doc["finished_at"] is not None
    # The run record keeps the last seq (R2): a lost trace does not read
    # as an empty one.
    assert run_doc["last_seq"] == events[-1].seq
    assert run_doc["execution_versions"] is not None
    # The usage ledger: ONE row, the agent's write, the shared counters.
    assert len(store.usage) == 1
    assert store.usage[0]["outcome"] == OUTCOME_ANSWERED
    assert store.usage[0]["usage"]["prompt_tokens"] == 40
    # The audit: the run dispatched two tool calls — two rows, the
    # script's search then its read.
    assert len(store.audit_rows) == 2
    assert [row.tool for row in store.audit_rows] == ["search_knowledge", "read_source"]


def test_a_run_finalizes_its_audit_count_onto_its_record(tmp_path):
    from conftest import FakeRunStore

    turns = tuple(
        replace(turn, prompt_tokens=10, completion_tokens=5)
        for turn in multihop_turns(judge_reply='{"verdict": "grounded"}')
    )
    store = FakeRunStore()
    orchestrator, _, _ = _orchestrator(ScriptedLoopModel(turns), fake_port(), tmp_path, run_store=store)
    record = asyncio.run(orchestrator.run(_request()))
    assert store.runs[record.run_id]["audit_call_count"] == 2


def test_a_cancelled_run_finalizes_cancelled(tmp_path):
    """A cancelled run has no terminal event, but its STORE record is
    honest: the outcome the usage record carries, the partial spend."""
    import asyncio as _asyncio

    from conftest import FakeRunStore

    from agent.runtime import OUTCOME_CANCELLED as CANCELLED

    class _HangingModel:
        async def complete(self, messages, tool_definitions, *, max_output_tokens, response_format=None, on_delta=None):
            await _asyncio.Event().wait()  # never resolves

    store = FakeRunStore()
    orchestrator, _, _ = _orchestrator(_HangingModel(), fake_port(), tmp_path, run_store=store)

    async def scenario():
        task = asyncio.ensure_future(orchestrator.run(_request()))
        await _asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(_asyncio.CancelledError):
            await task

    asyncio.run(scenario())
    outcomes = [doc.get("outcome") for doc in store.runs.values()]
    assert outcomes == [CANCELLED]


def test_a_store_outage_at_start_refuses_the_run(tmp_path):
    """Fail-closed at the door: a run whose record cannot start is a run
    whose evidence cannot be written — the refusal propagates before any
    stream byte (the surface maps it to the honest 503 family)."""
    from conftest import FakeRunStore

    from agent.run_store import RunStoreUnavailable

    store = FakeRunStore(fail_start=RunStoreUnavailable("the store did not answer"))
    orchestrator, _, _ = _orchestrator(ScriptedLoopModel(multihop_turns()), fake_port(), tmp_path, run_store=store)
    with pytest.raises(RunStoreUnavailable):
        asyncio.run(orchestrator.run(_request()))


def test_a_store_failure_at_finish_never_fails_the_delivered_answer(tmp_path):
    """The evidence for a DELIVERED answer is the audit rows — already
    written fail-closed during the run. The terminal write is fail-soft:
    a store that answers too late logs, never fails the stream tail."""
    from conftest import FakeRunStore

    from agent.run_store import RunStoreUnavailable

    store = FakeRunStore(fail_finish=RunStoreUnavailable("the store answered too late"))
    orchestrator, _, _ = _orchestrator(
        ScriptedLoopModel(multihop_turns(judge_reply='{"verdict": "grounded"}')), fake_port(), tmp_path, run_store=store
    )
    record = asyncio.run(orchestrator.run(_request()))
    assert record.outcome == OUTCOME_ANSWERED


def test_a_dark_run_store_touches_nothing(tmp_path):
    """``None`` keeps the store path dark (the tests, the probe) — the
    exact posture the pause store's ``None`` carries."""
    orchestrator, _, _ = _orchestrator(ScriptedLoopModel(multihop_turns()), fake_port(), tmp_path)
    record = asyncio.run(orchestrator.run(_request()))
    assert record.outcome == OUTCOME_ANSWERED


def test_the_trace_rides_beside_the_stream_sink(tmp_path):
    """The tracer sees every event except the per-chunk one — the emitter
    tees to both sinks (R2). The REAL tracer runs: the capture rides the
    trace logger DIRECTLY (the wiring sets propagate=False, so a root
    handler — caplog's — sees nothing once any earlier test wired the
    logger; a direct handler is order-independent)."""
    import logging as _logging

    from agent.trace import LOGGER_NAME

    records: list[_logging.LogRecord] = []

    class _Capture(_logging.Handler):
        def emit(self, record):
            records.append(record)

    logger = _logging.getLogger(LOGGER_NAME)
    # The production wiring (idempotent) — it sets the level the trace
    # emits at (INFO); without it a NOTSET logger inherits WARNING and
    # drops the records before any handler.
    from agent.trace import wire_run_event_logging

    wire_run_event_logging()
    capture = _Capture()
    logger.addHandler(capture)
    try:
        turns = tuple(
            replace(turn, prompt_tokens=10, completion_tokens=5)
            for turn in multihop_turns(judge_reply='{"verdict": "grounded"}')
        )
        orchestrator, _, _ = _orchestrator(ScriptedLoopModel(turns), fake_port(), tmp_path)
        asyncio.run(orchestrator.run(_request()))
    finally:
        logger.removeHandler(capture)
    messages = [record.getMessage() for record in records]
    assert any("run_started" in message for message in messages)
    assert not any("text_message_content" in message for message in messages)
