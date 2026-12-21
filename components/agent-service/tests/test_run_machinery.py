# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The run's machinery — ONE assembly for every caller.

The core's run machinery (the tool dispatcher, the bounded model client, the
tool definitions) was assembled by hand in four places: the orchestrator, the
probe, the cancellation demo and the suites. Four copies is four ways to get
it wrong — a dispatcher without the verifier, a model client without the
bound, the definitions of another registry.

Two builders own it:

* :func:`build_run_inputs` — the inputs every caller hands its runtime.
* :meth:`RunResult.from_monitor` — the terminal record every ending reads
  its counters from.

Each test pins ONE obligation, and each pins it in a way that can FAIL.
"""

import asyncio

import pytest
from conftest import ScriptedLoopModel, multihop_turns, run_budget

from agent.budget import RunBudgetMonitor
from agent.cancellation import CancellationToken
from agent.dispatcher import ToolDispatcher
from agent.events import EventEmitter
from agent.registry import ApprovalRequired, ToolDefinition, ToolRegistry
from agent.runtime import RunResult, build_run_inputs

QUESTION = "the question"
INSTRUCTION = "the instruction"

TOOL = ToolDefinition(
    name="read_clock",
    description="Reads the clock.",
    parameters={"type": "object", "properties": {}},
)


def _registry() -> ToolRegistry:
    """A registry with one tool, the shape every caller registers."""

    registry = ToolRegistry()
    registry.register(TOOL, lambda **kwargs: {"outcome": "success", "hits": []})
    return registry


def _monitor() -> RunBudgetMonitor:
    return RunBudgetMonitor(run_budget())


def test_the_inputs_carry_the_registrys_own_tool_definitions():
    """The model-facing definitions are the REGISTRY's — not a second shape."""

    registry = _registry()
    inputs = build_run_inputs(
        question=QUESTION,
        instruction=INSTRUCTION,
        registry=registry,
        monitor=_monitor(),
        token=CancellationToken(),
        emitter=EventEmitter(run_id="run-1"),
        model_client=ScriptedLoopModel(multihop_turns(answer="the answer")),
    )

    assert inputs.tools == registry.definitions()
    assert inputs.tools[0]["function"]["name"] == "read_clock"


def test_the_inputs_carry_the_callers_own_machine():
    """The run's bounds, its token and its voice are the caller's."""

    monitor = _monitor()
    token = CancellationToken()
    emitter = EventEmitter(run_id="run-1")
    inputs = build_run_inputs(
        question=QUESTION,
        instruction=INSTRUCTION,
        registry=_registry(),
        monitor=monitor,
        token=token,
        emitter=emitter,
        model_client=ScriptedLoopModel(multihop_turns(answer="the answer")),
    )

    assert inputs.monitor is monitor
    assert inputs.token is token
    assert inputs.emitter is emitter
    assert inputs.question == QUESTION
    assert inputs.instruction == INSTRUCTION


def test_the_model_client_is_bounded_by_the_run_monitor():
    """The bound rides the request: a client that forgot it runs unbounded.

    The allowance the run has left is what the model call may produce, so
    the bound shrinks as the run spends it.
    """

    monitor = _monitor()
    model = ScriptedLoopModel(multihop_turns(answer="the answer"))
    inputs = build_run_inputs(
        question=QUESTION,
        instruction=INSTRUCTION,
        registry=_registry(),
        monitor=monitor,
        token=CancellationToken(),
        emitter=EventEmitter(run_id="run-1"),
        model_client=model,
    )

    asyncio.run(inputs.model.complete([{"role": "user", "content": "hi"}], ()))

    # The bound the client SENT is the monitor's remaining allowance — not
    # None, which would mean "the endpoint's own default". The assertion
    # reads the request the model client recorded: a test that only reads
    # the monitor's own state would stay green if the wrapper stopped
    # capping anything.
    assert model.requests[0]["max_output_tokens"] == monitor.remaining_output_tokens()
    assert model.requests[0]["max_output_tokens"] is not None


