# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The run surface (POST /v1/runs): the defined admission/cancellation behavior.

Mutation-sensitive pins: a saturated lane answers 429 (Retry-After set,
JSON naming the saturation) BEFORE any stream byte; unconfigured budget
knobs answer 503 naming EVERY knob; the stream carries the seam envelope
frames then its own terminal usage record (no client frame name); a budget
hit ends the stream honestly (run_error + budget_exhausted, no answer
text); a client disconnect cancels the in-flight call, emits no terminal
event and releases the lane slot.
"""

import asyncio
import json
import time
from contextlib import asynccontextmanager, suppress
from dataclasses import replace
from functools import partial

import pytest
from conftest import (
    REQUIRED_KNOBS,
    SHIPPED_CATALOG,
    FakeConceptSource,
    FakeMemoryStore,
    FakeMetadataSource,
    FakePauseStore,
    FakeRunStore,
    FakeScopeResolver,
    HangingLoopModel,
    ScriptedLoopModel,
    SlowUnwindLoopModel,
    ThreadBackedLoopModel,
    UserAuthHarness,
    adapters_stub,
    fake_port,
    multihop_turns,
    orchestrator_config,
    peer_missing,
    stored_pause,
    wait_for_record,
)
from fastapi.testclient import TestClient
from fixtures.local_lane import LocalLane

import app as app_module
from agent.continuation import ResumeBody, parse_continuation
from agent.events import BFF_FRAME_NAMES
from agent.orchestrator import AdmissionRefused, RequestOrchestrator, RunUsageRecord
from agent.registry import ToolDefinition
from agent.sources import DocumentToolSource, McpToolBinding, McpToolSource
from assembly import build_web_search_port
from capabilities.contract import CallerContext, PreparedQuery, QueryPreparationStatus
from capabilities.model import ModelTurn, ToolCallRequest
from preparation.prepare import PreparationResult
from tool_catalog import DeclaredSource, SourceDeclaration, build_tool_source_factory, load_catalog

CONTEXT = {"requested_graph_names": ["GRAPH"]}
# The DERIVED context — what the ingress derives from the caller's own scope
# once the request's ceiling narrows it. The request above is what the body
# carries; this is what the run is handed.
DERIVED_CONTEXT = CallerContext(authorized_graph_names=("GRAPH",))
BODY = {"question": "How are complaints handled?", "deadline_ms": 5000, "context": CONTEXT, "language": "fr"}
# The identity the ingress derives from the bypassed bearer — the composite
# a pre-#2502 continuation's binding carries (the old body field's value).
CALLER_IDENTITY = UserAuthHarness.identity()

# The app under test assembles over the SHIPPED tool catalog (a repository
# peer, resolved by the conftest's layout discovery): a component-only
# checkout has no catalog, and the whole file skips (#2309).
pytestmark = [
    pytest.mark.skipif(
        peer_missing(SHIPPED_CATALOG),
        reason="the shipped tool catalog is absent from this checkout (component-only layout)",
    ),
    # The #2369 ingress: these suites exercise the run machinery, not the
    # door. The real gate stays wired in app.py — the door's own behaviors
    # live in test_app_runs_user_auth.py.
    pytest.mark.usefixtures("service_auth_bypass"),
]


def _runtime(model, tmp_path, lane=None, memory_store=None, legacy_graph_name="", pause_store=None):
    """The app under test assembled over fakes: _RUNTIME carries the
    orchestrator itself (the module-level lazy singleton). An explicit
    ``lane`` replaces the default per-test one (the lock-path test needs a
    lane whose path the test controls). ``memory_store`` wires the memory
    leg (the episodic persist's own surface). ``pause_store`` wires the
    resume gate's store (ADR-017 D3) — the tests that pause pass one."""
    if lane is None:
        lane = LocalLane(1)
    catalog = load_catalog(
        SHIPPED_CATALOG,
        served_names={DocumentToolSource.source_id: DocumentToolSource.served_tool_names},
        ceiling=orchestrator_config().operation_budget,
        declarations={
            "document": SourceDeclaration(egress_classes=DocumentToolSource.egress_classes),
            "mcp": SourceDeclaration(
                egress_classes=McpToolSource.egress_classes,
                server_scoped=McpToolSource.server_scoped,
                approval_capable=McpToolSource.approval_capable,
            ),
        },
    )
    return RequestOrchestrator(
        config=orchestrator_config(),
        lane=lane,
        model_client=model,
        tool_source_factory=build_tool_source_factory(
            catalog=catalog,
            declared_sources=(
                DeclaredSource(
                    source_id=DocumentToolSource.source_id,
                    served_tool_names=DocumentToolSource.served_tool_names,
                    build=partial(DocumentToolSource.from_bundle, lambda context, bearer: fake_port()),
                ),
            ),
        ),
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
        memory_store=memory_store,
        pause_store=pause_store if pause_store is not None else FakePauseStore(),
        legacy_graph_name=legacy_graph_name,
        scope_resolver=FakeScopeResolver(),
    )


def _frames(response) -> list[dict]:
    """The SSE data frames of a consumed stream, parsed."""
    frames = []
    for chunk in response.text.split("\n\n"):
        chunk = chunk.strip()
        if chunk.startswith("data: "):
            frames.append(json.loads(chunk[len("data: ") :]))
    return frames


async def drain(gen, sink=None):
    """Consume a run's stream to its end, discarding the frames or appending
    their parsed ``kind`` values to ``sink``."""
    async for frame in gen:
        if sink is not None:
            sink.append(json.loads(frame[len("data: ") :]).get("kind"))


async def cancel_resumed_stream(orchestrator, request, store, pause_id):
    """The shared cancel-scenario scaffold of the teardown-net tests: run
    the pre-stream gate (asserting its consume), open the stream, step the
    generator once (Starlette always steps the generator at least once
    before any disconnect can close it), then cancel mid-iteration — before
    any terminal — and check the admission slot was released. Where the
    cancellation LANDS is each test's own subject: the monkeypatch that
    intercepts the run or the store goes in the test, before this runs."""
    resumed = await orchestrator.resume_segment(request)
    assert pause_id in store.consumed  # the gate consumed, as always

    admit_ctx = orchestrator.admit()
    await admit_ctx.__aenter__()
    gen = app_module._run_stream(orchestrator, request, admit_ctx, resumed=resumed)
    task = asyncio.ensure_future(drain(gen, []))
    await asyncio.sleep(0.05)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    await asyncio.sleep(0.05)
    async with orchestrator.admit():
        pass  # the slot was released too


# ---------------------------------------------------------------------
# Admission: 429 before any stream byte; 503 for unconfigured knobs
# ---------------------------------------------------------------------


def test_a_saturated_lane_answers_429_before_any_stream_byte(tmp_path, monkeypatch):
    lane = LocalLane(1)
    # The lane is INJECTED (the #2181 pattern): the store-backed pool has
    # no shared host path a second lane instance could coincide with —
    # saturation is a property of the ONE lane the surface admits
    # through.
    monkeypatch.setattr(app_module, "_RUNTIME", _runtime(ScriptedLoopModel(multihop_turns()), tmp_path, lane=lane))

    async def scenario():
        # The slot is held OUTSIDE the app's request plumbing, through the
        # lane the surface admits through.
        async with lane.acquire():
            with TestClient(app_module.app) as client:
                return client.post("/v1/runs", json=BODY)

    response = asyncio.run(scenario())

    assert response.status_code == 429
    assert response.headers["retry-after"] == "1"
    assert response.headers["content-type"].startswith("application/json")
    body = response.json()
    assert body["error"] == "admission_refused"
    assert "saturated" in body["message"]


def test_a_lane_refusal_is_transient_the_drained_lane_admits_the_next_run(tmp_path, monkeypatch):
    """The busy answer is “busy NOW, retry”: once the holder drains, the
    same surface admits the successor run — the refusal never latches
    (#2181). The holder is the app's OWN lane object (the lane= injection),
    so the refusal is a property of the admission, not of a same-path
    coincidence between two lane instances."""
    lane = LocalLane(1)
    monkeypatch.setattr(app_module, "_RUNTIME", _runtime(ScriptedLoopModel(multihop_turns()), tmp_path, lane=lane))

    async def scenario():
        with TestClient(app_module.app) as client:
            # The slot is held OUTSIDE the app's plumbing while the first
            # POST is refused, then released: the second POST must be
            # admitted as a stream, not refused again.
            async with lane.acquire():
                refused = client.post("/v1/runs", json=BODY)
            admitted = client.post("/v1/runs", json=BODY)
            return refused, admitted

    refused, admitted = asyncio.run(scenario())

    assert refused.status_code == 429
    assert admitted.status_code == 200
    assert admitted.headers["content-type"].startswith("text/event-stream")


class _BrokenWriteLane(LocalLane):
    """The store-write-failure double: the port's shape, a claiming
    acquire that raises the typed configuration error."""

    def __init__(self, raise_fn):
        super().__init__(1)
        self._raise_fn = raise_fn

    @asynccontextmanager
    async def acquire(self):
        self._raise_fn()
        yield  # never reached


def test_a_lane_store_write_failure_answers_503_with_no_knob(tmp_path, monkeypatch):
    """A store WRITE failure at claim time (a store defect, never
    saturation) is the typed configuration answer: the 503 names the
    failure class and carries NO knob — the surface must not send the
    operator to a knob that cannot fix a store outage (the #2278
    discipline, carried to the store-backed lane)."""
    from agent.lane import LaneConfigError

    def _broken_acquire():
        raise LaneConfigError(
            "the admission lane store write failed: ConnectionError: the store is down",
            None,
            "ConnectionError",
        )

    broken_lane = _BrokenWriteLane(_broken_acquire)
    monkeypatch.setattr(
        app_module, "_RUNTIME", _runtime(ScriptedLoopModel(multihop_turns()), tmp_path, lane=broken_lane)
    )

    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)

    assert response.status_code == 503
    assert response.headers["content-type"].startswith("application/json")
    body = response.json()
    assert body["error"] == "lane_configuration_error"
    assert body["knob"] is None
    assert "ConnectionError" in body["message"]
    # The full message (the store's diagnosis) stays in the server log —
    # the body carries the reason, never the internals.
    assert "the store is down" not in body["message"]


