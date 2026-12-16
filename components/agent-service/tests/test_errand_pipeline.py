# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The errand pipeline's pins: the find → pause → execute → confirm
round trip on scripted doubles (spec §5.6's appointment errand).

Mutation-sensitive pins: the write happens EXACTLY ONCE (an eager
execution at pause time — the write fired before the decision — reds the
exactly-once pin), an option outside the declared set is refused before
any dispatch (widened option validation reds the outside-option pin), and
the resumed segment never re-pauses the call its decision approved (a
resumed approval set still carrying book_slot — or a resume position that
re-enters the decided pause step — reds the no-re-pause pin).
"""

import asyncio
import json
from functools import partial
from types import SimpleNamespace

import pytest
from conftest import (
    CALLER_IDENTITY,
    FakeConceptSource,
    FakeMetadataSource,
    FakePauseStore,
    ScriptedLoopModel,
    document_source_factory,
    fake_port,
    orchestrator_config,
)
from fixtures.local_lane import LocalLane

from agent.continuation import (
    PauseDecision,
    ResumeBody,
    parse_continuation,
    serialize_continuation,
)
from agent.events import AgentEvent
from agent.orchestrator import AgentRunRequest, RequestOrchestrator, ResumeRefused
from agent.pause import mint_continuation, new_pause_id
from agent.pause_store import PAUSE_RECORD_GRACE_S, PauseRecord
from agent.registry import ToolDefinition, ToolRegistry
from agent.runtime import OUTCOME_ANSWERED, OUTCOME_ERROR, OUTCOME_PAUSED
from agent.sources import McpToolBinding, McpToolSource
from capabilities.contract import CallerContext
from capabilities.model import ModelTurn, ToolCallRequest
from pipeline_registry import DECLARED_PIPELINES
from pipelines.base import PAUSE_SLOT_MARKER, PAUSE_STEP_KIND, SEGMENT_STEP_RESERVE
from pipelines.driver import UnknownPlanError, build_executors, resolve_pipeline
from pipelines.errand import ERRAND, ERRAND_PATIENT_NAME, bind_executors

QUESTION = "book the earliest slot"
CONTEXT = CallerContext(authorized_graph_names=("GRAPH",))
PAUSE_TEMPLATE = {"slot_id": PAUSE_SLOT_MARKER, "patient_name": ERRAND_PATIENT_NAME}


class SchedulerAdapter:
    """The MCP adapter double with the mock server's REAL result shapes
    (components/mock-scheduler/server.py), every call recorded WITH its
    meta: book_slot dedupes on the carried key (the mock's contract) and
    get_appointment reads the ledger back."""

    def __init__(self):
        self.calls: list[dict] = []
        self._appointments: dict[str, dict] = {}
        self._idempotency: dict[str, dict] = {}

    async def call(self, tool_name, arguments, timeout, *, meta=None):
        self.calls.append({"tool": tool_name, "arguments": dict(arguments), "meta": meta})
        if tool_name == "book_slot":
            key = (meta or {}).get("idempotency_key")
            if key is not None and key in self._idempotency:
                return self._idempotency[key]  # the SAME key replays, no second write
            appointment = {
                "appointment_id": f"apt-{arguments['slot_id']}",
                "slot_id": arguments["slot_id"],
                "patient_name": arguments["patient_name"],
                "status": "booked",
            }
            self._appointments[appointment["appointment_id"]] = appointment
            result = {"status": "booked", **appointment}
            if key is not None:
                self._idempotency[key] = result
            return result
        if tool_name == "get_appointment":
            found = self._appointments.get(arguments.get("appointment_id"))
            if found is None:
                return {"status": "error", "error": {"code": "UNKNOWN_APPOINTMENT", "message": "no appointment"}}
            return dict(found)
        return {"ok": True}


def _errand_orchestrator(model, tmp_path, adapter, lane_name="lane.lock", pause_store=None):
    """The orchestrator over the errand's declared toolset: the document
    source's search_knowledge (the find step's second tool) and the
    scheduler's three MCP tools — book_slot registered WITH the approval
    fact, exactly like the shipped catalog's entry."""

    def tool_source_factory(bundle):
        scheduler = tuple(
            McpToolBinding(
                definition=ToolDefinition(name=name, description="d", parameters={"type": "object"}),
                tool=name,
                adapter=adapter,
                requires_approval=(name == "book_slot"),
                risk="write" if name == "book_slot" else "read",
            )
            for name in ("list_slots", "book_slot", "get_appointment")
        )
        build = partial(McpToolSource.from_bundle, lambda: scheduler)
        return document_source_factory(lambda _context, _bearer: fake_port())(bundle) + build(bundle).tools(
            bundle.context, bundle.bearer
        )

    return RequestOrchestrator(
        config=orchestrator_config(),
        lane=LocalLane(1),
        model_client=model,
        tool_source_factory=tool_source_factory,
        metadata_source=FakeMetadataSource(),
        concept_source=FakeConceptSource(),
        approval={"book_slot": "write"},
        pause_store=pause_store if pause_store is not None else FakePauseStore(),
        pipelines=DECLARED_PIPELINES,
    )


async def _paused_errand(tmp_path, adapter):
    """The pause leg, on its own lane: find answers the slot ids, the
    book step pauses the segment. Returns (events, the pause store the
    record lives in, the pause_id, the carried idempotency key)."""
    find_turn = ModelTurn(content='["s1", "s2"]', tool_calls=(), prompt_tokens=10, completion_tokens=5)
    model = ScriptedLoopModel((find_turn,))
    store = FakePauseStore()
    orchestrator = _errand_orchestrator(model, tmp_path, adapter, lane_name="lane-pause.lock", pause_store=store)
    events: list[AgentEvent] = []
    record = await orchestrator.run(
        AgentRunRequest(
            question=QUESTION,
            deadline_ms=30000,
            context=CONTEXT,
            caller_identity=CALLER_IDENTITY,
            bearer="tok-1",
            plan="errand",
        ),
        sink=events.append,
    )
    assert record.outcome == OUTCOME_PAUSED
    assert record.error is None
    # The find step carries TOOLS (list_slots) — no response_format on its
    # request: the format's grammar applies to the whole completion and
    # would suppress the tool call (the model would answer the schema
    # instead of calling the tool, fabricating slot ids with no error
    # anywhere). The tool loop answers by prompt contract; a shaped
    # output on this step requires SPLITTING it.
    assert model.requests[0]["response_format"] is None
    payload = next(event.payload for event in events if event.kind.value == "pause_requested")
    pause_id = payload["pause_id"]
    saved = store.rows[pause_id]
    continuation = parse_continuation(saved.blob)
    assert continuation is not None
    return events, store, pause_id, continuation.pending_calls[0].idempotency_key


# ---------------------------------------------------------------------
# The pause leg: find answers, the declared pause ends the segment
# ---------------------------------------------------------------------


def test_the_errand_pauses_after_find_with_the_found_slots_as_options(tmp_path):
    async def _scenario():
        adapter = SchedulerAdapter()
        events, store, pause_id, carried = await _paused_errand(tmp_path, adapter)

        # The write never fired before the decision — MUTATION GATE: an
        # eager execution at pause time (the write dispatched during the
        # pause leg) reds THIS pin.
        assert adapter.calls == []

        kinds = [event.kind.value for event in events]
        assert kinds.count("pause_requested") == 1
        assert kinds.index("pause_requested") < kinds.index("run_paused")
        assert kinds[-1] == "run_paused"
        payload = next(event.payload for event in events if event.kind.value == "pause_requested")
        assert payload["kind"] == "input"
        assert payload["options"] == ["s1", "s2"]  # the found ids ARE the options
        assert payload["items"] == [
            {
                "tool": "book_slot",
                "label": "book the appointment slot",
                "argument_summary": json.dumps(PAUSE_TEMPLATE),
                "risk": "write",
            }
        ]
        # D3: the blob rides no event — the store record holds it.
        assert "continuation" not in payload
        continuation = parse_continuation(store.rows[pause_id].blob)
        assert continuation is not None
        assert continuation.pipeline == "errand"
        assert continuation.step_index == 1  # the pause step's index
        assert continuation.step_outputs == ('["s1", "s2"]',)  # find's output rides to the resume
        [call] = continuation.pending_calls
        assert call.kind == "input"
        assert call.tool == "book_slot"
        assert call.arguments == dict(PAUSE_TEMPLATE)  # the slot marker still unfilled
        assert call.options == ("s1", "s2")
        assert call.template_slot == "slot_id"
        # The key is DERIVED from the turn and the call — minted at pause,
        # carried, and the resume dispatches exactly it.
        assert call.idempotency_key == carried
        # The key is DERIVED at pause (turn + call + the mint's nonce) and
        # carried — the resume dispatches exactly it; the nonce is not
        # carried, so the derivation's own pins (test_continuation) and
        # the across-mints pin (test_agent_orchestrator) hold the value.
        assert len(carried) == 32

    asyncio.run(_scenario())


# ---------------------------------------------------------------------
# The resume leg: one dispatch of the carried call, one confirm read
# ---------------------------------------------------------------------


def test_the_resume_dispatches_the_write_once_and_confirms_by_reading(tmp_path):
    async def _scenario():
        adapter = SchedulerAdapter()
        _, store, pause_id, carried = await _paused_errand(tmp_path, adapter)
        model = ScriptedLoopModel((ModelTurn(content='{"verdict": "grounded"}'),))
        orchestrator = _errand_orchestrator(model, tmp_path, adapter, lane_name="lane-resume.lock", pause_store=store)
        events: list[AgentEvent] = []
        request = AgentRunRequest(
            question=QUESTION,
            deadline_ms=30000,
            context=CONTEXT,
            bearer="tok-1",
            plan="errand",
            resume=ResumeBody(pause_id=pause_id, decisions=(PauseDecision(call_index=0, chosen_option="s2"),)),
            caller_identity=CALLER_IDENTITY,
        )
        resumed = await orchestrator.resume_segment(request)
        record = await orchestrator.run(
            request,
            sink=events.append,
            resumed=resumed,
        )

        assert record.outcome == OUTCOME_ANSWERED
        assert record.error is None
        # The write EXACTLY ONCE — MUTATION GATES: an eager execution at
        # pause time (a book_slot dispatch in the pause leg) and a resume
        # that dispatches twice both red THIS pin.
        book_calls = [call for call in adapter.calls if call["tool"] == "book_slot"]
        assert len(book_calls) == 1
        [booked] = book_calls
        assert booked["arguments"] == {"slot_id": "s2", "patient_name": ERRAND_PATIENT_NAME}  # the slot FILLED
        assert booked["meta"] == {"idempotency_key": carried}  # the CARRIED key rode the executor binding
        # The read-after-write settles the write's outcome (§8.4) with the
        # id the booking returned.
        confirmed = [call for call in adapter.calls if call["tool"] == "get_appointment"]
        assert len(confirmed) == 1
        assert confirmed[0]["arguments"] == {"appointment_id": "apt-s2"}
        # The resumed segment's wire shape: the two tool pairs, then the
        # answer — and NO second pause. MUTATION GATE: a resumed approval
        # set still carrying book_slot (or a resume position re-entering
        # the decided pause step) re-pauses here and reds THIS pin.
        kinds = [event.kind.value for event in events]
        assert kinds[-1] == "run_finished"
        assert "pause_requested" not in kinds
        started = [event.payload["name"] for event in events if event.kind.value == "tool_call_started"]
        assert started == ["book_slot", "get_appointment"]
        # The DELIVERED answer is the confirm step's settled fact — the
        # governance insufficiency gate (an empty retrieval ledger) must not
        # swallow the pipeline's declared output behind the standard
        # message. MUTATION GATE: dropping PipelineDriver's
        # delivers_declared_output declaration reds THIS pin (the resumed
        # segment's ledger retrieval-empty → text replaced) while the
        # tool-call and event-kind pins above stay green — the
        # end-to-end delivery contract on the REAL wiring.
        [answer] = [event.payload["text"] for event in events if event.kind.value == "text_message_content"]
        assert answer.startswith('{"booked": true')

    asyncio.run(_scenario())


def test_a_refused_booking_settles_as_the_declined_answer_without_a_read(tmp_path):
    """An explicit refusal is a SETTLED decision, never an unsettled
    write: the execute step records the booking as not executed, and
    confirm answers with the declined fact — NO read-back dispatch (there
    is no appointment to read) and no run_error. The honest chain: the
    booking was not placed because the decision declined it. The
    delivered TEXT itself is the envelope's delivery decision (the
    insufficiency rule may replace a tool-fact draft); THIS pin holds the
    run shape, and the executor pin below holds the declined payload."""

    async def _scenario():
        adapter = SchedulerAdapter()
        store = FakePauseStore()
        nonce = "n" * 32
        continuation = mint_continuation(
            pipeline="errand",
            step_index=1,  # the book pause step's index
            pending_calls=(("book_slot", {"slot_id": "s9"}),),
            question=QUESTION,
            user_id=CALLER_IDENTITY,
            run_id="run-orig",
            lifetime_s=3600,
            nonce=nonce,
            kind="approval",
            step_outputs=('["s1", "s2"]',),  # find's output, positional
        )
        pause_id = new_pause_id()
        await store.save(
            PauseRecord(
                pause_id=pause_id,
                blob=serialize_continuation(continuation),
                nonce=nonce,
                user_binding=CALLER_IDENTITY,
                minted_at=continuation.minted_at,
                lifetime_s=continuation.lifetime_s,
                expires_at=continuation.minted_at + continuation.lifetime_s + PAUSE_RECORD_GRACE_S,
            )
        )
        model = ScriptedLoopModel((ModelTurn(content='{"verdict": "grounded"}'),))
        orchestrator = _errand_orchestrator(model, tmp_path, adapter, lane_name="lane-decline.lock", pause_store=store)
        events: list[AgentEvent] = []
        request = AgentRunRequest(
            question=QUESTION,
            deadline_ms=30000,
            context=CONTEXT,
            bearer="tok-1",
            plan="errand",
            resume=ResumeBody(pause_id=pause_id, decisions=(PauseDecision(call_index=0, approve=False),)),
            caller_identity=CALLER_IDENTITY,
        )
        resumed = await orchestrator.resume_segment(request)
        record = await orchestrator.run(
            request,
            sink=events.append,
            resumed=resumed,
        )

        assert record.outcome == OUTCOME_ANSWERED
        assert record.error is None
        # MUTATION GATE: a confirm that still demanded an appointment_id
        # (the unsettled-write raise) ends run_error here and reds THIS
        # pin; a confirm that read anything back dispatches get_appointment
        # and reds the no-read pin.
        assert adapter.calls == []  # nothing dispatched: no booking, no read-back
        kinds = [event.kind.value for event in events]
        assert kinds[-1] == "run_finished"
        assert "run_error" not in kinds
        started = [e.payload["name"] for e in events if e.kind.value == "tool_call_started"]
        assert started == []  # confirm dispatched nothing

    asyncio.run(_scenario())


def test_the_confirm_executor_answers_the_declined_fact_without_a_read():
    """The confirm executor's contract on a REFUSED booking: the settled
    answer names the declined fact (the booking was not placed), and no
    ``get_appointment`` dispatches — a refusal is a SETTLED decision, and
    the unsettled-write raise is reserved for a record with no book_slot
    entry at all."""

    async def _scenario():
        dispatched: list[ToolCallRequest] = []

        class RecordingDispatcher:
            async def dispatch(self, request):
                dispatched.append(request)
                return {"appointment_id": "apt-x"}

        class EvidenceMonitor:
            def record_evidence(self, _bytes):
                pass

        base = SimpleNamespace(dispatcher=RecordingDispatcher(), monitor=EvidenceMonitor())
        executors = bind_executors(base, None, None, {})
        confirm = executors["direct"]
        refused_record = json.dumps([{"tool": "book_slot", "executed": False}])
        answer = json.loads(await confirm(ERRAND.steps[3], {"prior_state": {"execute": refused_record}}))
        assert answer == {"booked": False, "reason": "the booking was not placed: the decision declined it"}
        assert dispatched == []  # no read-back: there is no appointment to read

    asyncio.run(_scenario())


def test_an_option_outside_the_found_slots_is_refused_before_any_dispatch(tmp_path):
    async def _scenario():
        adapter = SchedulerAdapter()
        _, store, pause_id, _ = await _paused_errand(tmp_path, adapter)
        model = ScriptedLoopModel((ModelTurn(content="never reached"),))
        orchestrator = _errand_orchestrator(model, tmp_path, adapter, lane_name="lane-refusal.lock", pause_store=store)
        events: list[AgentEvent] = []
        request = AgentRunRequest(
            question=QUESTION,
            deadline_ms=30000,
            context=CONTEXT,
            bearer="tok-1",
            plan="errand",
            resume=ResumeBody(pause_id=pause_id, decisions=(PauseDecision(call_index=0, chosen_option="s9"),)),
            caller_identity=CALLER_IDENTITY,
        )
        with pytest.raises(ResumeRefused) as refused:
            await orchestrator.resume_segment(request)

        assert refused.value.status == 422
        assert "s9" in str(refused.value)
        assert "s1" in str(refused.value) and "s2" in str(refused.value)  # the option set is named
        # MUTATION GATE: widened option validation (an outside value
        # reaching the tool) reds THIS pin — nothing dispatched at all.
        assert adapter.calls == []
        assert pause_id not in store.consumed  # a refusal consumes nothing

    asyncio.run(_scenario())


# ---------------------------------------------------------------------
# The declaration: the spec, the plans table, the honest parse
# ---------------------------------------------------------------------


def test_the_spec_declares_the_five_point_six_shape():
    by_name = {spec.name: spec for spec in ERRAND.steps}
    assert ERRAND.name == "errand"
    assert list(by_name) == ["find", "book", "execute", "confirm"]
    assert by_name["find"].kind == "agent"
    assert by_name["find"].tools == ("list_slots", "search_knowledge")
    assert by_name["find"].required is True
    assert by_name["book"].kind == PAUSE_STEP_KIND
    pause = by_name["book"].pause
    assert pause is not None
    assert pause.tool == "book_slot"
    assert pause.template == dict(PAUSE_TEMPLATE)
    assert by_name["execute"].kind == "resume"
    assert by_name["execute"].required is True
    assert by_name["execute"].tools == ("book_slot",)
    assert by_name["confirm"].kind == "direct"
    assert by_name["confirm"].tools == ("get_appointment",)
    assert by_name["confirm"].required is True


def test_the_options_callable_parses_find_output_and_refuses_garbage():
    options = {spec.name: spec.pause for spec in ERRAND.steps}["book"].options
    assert options({"find": '["s3", "s1"]'}) == ("s3", "s1")
    with pytest.raises(RuntimeError):
        options({"find": "not json at all"})
    with pytest.raises(RuntimeError):
        options({"find": "[]"})
    with pytest.raises(RuntimeError):
        options({"find": ""})


def test_resolve_pipeline_serves_errand_and_still_refuses_the_unknown():
    assert resolve_pipeline(None, DECLARED_PIPELINES) is None
    assert resolve_pipeline("errand", DECLARED_PIPELINES) is ERRAND
    with pytest.raises(UnknownPlanError):
        resolve_pipeline("no_such_plan", DECLARED_PIPELINES)


def test_the_declared_caps_fit_the_segment_minus_the_reserve():
    """The declared sums the orchestrator's fit check reads off THIS spec
    (ADR agentic-006 §6, the deployment side): the model-call caps —
    find's loop only; book, execute and confirm dispatch through the
    run's dispatcher with no model — plus SEGMENT_STEP_RESERVE must fit
    the knob-sized segment. The sums are pinned as NUMBERS, so a cap
    change reds this pin instead of silently re-sizing the segment every
    deployment sizes its knobs against; the fit itself is proven end to
    end by the pause-leg runs above, which pass the orchestrator's check
    (declared 3 calls + 2 reserve = 5 steps ≤ 6, 4 tools ≤ 6) before
    pausing."""
    assert ERRAND.declared_model_calls == 3
    assert ERRAND.declared_tool_calls == 4  # find 2 + execute 1 + confirm 1
    assert ERRAND.declared_model_calls + SEGMENT_STEP_RESERVE == 5
    # The wall-clock discipline, the extended-research precedent: the
    # shares' sum leaves the envelope's verification reserve free.
    assert sum(spec.budget.wall_clock_share for spec in ERRAND.steps) <= 0.75


def test_the_wiring_carries_every_kind_the_spec_declares():
    registry = ToolRegistry()

    for name in ("list_slots", "search_knowledge", "book_slot", "get_appointment"):

        async def executor(arguments, _name=name):
            return {"name": _name}

        registry.register(ToolDefinition(name=name, description="d", parameters={"type": "object"}), executor)

    executors = build_executors(ERRAND, None, None, None, registry)
    assert sorted(executors.keys()) == ["agent", "direct", "pause", "resume"]