def test_the_terminal_record_reads_its_counters_from_the_monitor():
    """One source for the counters: the run's monitor.

    The record is what the caller stores; a counter read from anywhere but
    the monitor is a number the run never agreed on.

    The monitor is SPENT on every dimension first: a record built from a
    monitor that counted nothing would read the same as one that counted
    everything wrongly, and the assertion would prove nothing.
    """

    monitor = _monitor()
    monitor.begin_step()
    monitor.take_model_call()
    monitor.take_aux_model_call()
    monitor.take_tool_call()
    monitor.record_evidence(4321)
    monitor.record_usage(120, 45)
    result = RunResult.from_monitor(monitor, "answered", final_text="the answer")

    assert result.outcome == "answered"
    assert result.final_text == "the answer"
    assert result.steps == monitor.steps == 1
    # The auxiliary call IS a model call (one fleet budget) — the two
    # counters are read separately, so the record shows plumbing vs work.
    assert result.model_calls == monitor.model_calls == 2
    assert result.aux_model_calls == monitor.aux_model_calls == 1
    assert result.tool_calls == monitor.tool_calls == 1
    assert result.evidence_bytes == monitor.evidence_bytes == 4321
    assert result.prompt_tokens == monitor.prompt_tokens == 120
    assert result.completion_tokens == monitor.completion_tokens == 45


def test_the_terminal_record_carries_the_failure_text():
    """A failed run carries the reason — and no fabricated answer."""

    result = RunResult.from_monitor(_monitor(), "error", error="the reason")

    assert result.outcome == "error"
    assert result.error == "the reason"
    assert result.final_text is None


# ---------------------------------------------------------------------
# The interception is not a call (#2289)
# ---------------------------------------------------------------------


def test_an_intercepted_call_never_counts_as_a_tool_call():
    """The pause path intercepts the call BEFORE it runs — the usage
    record's tool-call counter counts what EXECUTED. The pause surface
    (the pending call the continuation carries) still says the call was
    intercepted; the counter-metrics' spend must not report a call that
    never dispatched."""
    from capabilities.model import ToolCallRequest

    registry = ToolRegistry()
    registry.register(TOOL, lambda arguments: {"outcome": "success"}, approval=True)
    monitor = _monitor()
    dispatcher = ToolDispatcher(
        registry=registry,
        monitor=monitor,
        token=CancellationToken(),
        emitter=EventEmitter(run_id="run-intercepted"),
    )
    with pytest.raises(ApprovalRequired):
        asyncio.run(dispatcher.dispatch(ToolCallRequest(call_id="c1", name=TOOL.name, arguments={})))
    assert monitor.tool_calls == 0


async def async_success(arguments):
    return {"outcome": "success"}


def test_a_dispatched_call_counts_itself():
    """The sibling pin: a call that RUNS counts one — moving the claim past
    the interception check must not uncount real dispatches."""
    from capabilities.model import ToolCallRequest

    registry = ToolRegistry()
    registry.register(TOOL, async_success)
    monitor = _monitor()
    dispatcher = ToolDispatcher(
        registry=registry,
        monitor=monitor,
        token=CancellationToken(),
        emitter=EventEmitter(run_id="run-counted"),
    )
    asyncio.run(dispatcher.dispatch(ToolCallRequest(call_id="c1", name=TOOL.name, arguments={})))
    assert monitor.tool_calls == 1


# ---------------------------------------------------------------------
# The audit row rides the measured dispatch (ADR-017 D4, #2409)
# ---------------------------------------------------------------------


from capabilities.contract import AuthorizationError
from capabilities.model import ToolCallRequest as _ToolCallRequest


class _RecordingAudit:
    """The RunAudit double over a LIVE carry: its resolution reads the
    head of a list the EXECUTOR pops on success — exactly the #2307
    shape. A resolution taken AFTER the dispatch reads the popped state
    and yields a DIFFERENT value, so a regression that moves the
    resolution past the dispatch turns the recorded key red (the pin is
    mutation-sensitive, not a constant)."""

    def __init__(self, failure: Exception | None = None) -> None:
        self.rows = []
        self._failure = failure
        # The two-identical-siblings carry (#2307): the executor pops the
        # head on success; the audit must read the head BEFORE that.
        self.carry = {"book": ["key-the-first-dispatch-rode", "key-the-second-will-ride"]}

    def resolve_idempotency_key(self, tool, arguments):
        siblings = self.carry.get("book")
        return siblings[0] if siblings else None

    async def record_call(self, request, result_payload, *, duration_ms, bytes, idempotency_key):
        if self._failure is not None:
            raise self._failure
        self.rows.append((request, dict(result_payload), duration_ms, bytes, idempotency_key))


def _audited_dispatcher(audit=None, *, executor_pops=None, **registry_kwargs):
    """The audited dispatcher; ``executor_pops`` hands the registry an
    executor that pops the carry's head on success — the #2307 consume
    shape a real write executor carries."""

    async def _popping_success(arguments):
        if executor_pops is not None:
            siblings = executor_pops.get("book")
            if siblings:
                del siblings[0]
        return {"outcome": "success"}

    executor = _popping_success if executor_pops is not None else async_success
    registry = ToolRegistry()
    registry.register(TOOL, executor, **registry_kwargs)
    return ToolDispatcher(
        registry=registry,
        monitor=_monitor(),
        token=CancellationToken(),
        emitter=EventEmitter(run_id="run-audited"),
        audit=audit,
    )