def test_unconfigured_knobs_answer_503_naming_every_missing_knob(monkeypatch):
    for knob in REQUIRED_KNOBS:
        monkeypatch.setenv(knob, "")
    monkeypatch.setattr(app_module, "_RUNTIME", None)
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)

    assert response.status_code == 503
    body = response.json()
    assert body["error"] == "budget_configuration_missing"
    assert set(body["missing_knobs"]) == set(REQUIRED_KNOBS)


def test_an_unassembled_port_answers_503_naming_the_knob(monkeypatch):
    """The port assembly's own fail-closed reads (here: the doc-repo base
    URL) are the same honest 503 under a distinct code — never a raw 500
    traceback from the assembly wiring."""
    for knob in REQUIRED_KNOBS:
        monkeypatch.setenv(knob, "1")
    monkeypatch.delenv("AGENT_DOCREPO_URL", raising=False)
    monkeypatch.setattr(app_module, "_RUNTIME", None)
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)

    assert response.status_code == 503
    body = response.json()
    assert body["error"] == "run_surface_unconfigured"
    assert "AGENT_DOCREPO_URL" in body["message"]


def test_an_unimplemented_verdict_policy_answers_503_naming_the_knob(monkeypatch):
    """The release policy is deployment-level and ships
    verdict-marked only: a deployment asking for another value is refused
    at the config load — the same honest 503, the knob and the value named,
    never a silently-degraded policy."""
    for knob in REQUIRED_KNOBS:
        monkeypatch.setenv(knob, "1")
    monkeypatch.setenv("AGENT_VERDICT_POLICY", "verdict-silent")
    monkeypatch.setattr(app_module, "_RUNTIME", None)
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)

    assert response.status_code == 503
    body = response.json()
    assert body["error"] == "run_surface_unconfigured"
    assert "AGENT_VERDICT_POLICY" in body["message"]
    assert "verdict-silent" in body["message"]


@pytest.mark.parametrize(
    "broken_body",
    [
        {"question": "q", "context": CONTEXT},  # deadline_ms absent
        {"question": "q", "deadline_ms": 0, "context": CONTEXT},
        {"question": "q", "deadline_ms": -1, "context": CONTEXT},
        {"question": "  ", "deadline_ms": 5000, "context": CONTEXT},
        {"question": "q", "deadline_ms": 5000},  # context absent
        {"question": "q", "deadline_ms": 5000, "context": CONTEXT, "language": "x" * 33},  # over-length locale
    ],
)
def test_a_malformed_request_answers_422(monkeypatch, broken_body):
    # The validation precedes the assembly: no knobs are needed to refuse it.
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=broken_body)
    assert response.status_code == 422


# ---------------------------------------------------------------------
# The pre-stream resume gate (ADR-017 D3): a resumed run's validation
# runs BEFORE the stream opens — a refusal is a 4xx JSON answer (relayed
# verbatim by the BFF), never a 200 whose SSE body refuses. The gate
# CONSUMED the record it validated, so the run that follows never
# re-validates: no refusal can happen inside the stream.
# ---------------------------------------------------------------------


def _runtime_with_store(model, tmp_path, monkeypatch, store, lane=None):
    """The app under test with the test's pause store wired (ADR-017 D3):
    the gate loads and consumes from THIS store."""
    runtime = _runtime(model, tmp_path, lane=lane, pause_store=store)
    monkeypatch.setattr(app_module, "_RUNTIME", runtime)
    return runtime


def _resume_body(pause_id, decisions):
    return {**BODY, "resume": {"pause_id": pause_id, "decisions": decisions}}


def test_a_refused_resume_answers_422_before_any_stream_byte(tmp_path, monkeypatch):
    """The D3 pre-stream gate: a resume that fails its validation is a 422
    JSON answer — the SSE 200 never opens, and the store consumed nothing
    (the pause stays decidable for a repaired retry)."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    lane = LocalLane(1)
    _runtime_with_store(model, tmp_path, monkeypatch, store, lane=lane)
    # One pending call, ZERO decisions: the coverage refusal — an honest,
    # deterministic cause that needs no clock control.
    pause_id = stored_pause(store, user_id=CALLER_IDENTITY)
    body = _resume_body(pause_id, [])

    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=body)

        # The admission slot was RELEASED by the refusal: a retry (after the
        # caller repairs the request) is admitted, not stranded behind the
        # refused one.
        async def scenario():
            async with lane.acquire():
                return True

        slot_free = asyncio.run(scenario())

    assert slot_free is True
    assert response.status_code == 422
    assert response.headers["content-type"].startswith("application/json")
    refusal = response.json()
    assert refusal["error"] == "resume_refused"
    assert "[0]" in refusal["message"]  # the pending index the decisions missed is named
    assert pause_id not in store.consumed  # a refusal consumes nothing
    # The model never ran: the refusal preceded the wiring.
    assert response.text.find("data: ") == -1


def test_a_valid_resume_passes_the_gate_and_opens_the_stream(tmp_path, monkeypatch):
    """A well-formed resume is NOT refused at the gate: the stream opens
    (200 SSE) — the gate consumed the pause, and the run executes the
    validated segment."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    _runtime_with_store(model, tmp_path, monkeypatch, store)
    pause_id = stored_pause(store, user_id=CALLER_IDENTITY)
    body = _resume_body(pause_id, [{"call_index": 0, "approve": True}])

    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=body)

    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    assert pause_id in store.consumed


def test_a_pause_bound_to_another_user_answers_422_before_any_stream_byte(tmp_path, monkeypatch):
    """The record's user binding compares against the identity the ingress
    DERIVED (the bearer's iss#sub), never a body field — there is none. A
    pause minted for another user refuses pre-stream: the CLIENT text is
    generic (no identity travels the wire — the pre-existing finding); the
    identities ride the server log only."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    _runtime_with_store(model, tmp_path, monkeypatch, store)
    pause_id = stored_pause(store, user_id="someone-else")
    body = _resume_body(pause_id, [{"call_index": 0, "approve": True}])

    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=body)

    assert response.status_code == 422
    refusal = response.json()
    assert refusal["error"] == "resume_refused"
    assert refusal["message"] == "this pause is bound to another caller: refusing the resume"
    assert "someone-else" not in response.text
    assert CALLER_IDENTITY not in response.text
    # No stream byte: the refusal preceded the SSE 200.
    assert response.text.find("data: ") == -1


def test_an_unknown_pause_answers_404_and_an_expired_one_410(tmp_path, monkeypatch):
    """The store's own answers ride the wire statuses (ADR-017 D3): an id
    naming no record is **404**; a record past its minted lifetime is
    **410**, naming the lifetime — the bodies the BFF relays verbatim."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    _runtime_with_store(model, tmp_path, monkeypatch, store)
    expired_id = stored_pause(store, user_id=CALLER_IDENTITY, minted_at=time.time() - 4000)
    body_expired = _resume_body(expired_id, [{"call_index": 0, "approve": True}])
    body_unknown = _resume_body("p" * 32, [{"call_index": 0, "approve": True}])

    with TestClient(app_module.app) as client:
        expired = client.post("/v1/runs", json=body_expired)
        unknown = client.post("/v1/runs", json=body_unknown)

    assert expired.status_code == 410
    assert expired.json()["error"] == "PAUSE_EXPIRED"
    assert "3600" in expired.json()["message"]
    assert unknown.status_code == 404
    assert unknown.json()["error"] == "PAUSE_NOT_FOUND"


def test_a_consumed_pause_answers_409_before_any_stream_byte(tmp_path, monkeypatch):
    """Single-use is the store's own fact: a consumed record answers **409**
    — the exact body the frontend already pins — and no stream opens."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    _runtime_with_store(model, tmp_path, monkeypatch, store)
    pause_id = stored_pause(store, user_id=CALLER_IDENTITY)
    store.consumed.add(pause_id)
    body = _resume_body(pause_id, [{"call_index": 0, "approve": True}])

    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=body)

    assert response.status_code == 409
    refusal = response.json()
    assert refusal["error"] == "PAUSE_ALREADY_DECIDED"
    assert refusal["message"] == "this pause was already decided — single use"
    assert response.text.find("data: ") == -1


def test_a_store_outage_at_the_gate_answers_503(tmp_path, monkeypatch):
    """The store did not answer: the honest 503 — never a 4xx that would
    read as a consumed or expired pause. Nothing was consumed."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    _runtime_with_store(model, tmp_path, monkeypatch, store)
    pause_id = stored_pause(store, user_id=CALLER_IDENTITY)
    store.fail_load = True
    body = _resume_body(pause_id, [{"call_index": 0, "approve": True}])

    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=body)

    assert response.status_code == 503
    assert response.json()["error"] == "pause_store_unavailable"


# ---------------------------------------------------------------------
# The turns: the bounded prior dialogue riding the request body
# ---------------------------------------------------------------------


def test_turns_accept_a_well_formed_dialogue(tmp_path, monkeypatch):
    grounded_script = multihop_turns(judge_reply='{"verdict": "grounded"}')
    model = ScriptedLoopModel(grounded_script)
    monkeypatch.setattr(app_module, "_RUNTIME", _runtime(model, tmp_path))
    # TEN turns — over the shipped 8-message bound — so the pin below kills
    # BOTH mutations: the re-bound dropped at the orchestrator (the raw ten
    # would arrive) and the turns pass-through dropped at the request
    # construction (nothing would arrive between system and question).
    turns = [{"role": "user" if i % 2 == 0 else "assistant", "content": f"t{i}"} for i in range(10)]
    with TestClient(app_module.app) as client:
        response = client.post(
            "/v1/runs",
            json={
                "question": "q",
                "deadline_ms": 1000,
                "context": CONTEXT,
                "turns": turns,
            },
        )
        assert response.status_code == 200
        # END-TO-END pin: the posted turns rode the whole chain — the
        # request surface → the orchestrator's re-bound (TRUNCATED to the
        # shipped 8, the most recent kept: t2..t9) → build_run_inputs → the
        # loop's messages between the system instruction and the question.
        # The scripted model captured the FIRST model request.
        assert model.requests[0]["messages"][1:-1] == [
            {"role": "user" if i % 2 == 0 else "assistant", "content": f"t{i}"} for i in range(2, 10)
        ]