def test_a_dispatch_without_an_audit_touches_no_store():
    """The dark posture (tests, the probe): no audit collaborator, no row
    written — the dispatch measures and moves on."""
    from agent.dispatcher import dispatch_measured

    dispatcher = _audited_dispatcher()
    result_json = asyncio.run(
        dispatch_measured(dispatcher, dispatcher._monitor, _ToolCallRequest(call_id="c1", name=TOOL.name, arguments={}))
    )
    assert "success" in result_json


def test_a_measured_dispatch_writes_one_row_with_the_measured_facts():
    from agent.dispatcher import dispatch_measured

    audit = _RecordingAudit()
    dispatcher = _audited_dispatcher(audit, executor_pops=audit.carry)
    request = _ToolCallRequest(call_id="c1", name=TOOL.name, arguments={})
    result_json = asyncio.run(dispatch_measured(dispatcher, dispatcher._monitor, request))
    assert len(audit.rows) == 1
    row_request, payload, duration_ms, audit_bytes, key = audit.rows[0]
    assert row_request is request
    assert payload == {"result": {"outcome": "success"}}
    assert duration_ms >= 0.0
    # ONE serialization home: the audit's bytes are the reported bytes.
    assert audit_bytes == len(result_json.encode("utf-8"))
    # The row records the key the dispatch RODE — the carry's head read
    # BEFORE the executor popped it. A resolution moved after the
    # dispatch would read the popped state and record the SECOND
    # sibling's key, and this pin would go red.
    assert key == "key-the-first-dispatch-rode"


def test_a_declared_error_maps_to_the_error_row():
    """The declared-error surface flows back as data — the audit row
    records THAT outcome (the dispute record), never a fabricated ok."""

    class _FailingRegistry(ToolRegistry):
        def dispatch(self, name, arguments):
            raise AuthorizationError("the tool refused")

    audit = _RecordingAudit()
    registry = _FailingRegistry()
    # The tool must be REGISTERED: the unregistered refusal precedes the
    # started event (#2818), so an empty registry would raise there
    # instead of exercising the declared-error mapping this test pins.
    registry.register(TOOL, lambda **kwargs: {"outcome": "success"})
    dispatcher = ToolDispatcher(
        registry=registry,
        monitor=_monitor(),
        token=CancellationToken(),
        emitter=EventEmitter(run_id="run-audited-error"),
        audit=audit,
    )
    from agent.dispatcher import dispatch_measured

    asyncio.run(
        dispatch_measured(dispatcher, dispatcher._monitor, _ToolCallRequest(call_id="c1", name=TOOL.name, arguments={}))
    )
    row_request, payload, _duration, _bytes, _key = audit.rows[0]
    assert payload["error"]["code"] == "authorization_failure"


def test_an_audit_refusal_fails_the_dispatch_fail_closed():
    """A store outage on the audit path is NOT tool data: the row is the
    exactly-once evidence, and a dispatch whose evidence cannot be written
    propagates the refusal (the loop hands it to the governed run's error
    terminal) — never a result the model reads while the row is missing."""
    from agent.dispatcher import dispatch_measured
    from agent.run_store import RunStoreUnavailable

    audit = _RecordingAudit(failure=RunStoreUnavailable("the store did not answer"))
    dispatcher = _audited_dispatcher(audit)
    with pytest.raises(RunStoreUnavailable):
        asyncio.run(
            dispatch_measured(
                dispatcher, dispatcher._monitor, _ToolCallRequest(call_id="c1", name=TOOL.name, arguments={})
            )
        )
    assert audit.rows == []


def test_an_intercepted_call_writes_no_row():
    """The interception happens BEFORE the dispatch: the pending call the
    pause carries is the record of it (its row is the RESUMED dispatch's,
    with the approval facts)."""
    from agent.dispatcher import dispatch_measured

    audit = _RecordingAudit()
    dispatcher = _audited_dispatcher(audit, approval=True)
    with pytest.raises(ApprovalRequired):
        asyncio.run(
            dispatch_measured(
                dispatcher, dispatcher._monitor, _ToolCallRequest(call_id="c1", name=TOOL.name, arguments={})
            )
        )
    assert audit.rows == []