def test_a_65_turn_history_is_truncated_not_refused(tmp_path, monkeypatch):
    # NO item ceiling at the request surface: the bound is TUNABLE
    # (AGENT_TURNS_MAX_MESSAGES) and truncation is authoritative — a
    # 65-turn dialogue is served (truncated to the shipped 8), never 422'd.
    model = ScriptedLoopModel(multihop_turns(judge_reply='{"verdict": "grounded"}'))
    monkeypatch.setattr(app_module, "_RUNTIME", _runtime(model, tmp_path))
    turns = [{"role": "user" if i % 2 == 0 else "assistant", "content": f"t{i}"} for i in range(65)]
    with TestClient(app_module.app) as client:
        response = client.post(
            "/v1/runs", json={"question": "q", "deadline_ms": 1000, "context": CONTEXT, "turns": turns}
        )
        assert response.status_code == 200
        bounded = model.requests[0]["messages"][1:-1]
        assert len(bounded) == 8
        assert bounded[0]["content"] == "t57"  # the oldest dropped are the FIRST
        assert bounded[-1]["content"] == "t64"  # the most recent survives


@pytest.mark.parametrize(
    "turns",
    [
        [{"role": "tool", "content": "x"}],  # a tool message is not a dialogue turn
        [{"role": "user", "content": "  "}],  # whitespace-only is empty
        [{"role": "user", "content": "x", "name": "extra"}],  # extra="forbid" per turn
    ],
)
def test_malformed_turns_are_a_422(turns):
    with TestClient(app_module.app) as client:
        response = client.post(
            "/v1/runs",
            json={
                "question": "q",
                "deadline_ms": 1000,
                "context": CONTEXT,
                "turns": turns,
            },
        )
        assert response.status_code == 422


def test_turns_default_to_empty(tmp_path, monkeypatch):
    """A request without turns runs exactly as today: the absence pin."""
    grounded_script = multihop_turns(judge_reply='{"verdict": "grounded"}')
    monkeypatch.setattr(app_module, "_RUNTIME", _runtime(ScriptedLoopModel(grounded_script), tmp_path))
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json={"question": "q", "deadline_ms": 1000, "context": CONTEXT})
        assert response.status_code == 200


# ---------------------------------------------------------------------
# The stream: the seam envelope, then the terminal usage record
# ---------------------------------------------------------------------


def test_the_stream_carries_the_seam_envelope_then_the_usage_record(tmp_path, monkeypatch):
    grounded_script = multihop_turns(judge_reply='{"verdict": "grounded"}')
    monkeypatch.setattr(app_module, "_RUNTIME", _runtime(ScriptedLoopModel(grounded_script), tmp_path))
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)
    assert response.headers["content-type"].startswith("text/event-stream")

    frames = _frames(response)
    assert [frame.get("kind") for frame in frames[:-1]] == [
        "run_started",
        "tool_call_started",
        "tool_call_finished",
        "tool_call_started",
        "tool_call_finished",
        "text_message_started",
        "text_message_content",
        "text_message_finished",
        "verdict",  # after the last chunk-projecting event, before the terminal
        "run_finished",
    ]
    for frame in frames[:-1]:
        assert set(frame) == {"run_id", "call_id", "seq", "kind", "payload"}
        assert frame["kind"] not in BFF_FRAME_NAMES  # the seam never speaks the client dialect
    assert [frame["seq"] for frame in frames[:-1]] == list(range(10))

    # The verdict frame is the tri-state projection the BFF maps onto the
    # client frames: the pinned metadata fields plus the citation set.
    # (frames[-1] is the usage record; frames[-2] the terminal event.)
    verdict = frames[-3]["payload"]
    assert verdict["grounding_status"] == "grounded"
    assert verdict["is_grounded"] is True
    assert verdict["translation_mode"] == "none"
    assert verdict["policy"] == "verdict-marked"
    assert verdict["judge"]["outcome"] == "completed"
    assert verdict["citations"]  # the delivered set rides the payload
    assert verdict["marking"] == {"required": False, "reason": None}

    usage = frames[-1]["usage_record"]
    assert set(frames[-1]) == {"usage_record"}
    assert set(usage) == {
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
    assert usage["outcome"] == "answered"
    assert usage["run_id"] == frames[0]["run_id"]
    assert usage["aux_model_calls"] == 1  # the grounding judge, tallied separately
    assert usage["language"] == "fr"  # the request's UI locale rides the record
    assert usage["injection_findings"] == 0  # a clean run records no attempt
    assert usage["abstention_reason"] is None  # a successful search fires no sink
    assert usage["pipeline_id"] is None  # a simple run names no pipeline


def test_the_verdict_projects_citations_onto_the_frontend_source_documents_shape(tmp_path, monkeypatch):
    """The delivered citations ride the verdict payload projected
    onto the exact envelope variants the frontend citation mapping reads —
    the run surface serves them, the BFF's frame writer forwards them."""
    grounded_script = multihop_turns(judge_reply='{"verdict": "grounded"}')
    monkeypatch.setattr(app_module, "_RUNTIME", _runtime(ScriptedLoopModel(grounded_script), tmp_path))
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json={key: value for key, value in BODY.items() if key != "language"})
    frames = _frames(response)

    verdict = frames[-3]["payload"]
    assert verdict["grounding_status"] == "grounded"
    assert verdict["source_documents"] == [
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
    # No language on the request: the record says so, never a guessed locale.
    assert frames[-1]["usage_record"]["language"] is None
    assert frames[-1]["usage_record"]["preparation_status"] is None


def test_the_first_request_builds_the_runtime_once_off_the_event_loop(monkeypatch):
    """The lazy build runs in the build pool (never the event loop) and once
    under concurrency: two simultaneous first requests share one build."""
    import threading

    builds: list[str] = []

    def slow_build(env=None):
        builds.append(threading.current_thread().name)
        import time

        time.sleep(0.1)  # wide enough that both callers find the build in flight
        return "the-runtime"

    monkeypatch.setattr(app_module, "_build_orchestrator", slow_build)
    # monkeypatch restores the singleton at teardown, so later tests rebuild
    # their own runtime.
    monkeypatch.setattr(app_module, "_RUNTIME", None)

    async def scenario():
        return await asyncio.gather(app_module._runtime_off_loop(), app_module._runtime_off_loop())

    assert asyncio.run(scenario()) == ["the-runtime", "the-runtime"]
    # Once, and not on the loop's thread: the build pool's own worker ran it.
    assert len(builds) == 1
    assert builds[0] != threading.main_thread().name


def test_the_app_assembly_wires_preparation_into_the_run_surface(tmp_path, monkeypatch):
    """The real `_build_orchestrator` assembly carries the preparer factory:
    a run through POST /v1/runs searches THROUGH preparation (the prepared
    query reaches the port) and the usage record carries the preparation
    status — deleting the wiring reds here, not silently."""
    for knob in REQUIRED_KNOBS:
        monkeypatch.setenv(knob, "5000")
    monkeypatch.setenv(
        "AGENT_TOOL_CATALOG_PATH",
        str(SHIPPED_CATALOG),
    )

    class ScriptedPreparer:
        def __init__(self):
            self.calls: list = []

        async def prepare(self, text, source_language=None):
            self.calls.append(text)
            return PreparationResult(
                status=QueryPreparationStatus.TRANSLATED,
                query=PreparedQuery(
                    text="the prepared english query", preparation_status=QueryPreparationStatus.TRANSLATED
                ),
                history_text="the prepared english query",
                language="FR",
            )

    preparer = ScriptedPreparer()

    def fake_factory(transport, env=None):
        return lambda monitor, language=None: preparer

    monkeypatch.setattr(app_module, "build_preparer_factory", fake_factory)
    port = fake_port()
    monkeypatch.setattr(
        app_module,
        "build_stateless_adapters",
        # The document repository and the OKF server, through their ports:
        # the citation cards carry the documents' and the concepts' names.
        lambda env=None: adapters_stub(executor=port),
    )
    monkeypatch.setattr(app_module, "build_admission_lane", lambda env=None: LocalLane(1))
    monkeypatch.setattr(app_module, "build_pause_store", lambda env=None: FakePauseStore())
    monkeypatch.setattr(app_module, "build_run_store", lambda env=None: FakeRunStore())
    monkeypatch.setattr(
        app_module,
        "VllmModelClient",
        lambda config, transport=None: ScriptedLoopModel(multihop_turns(judge_reply='{"verdict": "grounded"}')),
    )
    monkeypatch.setattr(app_module, "_RUNTIME", None)
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)

    assert response.status_code == 200
    frames = _frames(response)
    assert frames[-1]["usage_record"]["outcome"] == "answered"
    assert frames[-1]["usage_record"]["preparation_status"] == "translated"
    assert preparer.calls == ["q"]  # the search's query went through preparation
    assert port.search_calls[0]["request"].query.text == "the prepared english query"
    assert port.search_calls[0]["request"].query.preparation_status == QueryPreparationStatus.TRANSLATED


def test_a_whitespace_only_language_records_none(tmp_path, monkeypatch):
    grounded_script = multihop_turns(judge_reply='{"verdict": "grounded"}')
    monkeypatch.setattr(app_module, "_RUNTIME", _runtime(ScriptedLoopModel(grounded_script), tmp_path))
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json={**BODY, "language": "   "})
    frames = _frames(response)
    assert frames[-1]["usage_record"]["language"] is None  # trimmed to nothing, never a blank locale


def test_a_budget_hit_ends_the_stream_honestly_with_no_answer_text(tmp_path, monkeypatch):
    exhausted = replace(orchestrator_config(), max_model_calls=1)
    lane = LocalLane(1)
    catalog = load_catalog(
        SHIPPED_CATALOG,
        served_names={DocumentToolSource.source_id: DocumentToolSource.served_tool_names},
        ceiling=exhausted.operation_budget,
        declarations={
            "document": SourceDeclaration(egress_classes=DocumentToolSource.egress_classes),
            "mcp": SourceDeclaration(
                egress_classes=McpToolSource.egress_classes,
                server_scoped=McpToolSource.server_scoped,
                approval_capable=McpToolSource.approval_capable,
            ),
        },
    )
    monkeypatch.setattr(
        app_module,
        "_RUNTIME",
        RequestOrchestrator(
            config=exhausted,
            lane=lane,
            model_client=ScriptedLoopModel(multihop_turns(answer="a fabricated answer")),
            tool_source_factory=build_tool_source_factory(
                catalog=catalog,
                declared_sources=(
                    DeclaredSource(
                        source_id=DocumentToolSource.source_id,
                        served_tool_names=DocumentToolSource.served_tool_names,
                        build=partial(DocumentToolSource.from_bundle, lambda context, bearer: fake_port()),
                    ),
                ),
            ),
            metadata_source=FakeMetadataSource(),
            concept_source=FakeConceptSource(),
            scope_resolver=FakeScopeResolver(),
        ),
    )
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)

    frames = _frames(response)
    assert frames[-2]["kind"] == "run_error"
    assert frames[-2]["payload"]["code"] == "budget_exhausted"
    assert frames[-1]["usage_record"]["outcome"] == "budget_exhausted"
    assert frames[-1]["usage_record"]["model_calls"] == 1
    # Honest terminal: the spent answer never rode the stream.
    assert "a fabricated answer" not in response.text


# ---------------------------------------------------------------------
# The failure path: the record rides the stream BEFORE the failure travels
# ---------------------------------------------------------------------


class _FailingOrchestrator:
    """The seam's contract double: a run that fails AFTER registering its
    usage record — the refusal paths' shape. The registry is keyed by the
    run id and a take REMOVES its entry (the orchestrator's contract), so
    a seam that asked for another run's record gets nothing."""

    def __init__(self, record: RunUsageRecord) -> None:
        self._records: dict[str, RunUsageRecord] = {record.run_id: record}

    async def run(self, request, sink=None, lease=None, resumed=None, rearm_note=None):
        from agent.events import AgentEvent

        if sink is not None:
            sink(AgentEvent(run_id="run-fail", call_id=None, seq=0, kind="run_started", payload={}))
        raise RuntimeError("the run failed on a refusal")

    def take_usage_record(self, run_id: str):
        return self._records.pop(run_id, None)

    @asynccontextmanager
    async def admit(self):
        yield None


def _usage_record(run_id: str = "run-fail") -> RunUsageRecord:
    return RunUsageRecord(
        run_id=run_id,
        outcome="error",
        steps=1,
        model_calls=1,
        aux_model_calls=0,
        tool_calls=0,
        evidence_bytes=0,
        prompt_tokens=100,
        completion_tokens=10,
        wall_clock_seconds=0.5,
        error="the refusal",
        language="fr",
        preparation_status=None,
        abstention_reason=None,
        injection_findings=0,
        pipeline_id=None,
    )


def test_the_seam_emits_the_usage_record_before_the_failure_travels(tmp_path):
    """A run that ends on a refusal still owes the client its usage record:
    the record rides the stream BEFORE the failure reaches the client — the
    cost of the run is real, and the counter-metrics must see it.

    The failure the client sees is the ORCHESTRATOR's failure: the
    assertion names it, so a seam that swallowed the failure (or rewrapped
    it) would fail here instead of passing on some other RuntimeError."""
    orchestrator = _FailingOrchestrator(_usage_record())
    request = app_module.AgentRunRequest(
        question="q",
        deadline_ms=5000,
        context=DERIVED_CONTEXT,
        caller_identity=CALLER_IDENTITY,
        bearer=None,
    )

    async def scenario():
        admit_ctx = orchestrator.admit()
        await admit_ctx.__aenter__()
        gen = app_module._run_stream(orchestrator, request, admit_ctx)
        frames = []
        with pytest.raises(RuntimeError) as failed:
            async for frame in gen:
                frames.append(json.loads(frame[len("data: ") :]))
        return frames, str(failed.value)

    frames, failure = asyncio.run(scenario())
    assert "the run failed on a refusal" in failure
    assert [f["usage_record"]["outcome"] for f in frames if "usage_record" in f] == ["error"]
    assert [f["usage_record"]["run_id"] for f in frames if "usage_record" in f] == ["run-fail"]


def test_the_usage_frame_precedes_the_persist(tmp_path):
    """The terminal usage frame rides the stream while the episodic write is
    still in flight: the answer's stream never waits on the store.

    The persist is SCHEDULED, not awaited (the memory_timeout_ms
    contract), so the frame is out before the store has been written — and
    the write lands afterwards, on the drain. A persist awaited inline
    would put the store's latency between the answer and its frame, and
    this pin turns red."""
    store = FakeMemoryStore()
    real_write = store.write
    gate = None
    order: list[str] = []

    async def slow_write(items, budget):
        # The write completes only when the gate opens, and the gate opens
        # only after the frame has been seen. The wait is BOUNDED, so a
        # seam that AWAITS the persist inline fails this pin instead of
        # hanging the suite.
        await asyncio.wait_for(gate.wait(), timeout=2)
        await real_write(items, budget)
        order.append("write")

    orchestrator = _runtime(
        ScriptedLoopModel(multihop_turns(answer="the answer", judge_reply='{"verdict": "grounded"}')),
        tmp_path,
        memory_store=store,
        legacy_graph_name="GRAPH",
    )
    request = app_module.AgentRunRequest(
        question="q",
        deadline_ms=5000,
        context=DERIVED_CONTEXT,
        caller_identity=CALLER_IDENTITY,
        bearer=None,
    )

    async def scenario():
        nonlocal gate
        gate = asyncio.Event()
        store.write = slow_write
        admit_ctx = orchestrator.admit()
        await admit_ctx.__aenter__()
        gen = app_module._run_stream(orchestrator, request, admit_ctx)
        frames = []
        async for frame in gen:
            parsed = json.loads(frame[len("data: ") :])
            if "usage_record" in parsed:
                order.append("frame")
            frames.append(parsed)
        # The frame is out, the write is not: the stream never waited on
        # the store.
        assert [f["usage_record"]["outcome"] for f in frames if "usage_record" in f] == ["answered"]
        assert order == ["frame"]
        assert store.written == []
        gate.set()
        await orchestrator.drain_background_persists()
        return frames

    asyncio.run(scenario())
    assert order == ["frame", "write"]
    assert len(store.written) == 1


def test_the_shutdown_drains_the_pending_persists(monkeypatch):
    """The drain is a PRODUCTION seam, not a test-only hook: the app's
    shutdown joins the persists a run left pending, so a write in flight
    when the process stops gets the shutdown grace's time — a chance, not
    a guarantee — instead of being cancelled with the loop."""
    drained: list[str] = []

    class _DrainingRuntime:
        async def drain_background_persists(self):
            drained.append("drained")

    monkeypatch.setattr(app_module, "_RUNTIME", _DrainingRuntime())

    async def _no_discovery(env):
        return {}

    # The lifespan's startup discovers MCP servers from the process
    # environment: stubbed here so the pin never dials a server a
    # developer's exported knobs name, and never disturbs the discovery
    # cache the rest of the suite reads.
    monkeypatch.setattr(app_module, "_discover_mcp_servers", _no_discovery)

    async def scenario():
        async with app_module.lifespan(app_module.app):
            pass

    asyncio.run(scenario())
    assert drained == ["drained"]


def test_a_stream_closed_before_any_terminal_re_arms_the_pause(tmp_path, monkeypatch):
    """The net under the run's own re-arm: a resumed stream that exits
    BEFORE the run delivered any terminal — a client disconnect whose
    cancel lands before the run task's first step, so the run's own
    CancelledError handler never executes — leaves the pause DECIDABLE:
    the generator's teardown re-arms it under the segment's nonce."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator = _runtime(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store, user_id=CALLER_IDENTITY)
    request = app_module.AgentRunRequest(
        question="q",
        deadline_ms=5000,
        context=DERIVED_CONTEXT,
        caller_identity=CALLER_IDENTITY,
        bearer=None,
        resume=ResumeBody.model_validate({"pause_id": pause_id, "decisions": [{"call_index": 0, "approve": True}]}),
    )

    # The run itself never gets to execute: stuck at its first step, with
    # no handler of its own to re-arm. (A coroutine replaced on the
    # instance isolates exactly the generator-level net.)
    async def stuck(*args, **kwargs):
        await asyncio.Event().wait()

    monkeypatch.setattr(orchestrator, "run", stuck)

    asyncio.run(cancel_resumed_stream(orchestrator, request, store, pause_id))
    assert pause_id not in store.consumed  # the net re-armed it


def test_the_net_stands_down_when_the_runs_own_handler_re_armed(tmp_path, monkeypatch):
    """#2855: the cancelled run's own CancelledError handler re-arms the
    pause, and in the gap before the generator's teardown a retry decision
    can pass the gate and consume the record AGAIN. The net's second
    unconsume must not flip THAT fresh consume — the decision is the
    retry's run's now. The note the handler set on its LANDED re-arm
    stands the net down; a record consumed by the retry stays consumed."""
    model = HangingLoopModel({})
    store = FakePauseStore()
    # The MCP runtime: book_slot is genuinely declared, so the resumed
    # segment's pre-step dispatches (the plain catalog refuses the entry)
    # and the run hangs at its first model call.
    orchestrator = _mcp_runtime(model, tmp_path, RecordingSchedulerAdapter(), pause_store=store)
    pause_id = stored_pause(store, user_id=CALLER_IDENTITY)
    request = app_module.AgentRunRequest(
        question="q",
        deadline_ms=5000,
        context=DERIVED_CONTEXT,
        caller_identity=CALLER_IDENTITY,
        bearer=None,
        resume=ResumeBody.model_validate({"pause_id": pause_id, "decisions": [{"call_index": 0, "approve": True}]}),
    )
    # The retry decision's gate consume lands in the gap between the
    # handler's re-arm and the generator's teardown: the wrapper injects
    # it the moment the handler's own re-arm lands, so the record is
    # consumed again — by a NEW decision — before the net can look.
    real_unconsume = store.unconsume
    rearm_calls = 0
    injected = False

    async def handler_rearm_then_retry_consumes(unconsume_pause_id, unconsume_nonce):
        nonlocal rearm_calls, injected
        rearm_calls += 1
        re_armed = await real_unconsume(unconsume_pause_id, unconsume_nonce)
        if re_armed and rearm_calls == 1:
            injected = await store.consume(unconsume_pause_id, unconsume_nonce)
        return re_armed

    monkeypatch.setattr(store, "unconsume", handler_rearm_then_retry_consumes)

    # The run reaches its first model call and hangs there; the
    # cancellation lands INSIDE the governed run, so the run's own
    # handler executes (this is the path the plain-net test excludes).
    asyncio.run(cancel_resumed_stream(orchestrator, request, store, pause_id))

    assert injected  # the retry's consume landed in the gap
    assert pause_id in store.consumed  # the fresh consume STANDS — the net never flipped it
    assert rearm_calls == 1  # the handler re-armed; the net stood down


def test_the_net_still_tries_when_the_handler_re_arm_landed_nothing(tmp_path, monkeypatch):
    """The corrected contract (#2855 review): the note's flag marks a
    LANDED re-arm — a handler re-arm that answered False (matched nothing,
    or the write's outcome unobserved) leaves the record's state unsettled,
    and the net is the designated fallback: it still re-arms. A flag set on
    any store answer would stand the net down against a record that may
    still be consumed — stranding the decision at 409 until the TTL."""
    model = HangingLoopModel({})
    store = FakePauseStore()
    orchestrator = _mcp_runtime(model, tmp_path, RecordingSchedulerAdapter(), pause_store=store)
    pause_id = stored_pause(store, user_id=CALLER_IDENTITY)
    request = app_module.AgentRunRequest(
        question="q",
        deadline_ms=5000,
        context=DERIVED_CONTEXT,
        caller_identity=CALLER_IDENTITY,
        bearer=None,
        resume=ResumeBody.model_validate({"pause_id": pause_id, "decisions": [{"call_index": 0, "approve": True}]}),
    )
    real_rearm = orchestrator.rearm_pause
    rearm_calls = 0

    async def handler_false_then_net_real(segment):
        nonlocal rearm_calls
        rearm_calls += 1
        if rearm_calls == 1:
            return False  # the handler's re-arm matched nothing (or was unobserved)
        return await real_rearm(segment)

    monkeypatch.setattr(orchestrator, "rearm_pause", handler_false_then_net_real)

    asyncio.run(cancel_resumed_stream(orchestrator, request, store, pause_id))

    assert rearm_calls == 2  # the handler answered False; the net tried anyway
    assert pause_id not in store.consumed  # the net's re-arm landed — the decision stays decidable


def test_the_net_still_tries_when_the_handler_re_arm_raised(tmp_path, monkeypatch):
    """The third unsettled outcome (#2855 review): the handler's re-arm
    RAISED (a store failure during the unwind leaves the note unset), so
    the record's state is not settled and the net must still re-arm. A
    flag set on any store answer, rather than only on a LANDED one, would
    stand the net down here and strand the decision at 409 until the TTL."""
    model = HangingLoopModel({})
    store = FakePauseStore()
    orchestrator = _mcp_runtime(model, tmp_path, RecordingSchedulerAdapter(), pause_store=store)
    pause_id = stored_pause(store, user_id=CALLER_IDENTITY)
    request = app_module.AgentRunRequest(
        question="q",
        deadline_ms=5000,
        context=DERIVED_CONTEXT,
        caller_identity=CALLER_IDENTITY,
        bearer=None,
        resume=ResumeBody.model_validate({"pause_id": pause_id, "decisions": [{"call_index": 0, "approve": True}]}),
    )
    real_rearm = orchestrator.rearm_pause
    rearm_calls = 0

    async def handler_raises_then_net_real(segment):
        nonlocal rearm_calls
        rearm_calls += 1
        if rearm_calls == 1:
            raise RuntimeError("pause store write failed")
        return await real_rearm(segment)

    monkeypatch.setattr(orchestrator, "rearm_pause", handler_raises_then_net_real)

    asyncio.run(cancel_resumed_stream(orchestrator, request, store, pause_id))

    assert rearm_calls == 2  # the handler raised; the net tried anyway
    assert pause_id not in store.consumed  # the net's re-arm landed — the decision stays decidable


def test_a_terminal_yielded_to_the_transport_stands_consumed(tmp_path, monkeypatch):
    """The delivered-terminal invariant at the exact yield: a disconnect
    processed while the generator is SUSPENDED AT THE TERMINAL's yield
    (the frame was handed to the transport) must NOT re-arm — the
    decision produced its outcome. saw_terminal marks BEFORE the yield:
    the handoff, not the resume, is the delivery."""
    model = ScriptedLoopModel(
        (ModelTurn(content="answered"),),
    )
    store = FakePauseStore()
    orchestrator = _runtime(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store, user_id=CALLER_IDENTITY)
    request = app_module.AgentRunRequest(
        question="q",
        deadline_ms=5000,
        context=DERIVED_CONTEXT,
        caller_identity=CALLER_IDENTITY,
        bearer=None,
        resume=ResumeBody.model_validate({"pause_id": pause_id, "decisions": [{"call_index": 0, "approve": True}]}),
    )

    async def scenario():
        resumed = await orchestrator.resume_segment(request)
        admit_ctx = orchestrator.admit()
        await admit_ctx.__aenter__()
        gen = app_module._run_stream(orchestrator, request, admit_ctx, resumed=resumed)
        # Step the generator frame by frame; stop AT the terminal's yield
        # (the frame is computed and in the caller's hands — the
        # transport has it), then close: the disconnect processed before
        # the generator resumes.
        saw_terminal_frame = False
        while True:
            frame = await gen.__anext__()
            if '"run_finished"' in frame or '"run_error"' in frame:
                saw_terminal_frame = True
                break
            await asyncio.sleep(0)
        assert saw_terminal_frame
        await gen.aclose()  # the disconnect closes the generator here

    asyncio.run(scenario())

    assert pause_id in store.consumed  # the delivered terminal stands consumed


def test_a_cancel_landing_inside_the_gate_re_arms_the_pause(tmp_path, monkeypatch):
    """The window the consume opens INSIDE the gate: the record is
    consumed before the gate returns its segment. A cancellation of the
    CALLER landing while the consume runs (the adapter's to_thread write
    in flight) must re-arm — the pause can never strand between the
    consume and a run that never started. The consume runs in its own
    task (the gate holds the handle), so the caller's cancellation does
    not kill the write: the guard waits for the committed outcome and
    re-arms against it."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator = _runtime(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store, user_id=CALLER_IDENTITY)
    request = app_module.AgentRunRequest(
        question="q",
        deadline_ms=5000,
        context=DERIVED_CONTEXT,
        caller_identity=CALLER_IDENTITY,
        bearer=None,
        resume=ResumeBody.model_validate({"pause_id": pause_id, "decisions": [{"call_index": 0, "approve": True}]}),
    )
    real_consume = store.consume

    async def slow_consume(pause_id_arg, nonce_arg):
        await asyncio.sleep(0.01)  # the write in flight when the cancel lands
        return await real_consume(pause_id_arg, nonce_arg)

    monkeypatch.setattr(store, "consume", slow_consume)

    async def scenario():
        task = asyncio.ensure_future(orchestrator.resume_segment(request))
        await asyncio.sleep(0)  # the gate reaches its consume await
        task.cancel()  # targets the CALLER task — the write survives it
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())

    assert pause_id not in store.consumed  # the gate's own guard re-armed it


def test_a_cancel_at_the_gate_await_after_the_consume_re_arms(tmp_path, monkeypatch):
    """The sibling window: the consume has ALREADY completed when the
    caller's cancellation delivers at the gate's await — the outcome is
    in hand, so the guard re-arms without waiting for any worker."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator = _runtime(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store, user_id=CALLER_IDENTITY)
    request = app_module.AgentRunRequest(
        question="q",
        deadline_ms=5000,
        context=DERIVED_CONTEXT,
        caller_identity=CALLER_IDENTITY,
        bearer=None,
        resume=ResumeBody.model_validate({"pause_id": pause_id, "decisions": [{"call_index": 0, "approve": True}]}),
    )

    async def scenario():
        task = asyncio.ensure_future(orchestrator.resume_segment(request))
        await asyncio.sleep(0)  # the gate consumes (inline fake) and reaches its await
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())

    assert pause_id not in store.consumed  # the completed outcome re-armed it


def test_the_rearm_waits_for_the_inflight_consume_before_flipping(tmp_path, monkeypatch):
    """The race the guard must not lose: the cancellation delivers while
    the consume's write is STILL IN FLIGHT (the to_thread worker keeps
    running). An unconsume issued before that write commits matches
    nothing — and the delayed consume lands afterwards, stranding the
    record consumed with no run. The guard WAITS for the consume's
    outcome, then re-arms against the committed state."""
    model = ScriptedLoopModel((ModelTurn(content="never reached"),))
    store = FakePauseStore()
    orchestrator = _runtime(model, tmp_path, pause_store=store)
    pause_id = stored_pause(store, user_id=CALLER_IDENTITY)
    request = app_module.AgentRunRequest(
        question="q",
        deadline_ms=5000,
        context=DERIVED_CONTEXT,
        caller_identity=CALLER_IDENTITY,
        bearer=None,
        resume=ResumeBody.model_validate({"pause_id": pause_id, "decisions": [{"call_index": 0, "approve": True}]}),
    )
    real_consume = store.consume
    started = asyncio.Event()
    release = asyncio.Event()

    async def slow_consume(pause_id_arg, nonce_arg):
        started.set()
        await release.wait()  # the write is IN FLIGHT — not yet committed
        return await real_consume(pause_id_arg, nonce_arg)

    async def consume_in_worker(pause_id_arg, nonce_arg):
        # The real adapter runs the write in a to_thread WORKER: the
        # awaiting caller dies at the cancellation, the worker finishes
        # and commits. A SEPARATE TASK behind a shield = that semantics
        # in the fake (a cancelled await inside the same frame would kill
        # the write with it — unfaithful).
        worker = asyncio.ensure_future(slow_consume(pause_id_arg, nonce_arg))
        return await asyncio.shield(worker)

    monkeypatch.setattr(store, "consume", consume_in_worker)

    async def scenario():
        task = asyncio.ensure_future(orchestrator.resume_segment(request))
        await started.wait()
        # The write lands a few milliseconds AFTER the cancel delivers:
        # the losing race — an immediate unconsume matches nothing (the
        # record is not consumed yet), then the delayed commit lands and
        # strands the record. The fixed guard WAITS for the commit first.
        asyncio.get_running_loop().call_later(0.01, release.set)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        # The to_thread worker outlives the cancelled caller: give it its
        # loop time to land the write.
        await asyncio.sleep(0.05)

    asyncio.run(scenario())

    assert pause_id not in store.consumed  # the re-arm followed the commit, not raced it


def test_a_disconnected_client_cancels_the_run_and_releases_the_slot(tmp_path, monkeypatch):
    recorder: dict = {}
    orchestrator = _runtime(HangingLoopModel(recorder), tmp_path)
    request = app_module.AgentRunRequest(
        question="q",
        deadline_ms=5000,
        context=DERIVED_CONTEXT,
        caller_identity=CALLER_IDENTITY,
        bearer=None,
    )
    seen_frames: list[str] = []

    async def scenario():
        admit_ctx = orchestrator.admit()
        await admit_ctx.__aenter__()
        gen = app_module._run_stream(orchestrator, request, admit_ctx)
        task = asyncio.ensure_future(drain(gen, seen_frames))
        while "started" not in recorder:
            await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        # The disconnect closed the generator mid-stream: the cancellations
        # settle, then NOTHING stays pending on the loop — the re-armed
        # queue getter must not outlive the stream as a leaked waiter.
        await asyncio.sleep(0.05)
        leaked = [t for t in asyncio.all_tasks() if t is not asyncio.current_task() and not t.done()]
        assert leaked == []
        # The released slot admits the successor immediately.
        async with orchestrator.admit():
            pass

    asyncio.run(scenario())

    assert recorder["cancelled_in_flight"] is True  # the cancellation reached the in-flight model call
    assert seen_frames == ["run_started"]  # no terminal event for a cancelled run


def test_a_disconnected_streaming_response_abandons_the_thread_backed_run_promptly(tmp_path):
    """The PRODUCTION disconnect path, at the layer the venue runs: the
    response is a Starlette ``StreamingResponse`` under anyio, and the
    client's disconnect arrives as ``http.disconnect`` on the receive
    callable — not as a plain asyncio cancellation of the consuming
    task. The contract here: the run task is DEAD and the slot ADMITS a
    successor within a bounded window of the disconnect, without
    joining the orphaned executor thread (whose await cancels
    promptly; only a shield-join teardown would wait it out — the
    regression this bound goes red on). The venue zombie's own park
    (the drivers' sync build) is the driver tests' pin."""

    async def scenario():
        recorder: dict = {}
        orchestrator = _runtime(ThreadBackedLoopModel(recorder), tmp_path)
        request = app_module.AgentRunRequest(
            question="q",
            deadline_ms=15000,
            context=DERIVED_CONTEXT,
            caller_identity=CALLER_IDENTITY,
            bearer=None,
        )
        admit_ctx = orchestrator.admit()
        await admit_ctx.__aenter__()
        response = app_module.StreamingResponse(
            app_module._run_stream(orchestrator, request, admit_ctx), media_type="text/event-stream"
        )

        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "method": "POST",
            "path": "/v1/runs",
            "headers": [],
        }
        disconnected = asyncio.Event()

        async def receive():
            # The client: the body's message, then the disconnect — the
            # event uvicorn delivers when the TCP peer vanishes. The
            # response's own listener loops on receive until it reads it.
            if not disconnected.is_set():
                disconnected.set()
                return {"type": "http.request", "body": b"", "more_body": False}
            await asyncio.sleep(0.05)  # one beat after the first frame
            return {"type": "http.disconnect"}

        sent: list[dict] = []

        async def send(message):
            sent.append(message)

        app_task = asyncio.ensure_future(response(scope, receive, send))
        await wait_for_record(recorder, "thread_started")
        # The disconnect message was consumed above; give the response's
        # own listener a beat to see it, then measure the run's death.
        disconnect_at = asyncio.get_running_loop().time()
        while not app_task.done():
            if asyncio.get_running_loop().time() - disconnect_at > 1.0:
                app_task.cancel()
                with suppress(asyncio.CancelledError):
                    await app_task
                raise AssertionError("the run outlived the client disconnect by more than the bounded window")
            await asyncio.sleep(0.05)
        # The slot admits the successor: the lane is free.
        async with orchestrator.admit():
            pass
        app_task.cancel()
        with suppress(asyncio.CancelledError):
            await app_task
        # The frame discipline: a cancelled run carries run_started and
        # NO terminal — no run_finished text, no usage record rode the wire.
        bodies = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
        assert b"run_started" in bodies
        assert b"run_finished" not in bodies
        assert b"usage_record" not in bodies

    asyncio.run(scenario())


def test_a_thread_backed_model_call_is_abandoned_not_joined(tmp_path):
    """The teardown discipline over an executor-backed model call: the
    await cancels promptly (the thread is orphaned), and the contract
    pins what a regression would break — a teardown that JOINS the
    orphaned thread holds the admission slot for the call's whole
    runtime. The unwind bound goes red on exactly that; the slot admits
    the successor; the orphan's result lands discarded and the orphan is
    still mid-flight at the instant the run died."""
    recorder: dict = {}
    orchestrator = _runtime(ThreadBackedLoopModel(recorder), tmp_path)
    request = app_module.AgentRunRequest(
        question="q",
        deadline_ms=15000,
        context=DERIVED_CONTEXT,
        caller_identity=CALLER_IDENTITY,
        bearer=None,
    )
    seen_frames: list[str] = []

    async def scenario():
        admit_ctx = orchestrator.admit()
        await admit_ctx.__aenter__()
        gen = app_module._run_stream(orchestrator, request, admit_ctx)
        task = asyncio.ensure_future(drain(gen, seen_frames))
        await wait_for_record(recorder, "thread_started")
        # The disconnect: the stream's consumer is cancelled while the
        # thread call is mid-flight.
        task.cancel()
        unwind_started = asyncio.get_running_loop().time()
        with pytest.raises(asyncio.CancelledError):
            await task
        unwind_seconds = asyncio.get_running_loop().time() - unwind_started
        # The unwind must not have waited for the thread (its call runs
        # one and a half seconds); bounded here at 0.6.
        assert unwind_seconds < 0.6, f"the unwind waited {unwind_seconds:.2f}s for the orphaned thread call"
        # Mid-flight at death: the orphan had not finished when the run
        # ended — abandonment, not a joined completion.
        assert recorder.get("thread_done") is None
        # The released slot admits the successor while the thread sleeps.
        async with orchestrator.admit():
            pass
        # The orphan completes alone (abandoned, not killed) — a bounded
        # leak check, not the assertion's subject.
        for _ in range(80):
            if recorder.get("thread_done"):
                break
            await asyncio.sleep(0.05)
        assert recorder.get("thread_done") is True

    asyncio.run(scenario())

    assert seen_frames == ["run_started"]  # no terminal event for a cancelled run


def test_the_slot_stays_held_while_the_cancelled_run_unwinds(tmp_path):
    """The admission claim wraps the cancelled run's WHOLE teardown: while
    the in-flight model call is still aborting (the disconnect's
    cancellation is unwinding), every lane slot is still held and a
    successor run is refused — the released slot must never admit the next
    run while the dying one is still racing it for the model endpoint."""
    recorder: dict = {"release_unwind": asyncio.Event()}
    orchestrator = _runtime(SlowUnwindLoopModel(recorder), tmp_path)
    request = app_module.AgentRunRequest(
        question="q",
        deadline_ms=5000,
        context=DERIVED_CONTEXT,
        caller_identity=CALLER_IDENTITY,
        bearer=None,
    )

    async def scenario():
        admit_ctx = orchestrator.admit()
        await admit_ctx.__aenter__()
        gen = app_module._run_stream(orchestrator, request, admit_ctx)
        task = asyncio.ensure_future(drain(gen))
        while "started" not in recorder:
            await asyncio.sleep(0.01)
        task.cancel()
        while "unwinding" not in recorder:
            await asyncio.sleep(0.01)
        # The cancelled run is mid-unwind: the slot is still held.
        with pytest.raises(AdmissionRefused):
            async with orchestrator.admit():
                pass
        recorder["release_unwind"].set()
        while "unwound" not in recorder:
            await asyncio.sleep(0.01)
        with pytest.raises(asyncio.CancelledError):
            await task
        # The run has fully terminated: the slot admits the successor.
        async with orchestrator.admit():
            pass

    asyncio.run(scenario())


# ---------------------------------------------------------------------
# The web-search knob pair: the second declared source, the shipped
# posture, and the half-wired deployment's honest 503
# ---------------------------------------------------------------------


def _catalog_entry(name, source, egress):
    """One catalog entry of the shipped shape — the tmp catalog's builder."""
    return {
        "name": name,
        "source": source,
        "server": None,
        "tool": None,
        "allow": True,
        "risk": "read",
        "requires_approval": False,
        "egress": egress,
        "scopes": [],
    }


def _assembled_app(monkeypatch, tmp_path, *, web_pair=False):
    """The real `_build_orchestrator` over fakes, with (or without) the
    web-search knob pair set. Returns the ScriptedLoopModel so the test can
    read the tool definitions the model was told."""
    for knob in REQUIRED_KNOBS:
        monkeypatch.setenv(knob, "5000")
    if web_pair:
        # The THREE-entry catalog is the test's OWN tmp file — NEVER the
        # shipped one (it is frozen at two tools; D4/G4): the knob points
        # at the copy this test wrote.
        catalog_path = tmp_path / "tool-catalog-web.json"
        catalog_path.write_text(
            json.dumps(
                {
                    "version": 2,
                    "tools": [
                        _catalog_entry("search_knowledge", "document", "internal"),
                        _catalog_entry("read_source", "document", "internal"),
                        _catalog_entry("web_search", "web", "open_web"),
                    ],
                }
            ),
            encoding="utf-8",
        )
        monkeypatch.setenv("AGENT_TOOL_CATALOG_PATH", str(catalog_path))
        monkeypatch.setenv("AGENT_SEARXNG_URL", "http://searxng:8080")
        monkeypatch.setenv("PII_SERVICE_URL", "http://pii-service:8000")
    else:
        monkeypatch.setenv("AGENT_TOOL_CATALOG_PATH", str(SHIPPED_CATALOG))
    model = ScriptedLoopModel(multihop_turns(answer="the answer", judge_reply='{"verdict": "grounded"}'))
    monkeypatch.setattr(
        app_module,
        "build_stateless_adapters",
        lambda env=None: adapters_stub(executor=fake_port()),
    )
    monkeypatch.setattr(app_module, "build_admission_lane", lambda env=None: LocalLane(1))
    monkeypatch.setattr(app_module, "build_pause_store", lambda env=None: FakePauseStore())
    monkeypatch.setattr(app_module, "build_run_store", lambda env=None: FakeRunStore())
    monkeypatch.setattr(
        app_module,
        "VllmModelClient",
        lambda config, transport=None: model,
    )
    monkeypatch.setattr(app_module, "_RUNTIME", None)
    return model


def test_the_assembly_declares_the_web_source_when_the_flag_and_the_pair_are_set(tmp_path, monkeypatch):
    """The host's SECOND declared source: with the deployment's INTENT
    (``AGENT_WEB_SEARCH_ENABLED``) and the knob pair set, the run's toolset
    carries web_search beside the two document tools. The build is the
    mechanical shape (``partial(WebSearchToolSource.from_bundle, ...)``)
    — the catalog's budgets arrive through the factory, not this site.
    The pack rides the same assembly: the deployment names the redaction
    service (``PII_SERVICE_URL``), so the pack's tool is offered too."""
    model = _assembled_app(monkeypatch, tmp_path, web_pair=True)
    monkeypatch.setenv("AGENT_WEB_SEARCH_ENABLED", "1")
    monkeypatch.delenv("OKF_ENABLED", raising=False)
    monkeypatch.delenv("PII_SERVICE_ENABLED", raising=False)
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)

    assert response.status_code == 200
    names = [definition["function"]["name"] for definition in model.requests[0]["tool_definitions"]]
    assert names == ["search_knowledge", "read_source", "web_search", "redact_text"]


def test_the_pack_is_declared_where_the_redaction_service_runs(tmp_path, monkeypatch):
    """The pilot pack rides the deployment's OWN posture: the redaction
    service's URL AND the tier that deploys the sidecar (the OKF pillar
    or the agent's web search - the chart's gate, the ansible
    derivation). The URL alone is NOT a signal: the ansible path renders
    it for the OKF pillar on every deployment, so a URL without the
    sidecar would offer a tool whose service is not there."""
    model = _assembled_app(monkeypatch, tmp_path)
    monkeypatch.setenv("PII_SERVICE_URL", "http://pii-service:8000")
    monkeypatch.setenv("OKF_ENABLED", "1")
    monkeypatch.delenv("PII_SERVICE_ENABLED", raising=False)
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)

    assert response.status_code == 200
    names = [definition["function"]["name"] for definition in model.requests[0]["tool_definitions"]]
    assert "redact_text" in names


def test_the_shipped_posture_declares_no_web_source(tmp_path, monkeypatch):
    """The flag unset — the deployment declares NO web source, whatever the
    endpoints read. The ansible path renders the pii endpoint
    UNCONDITIONALLY, so a deployment holding one endpoint is not
    half-wired: it simply never asked for web search. The URL alone does
    NOT declare the pack: the redaction tier must be enabled too (the
    sidecar's own gate — the OKF pillar or the agent's web search), so
    the pack's tool is not offered here — the pack is a declared source,
    printed beside the documents only when its sidecar is deployed."""
    model = _assembled_app(monkeypatch, tmp_path, web_pair=False)
    monkeypatch.setenv("PII_SERVICE_URL", "http://pii-service:8000")
    monkeypatch.delenv("AGENT_SEARXNG_URL", raising=False)
    monkeypatch.delenv("AGENT_WEB_SEARCH_ENABLED", raising=False)
    monkeypatch.delenv("OKF_ENABLED", raising=False)
    monkeypatch.delenv("PII_SERVICE_ENABLED", raising=False)
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)

    assert response.status_code == 200
    names = [definition["function"]["name"] for definition in model.requests[0]["tool_definitions"]]
    assert names == ["search_knowledge", "read_source"]


def test_the_sidecar_s_own_gate_declares_the_pack(tmp_path, monkeypatch):
    """The sidecar's replica gate is the pack's gate: compose runs the
    pii-service with ${PII_SERVICE_ENABLED:-${OKF_ENABLED:-${AGENT_WEB_SEARCH_ENABLED:-0}}}, so an
    EXPLICIT 0 parks the sidecar beside an OKF pillar (no tool — the
    service is not THERE), and an explicit 1 deploys it alone (the tool,
    without either consumer flag)."""
    monkeypatch.setenv("PII_SERVICE_URL", "http://pii-service:8000")
    monkeypatch.delenv("AGENT_WEB_SEARCH_ENABLED", raising=False)

    # An explicit 0: the sidecar is parked, the pack is not declared.
    model = _assembled_app(monkeypatch, tmp_path, web_pair=False)
    monkeypatch.setenv("PII_SERVICE_ENABLED", "0")
    monkeypatch.setenv("OKF_ENABLED", "1")
    with TestClient(app_module.app) as client:
        client.post("/v1/runs", json=BODY)
    names = [definition["function"]["name"] for definition in model.requests[0]["tool_definitions"]]
    assert "redact_text" not in names

    # An explicit 1: the sidecar runs alone, the pack is declared.
    model = _assembled_app(monkeypatch, tmp_path, web_pair=False)
    monkeypatch.setenv("PII_SERVICE_ENABLED", "1")
    monkeypatch.delenv("OKF_ENABLED", raising=False)
    with TestClient(app_module.app) as client:
        client.post("/v1/runs", json=BODY)
    names = [definition["function"]["name"] for definition in model.requests[0]["tool_definitions"]]
    assert names == ["search_knowledge", "read_source", "redact_text"]

    # The explicit 0 wins over the web-search tier too: a sidecar the
    # operator parked is parked, whatever else asks for redaction.
    model = _assembled_app(monkeypatch, tmp_path, web_pair=True)
    monkeypatch.setenv("AGENT_WEB_SEARCH_ENABLED", "1")
    monkeypatch.setenv("PII_SERVICE_ENABLED", "0")
    monkeypatch.delenv("OKF_ENABLED", raising=False)
    with TestClient(app_module.app) as client:
        client.post("/v1/runs", json=BODY)
    names = [definition["function"]["name"] for definition in model.requests[0]["tool_definitions"]]
    assert "web_search" in names
    assert "redact_text" not in names


def test_a_half_wired_web_pair_answers_503_naming_the_missing_knob(monkeypatch):
    """The pair is fail-closed as a PAIR: an ENABLED deployment holding
    exactly one endpoint is a deployment that believes a lie (redacting
    without searching, or searching without redacting) — the honest 503
    names the missing one, before any run."""
    for knob in REQUIRED_KNOBS:
        monkeypatch.setenv(knob, "5000")
    monkeypatch.setenv("AGENT_TOOL_CATALOG_PATH", str(SHIPPED_CATALOG))
    monkeypatch.setenv("AGENT_SEARXNG_URL", "http://searxng:8080")
    monkeypatch.setenv("AGENT_WEB_SEARCH_ENABLED", "1")
    monkeypatch.delenv("PII_SERVICE_URL", raising=False)
    monkeypatch.setattr(
        app_module,
        "build_stateless_adapters",
        lambda env=None: adapters_stub(executor=fake_port()),
    )
    monkeypatch.setattr(app_module, "build_admission_lane", lambda env=None: LocalLane(1))
    monkeypatch.setattr(app_module, "build_pause_store", lambda env=None: FakePauseStore())
    monkeypatch.setattr(app_module, "build_run_store", lambda env=None: FakeRunStore())
    monkeypatch.setattr(app_module, "_RUNTIME", None)
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)

    assert response.status_code == 503
    body = response.json()
    assert body["error"] == "run_surface_unconfigured"
    assert "PII_SERVICE_URL" in body["message"]


def test_the_web_search_port_follows_the_deployments_intent_and_its_knob_pair():
    """The DIRECT owner of ``build_web_search_port``'s return value: the
    app-level observable cannot prove the source's absence (the catalog
    filters the tool list, so the observable is identical with or without a
    web source), and the "no web source" half of the pair had NO owner.

    The flag decides the PRESENCE; the knob PAIR supplies the ENDPOINTS;
    an ENABLED deployment with an incomplete pair is refused with the
    honest ``ValueError`` naming the missing knob (the SearXNG-missing
    direction had no pin)."""
    endpoints = {"PII_SERVICE_URL": "http://pii-service:8000", "AGENT_SEARXNG_URL": "http://searxng:8080"}

    # The flag unset: NO web source, whatever the endpoints read.
    assert build_web_search_port(env=endpoints) is None

    # The flag set and the pair complete: a port.
    port = build_web_search_port(env={**endpoints, "AGENT_WEB_SEARCH_ENABLED": "1"})
    assert port is not None
    assert callable(getattr(port, "search", None))

    # The flag set and one endpoint missing: the honest refusal, naming the
    # missing knob.
    with pytest.raises(ValueError, match="PII_SERVICE_URL"):
        build_web_search_port(env={"AGENT_WEB_SEARCH_ENABLED": "1", "AGENT_SEARXNG_URL": "http://searxng:8080"})
    with pytest.raises(ValueError, match="AGENT_SEARXNG_URL"):
        build_web_search_port(env={"AGENT_WEB_SEARCH_ENABLED": "1", "PII_SERVICE_URL": "http://pii-service:8000"})


# ---------------------------------------------------------------------
# The plan: an optional field naming a pipeline (ADR agentic-006 §2)
# ---------------------------------------------------------------------


def test_plan_is_an_optional_field_and_unknown_plan_ends_run_error(tmp_path, monkeypatch):
    grounded_script = multihop_turns(judge_reply='{"verdict": "grounded"}')
    monkeypatch.setattr(app_module, "_RUNTIME", _runtime(ScriptedLoopModel(grounded_script), tmp_path))
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json=BODY)
        assert response.status_code == 200  # plan absent = a simple run, unchanged

        body_unknown = {**BODY, "plan": "no_such_plan"}
        response = client.post("/v1/runs", json=body_unknown)
        assert response.status_code == 200  # the stream still starts (handshake first)
        kinds = [frame["kind"] for frame in _frames(response) if "kind" in frame]
        assert kinds[0] == "run_started"
        assert kinds[-1] == "run_error"


def test_extra_forbid_still_holds():
    with TestClient(app_module.app) as client:
        response = client.post("/v1/runs", json={**BODY, "nonsense": 1})
    assert response.status_code == 422


# ---------------------------------------------------------------------
# The resume: one decision per call, the carried key dispatched once,
# no re-pause (ADR agentic-006 §5)
# ---------------------------------------------------------------------


class RecordingSchedulerAdapter:
    """The MCP adapter double: recorded calls WITH their ``meta`` — the
    carried idempotency key's transport — and a canned payload."""

    def __init__(self, payload=None):
        self.calls: list[dict] = []
        self._payload = payload if payload is not None else {"ok": True}

    async def call(self, tool_name, arguments, timeout, *, meta=None):
        self.calls.append({"tool": tool_name, "arguments": arguments, "timeout": timeout, "meta": meta})
        return dict(self._payload)


def _mcp_runtime(model, tmp_path, adapter, pause_store=None):
    """The app under test over an MCP source whose one binding requires
    approval: the approval set genuinely rides the registry (loop-level
    fixtures would mask a re-pause), and the adapter records every call.
    ``pause_store`` is the test's FakePauseStore (ADR-017 D3) — the
    pause→resume tests pass one so the store's consume is observable."""
    lane = LocalLane(1)

    def tool_source_factory(bundle):
        binding = McpToolBinding(
            definition=ToolDefinition(
                name="book_slot",
                description="the served description",
                parameters={"type": "object"},
                kind="fact",  # the shipped catalog's declaration — the discharge depends on it
            ),
            tool="book_slot",
            adapter=adapter,
            requires_approval=True,
        )
        # The host's build shape: the bundle (the carried keys on a
        # resume) reaches the source through from_bundle, never a side door.
        build = partial(McpToolSource.from_bundle, lambda: (binding,))
        return build(bundle).tools(bundle.context, bundle.bearer)

    return RequestOrchestrator(
        config=orchestrator_config(),
        lane=lane,
        model_client=model,
        tool_source_factory=tool_source_factory,
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
        approval={"book_slot": None},
        pause_store=pause_store if pause_store is not None else FakePauseStore(),
        scope_resolver=FakeScopeResolver(),
    )


_BOOK_TURN = ModelTurn(tool_calls=(ToolCallRequest(call_id="call-1", name="book_slot", arguments={"slot_id": "s9"}),))


def test_a_resume_dispatches_the_carried_key_exactly_once(tmp_path, monkeypatch):
    """ADR agentic-006 §5: the resumed segment's pre-step IS the pending
    call — through the dispatcher, with the recorded arguments and the
    CARRIED idempotency key in the adapter's ``meta`` (the mock's dedupe
    contract makes a retried resume safe; §8.4). The write dispatches
    exactly once; the segment answers from the result context."""
    adapter = RecordingSchedulerAdapter()
    model = ScriptedLoopModel(
        (_BOOK_TURN, ModelTurn(content="the slot is booked"), ModelTurn(content='{"verdict": "grounded"}'))
    )
    store = FakePauseStore()
    monkeypatch.setattr(app_module, "_RUNTIME", _mcp_runtime(model, tmp_path, adapter, pause_store=store))
    with TestClient(app_module.app) as client:
        paused = _frames(client.post("/v1/runs", json=BODY))
        assert paused[-1]["usage_record"]["outcome"] == "paused"
        # D3: the payload names the pause; the blob is the store record's.
        pause_id = next(f for f in paused if f.get("kind") == "pause_requested")["payload"]["pause_id"]
        assert "continuation" not in next(f for f in paused if f.get("kind") == "pause_requested")["payload"]
        assert pause_id in store.rows
        resumed = _frames(
            client.post(
                "/v1/runs",
                json={
                    **BODY,
                    "resume": {
                        "pause_id": pause_id,
                        "decisions": [{"call_index": 0, "approve": True}],
                    },
                },
            )
        )
    assert pause_id in store.consumed  # the gate consumed the pause
    continuation = parse_continuation(store.rows[pause_id].blob)
    kinds = [f.get("kind") for f in resumed if "kind" in f]
    # The dispatch follows the handshake (the tool pair rides the resumed
    # segment's own stream), then the loop answers and the verdict lands.
    assert kinds == [
        "run_started",
        "tool_call_started",
        "tool_call_finished",
        "text_message_started",
        "text_message_content",
        "text_message_finished",
        "verdict",
        "run_finished",
    ]
    assert len(adapter.calls) == 1  # the write dispatched ONCE
    call = adapter.calls[0]
    assert call["tool"] == "book_slot"
    assert call["arguments"] == {"slot_id": "s9"}  # the call as recorded at pause
    assert call["meta"] == {"idempotency_key": continuation.pending_calls[0].idempotency_key}
    assert resumed[-1]["usage_record"]["outcome"] == "answered"


def test_a_resumed_registry_does_not_re_pause_the_decided_call(tmp_path, monkeypatch):
    """r1 finding 6: the resumed approval set EXCLUDES the decided name —
    a set that still carried book_slot would intercept the very call the
    decision approved (the approve-forever chain: the interception raises
    before any started event, so the red here is a stream with no
    tool_call_started and no run_finished). The fixture's registry
    genuinely carries the approval set."""
    adapter = RecordingSchedulerAdapter()
    model = ScriptedLoopModel(
        (_BOOK_TURN, ModelTurn(content="booked on the approval"), ModelTurn(content='{"verdict": "grounded"}'))
    )
    store = FakePauseStore()
    monkeypatch.setattr(app_module, "_RUNTIME", _mcp_runtime(model, tmp_path, adapter, pause_store=store))
    with TestClient(app_module.app) as client:
        paused = _frames(client.post("/v1/runs", json=BODY))
        pause_id = next(f for f in paused if f.get("kind") == "pause_requested")["payload"]["pause_id"]
        resumed = _frames(
            client.post(
                "/v1/runs",
                json={**BODY, "resume": {"pause_id": pause_id, "decisions": [{"call_index": 0, "approve": True}]}},
            )
        )
    kinds = [f.get("kind") for f in resumed if "kind" in f]
    assert "tool_call_started" in kinds  # the decided call dispatched, it did not re-pause
    assert kinds[-1] == "run_finished"  # the segment answered — no second pause, no error


def test_a_resume_into_a_different_pipeline_is_refused(tmp_path, monkeypatch):
    """The plan binding — the replay guard the core CAN check: the
    continuation names the pipeline that paused ("simple"), the request
    names another ("extended_research") → a PRE-STREAM 422 naming BOTH
    (ADR-017 D3b: the refusal answers before the stream opens, so the
    BFF's revert can fire), and nothing dispatches."""
    adapter = RecordingSchedulerAdapter()
    model = ScriptedLoopModel((_BOOK_TURN,))
    store = FakePauseStore()
    monkeypatch.setattr(app_module, "_RUNTIME", _mcp_runtime(model, tmp_path, adapter, pause_store=store))
    with TestClient(app_module.app) as client:
        paused = _frames(client.post("/v1/runs", json=BODY))
        pause_id = next(f for f in paused if f.get("kind") == "pause_requested")["payload"]["pause_id"]
        response = client.post(
            "/v1/runs",
            json={
                **BODY,
                "plan": "extended_research",
                "resume": {"pause_id": pause_id, "decisions": [{"call_index": 0, "approve": True}]},
            },
        )
    assert response.status_code == 422
    assert response.headers["content-type"].startswith("application/json")
    refusal = response.json()
    assert refusal["error"] == "resume_refused"
    assert "simple" in refusal["message"]
    assert "extended_research" in refusal["message"]
    assert adapter.calls == []  # the replay guard fires before any dispatch
