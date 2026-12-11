# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The bounded smoke probe — the evidence producer and its pieces.

Mutation-sensitive pins: the toolset is exactly search + read over the port
(the executors adapt arguments into the contract's types — English
passthrough, closed SourceRef union, extra argument fields refused), the
probe run produces the comparable evidence record (outcome, counts,
wall clock, usage as served) for every terminal shape — answered, error,
budget-exhausted, cancelled — and the probe-local model client mirrors the
recorded generation conventions (fixed params, tools carried, override-first
model id, typed transient failures).
"""

import asyncio
import json
import math

import pytest
from conftest import (
    ENDPOINT,
    AgentFakePort,
    HangingLoopModel,
    PreparationFakeTransport,
    ScriptedLoopModel,
    cancel_when_started,
    canned_read_result,
    canned_search_result,
    document_registry,
    multihop_turns,
    preparation_model_entry,
    run_budget,
    verifier_config,
)

from agent.cancellation import CancellationToken
from agent.config import NoAgentConfig
from agent.runtime import (
    OUTCOME_ANSWERED,
    OUTCOME_BUDGET_EXHAUSTED,
    OUTCOME_CANCELLED,
    OUTCOME_ERROR,
)
from capabilities.adapters.vllm import VllmModelClient, VllmTransientError
from capabilities.contract import CallerContext, QueryPreparationStatus
from capabilities.model import ModelTurn, ToolCallRequest
from measurement.probe import (
    PROBE_OPERATION_BUDGET,
    QUESTION_ID,
    RUNTIME_ID,
    TOOLSET,
    ProbeConfig,
    build_port,
    run_probe,
)
from preparation.translation import MAX_SANE_TOKENS

PROBE_CONTEXT = CallerContext(authorized_graph_names=("GRAPH",))


def _search_result(*, concept=False):
    return canned_search_result(concept=concept)


def _port() -> AgentFakePort:
    return AgentFakePort(search_result=_search_result(), read_result=canned_read_result())


def _turns(content="the answer"):
    return multihop_turns(answer=content)


# ---------------------------------------------------------------------
# The toolset: exactly search + read, executors bound to the port
# ---------------------------------------------------------------------


def test_the_toolset_is_exactly_the_two_document_tools():
    registry = document_registry(_port(), PROBE_CONTEXT, PROBE_OPERATION_BUDGET)
    assert registry.names() == ("search_knowledge", "read_source")
    assert [definition["function"]["name"] for definition in registry.definitions()] == list(TOOLSET)


def test_the_search_executor_adapts_arguments_into_the_contract_types():
    port = _port()
    registry = document_registry(port, PROBE_CONTEXT, PROBE_OPERATION_BUDGET)
    result = asyncio.run(registry.dispatch("search_knowledge", {"query": "complaint handling"}))

    call = port.search_calls[0]
    assert call["request"].query.text == "complaint handling"
    # The probe question is English by construction: passthrough, no
    # preparation call in the loop.
    assert call["request"].query.preparation_status == QueryPreparationStatus.PASSTHROUGH_ENGLISH
    assert call["context"] == PROBE_CONTEXT
    assert call["budget"] == PROBE_OPERATION_BUDGET
    assert result == _search_result().model_dump(mode="json")


def test_the_read_executor_resolves_both_source_ref_variants():
    port = _port()
    registry = document_registry(port, PROBE_CONTEXT, PROBE_OPERATION_BUDGET)
    legacy = asyncio.run(registry.dispatch("read_source", {"target": {"file_id": "f-1"}}))
    okf = asyncio.run(registry.dispatch("read_source", {"target": {"repo_id": "r-1", "concept_id": "c-1"}}))

    assert port.read_calls[0]["request"].target.file_id == "f-1"
    assert port.read_calls[1]["request"].target.repo_id == "r-1"
    assert port.read_calls[1]["request"].target.concept_id == "c-1"
    assert legacy["provenance"] == {"file_id": "f-1"}
    assert okf["outcome"] == "success"  # both dispatches completed on the canned card


def test_the_contract_refuses_malformed_arguments_and_smuggled_target_fields():
    registry = document_registry(_port(), PROBE_CONTEXT, PROBE_OPERATION_BUDGET)
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        asyncio.run(registry.dispatch("search_knowledge", {}))  # no query
    with pytest.raises(ValidationError):
        # extra="forbid" on the contract's SourceRef union: the model
        # cannot smuggle a field into the target
        asyncio.run(registry.dispatch("read_source", {"target": {"file_id": "f-1", "graph_name": "other"}}))
    with pytest.raises(ValidationError):
        asyncio.run(registry.dispatch("read_source", {"target": {"concept_id": "c-1"}}))  # no repo_id


def test_smuggled_argument_fields_change_nothing_the_port_sees():
    # The query is the only thing the model contributes: a smuggled
    # scope field in the arguments is dead weight — the narrowing travels
    # in the fixed context, never in the arguments.
    port = _port()
    registry = document_registry(port, PROBE_CONTEXT, PROBE_OPERATION_BUDGET)
    asyncio.run(registry.dispatch("search_knowledge", {"query": "q", "graph_name": "other", "user_id": "attacker"}))
    call = port.search_calls[0]
    assert call["request"].query.text == "q"
    assert call["context"] == PROBE_CONTEXT


# ---------------------------------------------------------------------
# The probe run: one record per run, comparable across candidates
# ---------------------------------------------------------------------


def test_the_probe_records_the_answered_multihop_run():
    evidence = asyncio.run(run_probe(port=_port(), context=PROBE_CONTEXT, model_client=ScriptedLoopModel(_turns())))

    assert evidence.runtime_id == RUNTIME_ID == "custom-minimal-loop"
    assert evidence.toolset == ("search_knowledge", "read_source")
    assert evidence.question_id == QUESTION_ID == "probe-multihop-001"
    assert evidence.outcome == OUTCOME_ANSWERED
    assert (evidence.steps, evidence.model_calls, evidence.tool_calls) == (3, 3, 2)
    assert evidence.wall_clock_seconds >= 0
    assert evidence.error is None
    dumped = json.dumps(evidence.as_dict())
    assert json.loads(dumped)["outcome"] == OUTCOME_ANSWERED


def test_the_probe_records_an_unregistered_dispatch_as_an_error():
    turns = (ModelTurn(tool_calls=(ToolCallRequest(call_id="c-1", name="not_a_tool", arguments={}),)),)
    evidence = asyncio.run(run_probe(port=_port(), context=PROBE_CONTEXT, model_client=ScriptedLoopModel(turns)))
    assert evidence.outcome == OUTCOME_ERROR
    assert "not_a_tool" in evidence.error


def test_the_probe_records_budget_exhaustion_with_the_smoke_bounds_overridden():
    evidence = asyncio.run(
        run_probe(
            port=_port(),
            context=PROBE_CONTEXT,
            model_client=ScriptedLoopModel(_turns()),
            run_budget=run_budget(max_model_calls=1),
        )
    )
    assert evidence.outcome == OUTCOME_BUDGET_EXHAUSTED
    assert evidence.model_calls == 1  # the refused model call never counted
    assert evidence.steps == 2  # the second iteration opened, but its model call was refused


def test_a_cancelled_probe_records_outcome_cancelled():
    recorder: dict = {}
    token = CancellationToken()

    async def scenario():
        asyncio.get_running_loop().create_task(cancel_when_started(recorder, token))
        return await run_probe(
            port=_port(), context=PROBE_CONTEXT, model_client=HangingLoopModel(recorder), token=token
        )

    evidence = asyncio.run(scenario())
    assert evidence.outcome == OUTCOME_CANCELLED
    assert recorder["cancelled_in_flight"] is True  # the cancellation reached the in-flight call
    assert (evidence.steps, evidence.model_calls, evidence.tool_calls) == (1, 1, 0)  # the partial counts survive


def test_the_probe_records_usage_when_the_endpoint_serves_it():
    turns = (
        ModelTurn(
            tool_calls=(ToolCallRequest(call_id="call-1", name="search_knowledge", arguments={"query": "q"}),),
            prompt_tokens=101,
            completion_tokens=23,
        ),
        ModelTurn(content="the answer", prompt_tokens=9, completion_tokens=4),
    )
    evidence = asyncio.run(run_probe(port=_port(), context=PROBE_CONTEXT, model_client=ScriptedLoopModel(turns)))
    assert (evidence.prompt_tokens, evidence.completion_tokens) == (110, 27)


# ---------------------------------------------------------------------
# The probe-local model client: the recorded conventions
# ---------------------------------------------------------------------


# ---------------------------------------------------------------------
# The config: the recorded bearer convention and tolerant timeout reads
# ---------------------------------------------------------------------


def test_the_generation_bearer_falls_back_to_the_gpu_node_key():
    # The canonical venue carries only VLLM_API_KEY (the GPU key): the
    # in-process probe inherits the operator's shell, not a compose
    # mapping, so without the fallback the first generation call 401s.
    config = NoAgentConfig.load(env={"VLLM_API_KEY": "gpu-key"}).model_config()
    assert config.bearer == "gpu-key"


def test_the_recorded_bearer_wins_when_both_keys_are_set():
    config = NoAgentConfig.load(env={"OPENAI_API_KEY": "recorded", "VLLM_API_KEY": "gpu"}).model_config()
    assert config.bearer == "recorded"
    assert config.discovery_bearer == "gpu"


@pytest.mark.parametrize("knob,default", [("MODEL_LLM_TIMEOUT_SECONDS", 180.0), ("MODEL_PROBE_TIMEOUT_SECONDS", 10.0)])
def test_a_set_to_empty_timeout_knob_falls_back_to_its_default(knob, default):
    # The recorded convention (the tolerant _env_float read): an
    # empty value is unset, never a startup crash.
    config = NoAgentConfig.load(env={knob: ""}).model_config()
    field = "llm_timeout_seconds" if knob == "MODEL_LLM_TIMEOUT_SECONDS" else "discovery_timeout_seconds"
    assert getattr(config, field) == default


def _chat_body(content=None, tool_calls=None, finish_reason="stop", usage=None):
    message = {}
    if content is not None:
        message["content"] = content
    if tool_calls is not None:
        message["tool_calls"] = tool_calls
    return {"choices": [{"message": message, "finish_reason": finish_reason}], "usage": usage or {}}


def _transport(chat_answer, model_entry=None):
    return PreparationFakeTransport(
        {
            f"{ENDPOINT}/v1/models": model_entry or preparation_model_entry(),
            f"{ENDPOINT}/v1/chat/completions": chat_answer,
        }
    )


def test_complete_sends_the_recorded_payload_and_parses_a_tool_call_turn():
    transport = _transport(
        (
            200,
            _chat_body(
                tool_calls=[
                    {
                        "id": "tc-1",
                        "type": "function",
                        "function": {"name": "search_knowledge", "arguments": '{"query": "q"}'},
                    }
                ],
                finish_reason="tool_calls",
                usage={"prompt_tokens": 101, "completion_tokens": 23},
            ),
        )
    )
    client = VllmModelClient(verifier_config(), transport=transport)
    turn = asyncio.run(
        client.complete([{"role": "user", "content": "q"}], ({"type": "function"},), max_output_tokens=None)
    )

    assert turn.content is None
    assert turn.tool_calls == (ToolCallRequest(call_id="tc-1", name="search_knowledge", arguments={"query": "q"}),)
    assert turn.finish_reason == "tool_calls"
    assert (turn.prompt_tokens, turn.completion_tokens) == (101, 23)
    payload = transport.calls[-1]["payload"]
    assert payload["model"] == "served-model"
    assert payload["temperature"] == 0.01
    assert payload["top_p"] == 0.95
    assert payload["frequency_penalty"] == 0.0
    assert payload["stream"] is False
    assert payload["tools"] == [{"type": "function"}]
    assert payload["tool_choice"] == "auto"
    assert "max_tokens" not in payload  # the bound was None: the field is omitted
    assert "response_format" not in payload  # no format asked, no field sent


def test_complete_rides_the_json_object_format_when_the_caller_asks_for_it():
    """The caller's response format rides the request verbatim."""
    transport = _transport((200, _chat_body(content="ok")))
    client = VllmModelClient(verifier_config(), transport=transport)
    turn = asyncio.run(
        client.complete(
            [{"role": "user", "content": "q"}],
            (),
            max_output_tokens=None,
            response_format={"type": "json_object"},
        )
    )

    assert turn.content == "ok"
    payload = transport.calls[-1]["payload"]
    assert payload["response_format"] == {"type": "json_object"}


@pytest.mark.parametrize(
    ("served", "expected"),
    [
        ({"prompt_tokens": 101, "completion_tokens": 23}, (101, 23)),  # the plain ints
        ({"prompt_tokens": 101.0, "completion_tokens": 23.0}, (101, 23)),  # proxy float serialization
        ({"prompt_tokens": "101", "completion_tokens": "23"}, (101, 23)),  # proxy digit-string serialization
        ({"prompt_tokens": 101.5, "completion_tokens": 23}, (None, 23)),  # a fractional float is garbage
        ({"prompt_tokens": True, "completion_tokens": 23}, (None, 23)),  # a boolean is never a count
        ({"prompt_tokens": "many", "completion_tokens": 23}, (None, 23)),  # a non-numeric string is garbage
        ({"prompt_tokens": 1.0e15, "completion_tokens": 23}, (None, 23)),  # over MAX_SANE_TOKENS: garbage
        ({"prompt_tokens": MAX_SANE_TOKENS, "completion_tokens": 23}, (MAX_SANE_TOKENS, 23)),  # cap edge accepted
        ({"prompt_tokens": MAX_SANE_TOKENS + 1, "completion_tokens": 23}, (None, 23)),  # one past the cap is garbage
        ({"prompt_tokens": 0, "completion_tokens": 23}, (None, 23)),  # a non-positive count is garbage
    ],
)
def test_complete_accepts_the_numeric_forms_proxies_serve_for_usage(served, expected):
    # The stance and the sane cap are `_usage_field`'s
    # (capabilities/adapters/vllm.py): this table pins each accepted and
    # each rejected shape through the real complete() path.
    transport = _transport((200, _chat_body(content="a", usage=served)))
    client = VllmModelClient(verifier_config(), transport=transport)
    turn = asyncio.run(client.complete([{"role": "user", "content": "q"}], (), max_output_tokens=None))

    assert (turn.prompt_tokens, turn.completion_tokens) == expected


def test_complete_omits_the_tool_fields_when_no_tools_are_declared():
    """The aux callers (the grounding judge) speak without a toolset: an
    empty `tools: []` is not portable across OpenAI-compatible endpoints
    (several validators reject it with 400) — the fields are omitted, not
    sent empty, or every judged verdict on such an endpoint degrades to
    unverified."""
    transport = _transport((200, _chat_body(content='{"verdict": "grounded"}')))
    client = VllmModelClient(verifier_config(), transport=transport)
    turn = asyncio.run(client.complete([{"role": "user", "content": "q"}], (), max_output_tokens=None))

    assert turn.content == '{"verdict": "grounded"}'
    payload = transport.calls[-1]["payload"]
    assert "tools" not in payload
    assert "tool_choice" not in payload


def test_complete_carries_the_output_bound_when_the_window_has_room():
    # Passthrough: the run allowance (1234) is below what one call can
    # serve against the window (the 65536 fallback — discovery is skipped
    # via the model-id override — minus 128 safety and the tiny prompt
    # estimate), so the bound rides verbatim.
    transport = _transport((200, _chat_body(content="a")))
    client = VllmModelClient(verifier_config(), transport=transport)
    asyncio.run(client.complete([], (), max_output_tokens=1234))
    assert transport.calls[-1]["payload"]["max_tokens"] == 1234


def test_complete_caps_the_bound_to_the_window_room():
    # The run-level allowance may exceed the endpoint's window (the smoke
    # budget's 524288 tokens vs a 1000-token window here): sending it
    # verbatim makes vLLM reject every call — the bound is capped to the
    # room (window − prompt estimate − 128 safety).
    transport = _transport((200, _chat_body(content="a")))
    config = verifier_config(AGENT_WINDOW_OVERRIDE_TOKENS="1000")
    asyncio.run(VllmModelClient(config, transport=transport).complete([], (), max_output_tokens=5000))
    payload = transport.calls[-1]["payload"]
    # The offset lands OUTSIDE the chars-per-token division: "[]" is 2 chars
    # = ceil(2/4) = 1 estimated token, + 20 offset tokens = 21, room 851.
    # Inside the division the offset would contribute only 5 (room 866).
    expected_room = 1000 - (math.ceil(len("[]") / 4) + 20) - 128
    assert payload["max_tokens"] == expected_room


def test_complete_omits_the_bound_when_the_prompt_leaves_no_room():
    # An oversized prompt fails honestly on its own (vLLM names the
    # overflow); no max_tokens is invented for a call that cannot run.
    transport = _transport((200, _chat_body(content="a")))
    config = verifier_config(AGENT_WINDOW_OVERRIDE_TOKENS="100")
    asyncio.run(VllmModelClient(config, transport=transport).complete([], (), max_output_tokens=5000))
    assert "max_tokens" not in transport.calls[-1]["payload"]


def test_the_declared_tools_count_against_the_window_room():
    # The tools are part of the request the endpoint sees: their serialized
    # schemas are the dominant term of a tool-shaped call, and a room
    # computed without them would overstate what one call can serve (the
    # overflow the cap arithmetic exists to prevent).
    transport = _transport((200, _chat_body(content="a")))
    config = verifier_config(AGENT_WINDOW_OVERRIDE_TOKENS="1000")
    tools = ({"type": "function", "function": {"name": "search_knowledge", "description": "x" * 400}},)
    asyncio.run(VllmModelClient(config, transport=transport).complete([], tools, max_output_tokens=5000))
    payload = transport.calls[-1]["payload"]
    request_chars = len("[]") + len(json.dumps(list(tools)))
    expected_room = 1000 - (math.ceil(request_chars / 4) + 20) - 128
    assert payload["max_tokens"] == expected_room


def test_a_toolset_that_fills_the_window_omits_the_bound():
    # A declaration larger than the window leaves no room: the bound is
    # omitted (the endpoint rejection is the honest failure), never sent
    # oversized.
    transport = _transport((200, _chat_body(content="a")))
    config = verifier_config(AGENT_WINDOW_OVERRIDE_TOKENS="200")
    tools = ({"type": "function", "function": {"name": "search_knowledge", "description": "x" * 2000}},)
    asyncio.run(VllmModelClient(config, transport=transport).complete([], tools, max_output_tokens=5000))
    assert "max_tokens" not in transport.calls[-1]["payload"]


def test_complete_carries_the_bearer_when_configured():
    transport = _transport((200, _chat_body(content="a")))
    config = verifier_config(OPENAI_API_KEY="sk-data")
    asyncio.run(VllmModelClient(config, transport=transport).complete([], (), max_output_tokens=None))
    assert transport.calls[-1]["headers"] == {"Authorization": "Bearer sk-data"}


@pytest.mark.parametrize(
    ("served", "honored"),
    [
        (8192, True),  # the plain int
        (8192.0, True),  # proxy float serialization
        ("8192", True),  # proxy digit-string serialization
        (True, False),  # a boolean is a malformed answer, not a 1-token window
        (0, False),  # a non-positive window is garbage
        (1.0e15, False),  # an absurd window would disable the overflow guard
    ],
)
def test_the_discovered_window_accepts_the_numeric_forms_proxies_serve(served, honored):
    # The discovered max_model_len anchors the per-call cap: a proxy that
    # serializes it as a float or a digit string must still be honored, or
    # the caps are sized against the wrong (fallback) window. A bound
    # larger than an HONORED 8192 window is capped to its room; a DROPPED
    # value falls back to the configured 65536 tier, where the allowance
    # rides verbatim.
    transport = _transport((200, _chat_body(content="a")), model_entry=preparation_model_entry(max_model_len=served))
    client = VllmModelClient(verifier_config(VLLM_LLM_MODEL_ID=""), transport=transport)
    asyncio.run(client.complete([], (), max_output_tokens=50_000))
    payload = transport.calls[-1]["payload"]
    if honored:
        assert payload["max_tokens"] == 8192 - (math.ceil(len("[]") / 4) + 20) - 128
    else:
        assert payload["max_tokens"] == 50_000


def test_the_model_id_override_means_no_discovery_probe():
    transport = _transport((200, _chat_body(content="a")))
    asyncio.run(VllmModelClient(verifier_config(), transport=transport).complete([], (), max_output_tokens=None))
    assert [call["url"] for call in transport.calls] == [f"{ENDPOINT}/v1/chat/completions"]


def test_the_model_id_is_discovered_when_no_override_is_set():
    transport = _transport(
        (200, _chat_body(content="a")), model_entry=preparation_model_entry(model_id="discovered-model")
    )
    client = VllmModelClient(verifier_config(VLLM_LLM_MODEL_ID=""), transport=transport)
    asyncio.run(client.complete([], (), max_output_tokens=None))
    assert [call["url"] for call in transport.calls] == [f"{ENDPOINT}/v1/models", f"{ENDPOINT}/v1/chat/completions"]
    assert transport.calls[-1]["payload"]["model"] == "discovered-model"


def test_every_failure_shape_is_the_typed_transient():
    config = verifier_config()
    with pytest.raises(VllmTransientError, match="answered 500"):
        asyncio.run(
            VllmModelClient(config, transport=_transport((500, "boom"))).complete([], (), max_output_tokens=None)
        )
    with pytest.raises(VllmTransientError, match="no choice"):
        asyncio.run(
            VllmModelClient(config, transport=_transport((200, {"choices": []}))).complete(
                [], (), max_output_tokens=None
            )
        )
    with pytest.raises(VllmTransientError, match="not valid JSON"):
        asyncio.run(
            VllmModelClient(
                config,
                transport=_transport(
                    (
                        200,
                        _chat_body(
                            tool_calls=[
                                {"id": "tc-1", "type": "function", "function": {"name": "t", "arguments": "not-json"}}
                            ]
                        ),
                    )
                ),
            ).complete([], (), max_output_tokens=None)
        )
    with pytest.raises(VllmTransientError, match="discovery failed"):
        asyncio.run(
            VllmModelClient(
                verifier_config(VLLM_LLM_MODEL_ID=""), transport=PreparationFakeTransport(error=OSError("down"))
            ).complete([], (), max_output_tokens=None)
        )


def test_a_non_object_tool_arguments_payload_is_refused():
    transport = _transport(
        (
            200,
            _chat_body(
                tool_calls=[{"id": "tc-1", "type": "function", "function": {"name": "t", "arguments": "[1, 2]"}}]
            ),
        )
    )
    with pytest.raises(VllmTransientError, match="not a JSON object"):
        asyncio.run(VllmModelClient(verifier_config(), transport=transport).complete([], (), max_output_tokens=None))


def test_a_tool_call_without_an_id_is_a_response_shape_defect():
    # The loop echoes the id back as tool_call_id on the follow-up request;
    # an empty shared id would be rejected by a strict OpenAI-compatible
    # server on the NEXT call, disguising a response-shape defect as a
    # transient failure. The probe names it here instead.
    transport = _transport(
        (
            200,
            _chat_body(
                tool_calls=[{"type": "function", "function": {"name": "t", "arguments": "{}"}}],
            ),
        )
    )
    with pytest.raises(VllmTransientError, match="carries no id"):
        asyncio.run(VllmModelClient(verifier_config(), transport=transport).complete([], (), max_output_tokens=None))


# ---------------------------------------------------------------------
# The live assembly: the port and its caller context from the env knobs
# ---------------------------------------------------------------------


def _live_env(**overrides):
    values = {
        "TEI_EMBEDDING_ENDPOINT": "http://tei.invalid/embed",
        "TEI_RERANKING_ENDPOINT": "http://rerank.invalid",
        "ARANGO_URL": "http://arango.invalid:8529",
        "AGENT_DOCREPO_URL": "http://docrepo.invalid",
        # The pillar is deployed in this env: the okf-server base URL is
        # then required (the fail-closed read), and the CAP-1 identity join
        # is part of the retrieval.
        "OKF_ENABLED": "1",
        "AGENT_OKF_URL": "http://okf.invalid",
        "AGENT_AUTHORIZED_GRAPHS": "GRAPH",
    }
    return {**values, **overrides}


def _legacy_env(**overrides):
    """The env of a deployment WITHOUT the OKF pillar: the legacy mode,
    where the deployment's declared corpus is the authority."""
    values = _live_env(OKF_ENABLED="0")
    del values["AGENT_OKF_URL"]
    return {**values, **overrides}


def test_build_port_assembles_the_executor_and_its_context():
    env = _legacy_env()
    port, context = build_port(ProbeConfig.load(env=env), env=env)
    # The context carries AUTHORIZATION only (#2502) — no identity.
    assert context.authorized_graph_names == ("GRAPH",)
    # The executor enforces the context's set — the probe caller walks the
    # same authorization path a request takes.
    assert hasattr(port, "read_source")


def test_build_port_resolves_authorized_repo_pairs():
    env = _legacy_env(AGENT_AUTHORIZED_REPOS="repo-a:GRAPH, repo-b:GRAPH")
    _, context = build_port(ProbeConfig.load(env=env), env=env)
    assert [(repo.repo_id, repo.graph_name) for repo in context.authorized_repos] == [
        ("repo-a", "GRAPH"),
        ("repo-b", "GRAPH"),
    ]


def test_build_port_refuses_a_malformed_repo_pair():
    env = _legacy_env(AGENT_AUTHORIZED_REPOS="repo-a")
    with pytest.raises(ValueError, match="repo_id:graph_name"):
        build_port(ProbeConfig.load(env=env), env=env)


@pytest.mark.parametrize("knob", ["AGENT_DOCREPO_URL", "AGENT_AUTHORIZED_GRAPHS"])
def test_build_port_refuses_a_missing_knob_by_name(knob):
    env = _legacy_env()
    del env[knob]
    with pytest.raises(ValueError, match=knob):
        build_port(ProbeConfig.load(env=env), env=env)


def test_build_port_refuses_a_missing_okf_url_by_name():
    """With the pillar deployed, the scope authority's base URL is a knob
    the operator must name."""
    env = _live_env()
    del env["AGENT_OKF_URL"]
    with pytest.raises(ValueError, match="AGENT_OKF_URL"):
        build_port(ProbeConfig.load(env=env), env=env)


def test_the_okf_leg_refuses_an_empty_probe_bearer_by_name():
    """In OKF mode the probe's scope is derived with the caller's own
    bearer: an empty bearer refuses the probe BY NAME — never a silent
    kill, and never the legacy corpus standing in for it."""
    env = _live_env()
    with pytest.raises(ValueError, match="AGENT_PROBE_BEARER"):
        build_port(ProbeConfig.load(env=env), env=env)


def test_the_okf_leg_measures_the_scope_the_authority_answers(monkeypatch):
    """The probe measures the scope the authority answers for the probe's
    bearer — the same derivation a governed run takes."""
    from conftest import FakeScopeResolver, adapters_stub

    import measurement.probe as probe_module
    from agent.scope import ScopeMode

    seen = {}

    class RecordingResolver(FakeScopeResolver):
        mode = ScopeMode.OKF

        async def resolve(self, key, bearer):
            seen["bearer"] = bearer
            seen["key"] = key
            return await super().resolve(key, bearer)

    env = _live_env(AGENT_PROBE_BEARER="Bearer probe-token")
    monkeypatch.setattr(
        probe_module,
        "build_stateless_adapters",
        lambda env=None: adapters_stub(scope_resolver=RecordingResolver(graph_names=("OKF_a_v1",))),
    )
    _, context = build_port(ProbeConfig.load(env=env), env=env)
    assert context.authorized_graph_names == ("OKF_a_v1",)
    assert seen["bearer"] == "Bearer probe-token"


def test_the_okf_leg_names_an_authority_refusal_instead_of_raising_it(monkeypatch):
    """The probe's own standard: every refusal is NAMED. An authority that
    cannot answer raises the probe's ValueError naming the knobs, never a
    raw ScopeUnavailable traceback out of build_port."""
    from conftest import adapters_stub

    import measurement.probe as probe_module
    from agent.scope import ScopeMode, ScopeUnavailable

    class UnavailableResolver:
        mode = ScopeMode.OKF

        async def resolve(self, key, bearer):
            raise ScopeUnavailable("the scope authority could not be reached")

    env = _live_env(AGENT_PROBE_BEARER="Bearer probe-token")
    monkeypatch.setattr(
        probe_module,
        "build_stateless_adapters",
        lambda env=None: adapters_stub(scope_resolver=UnavailableResolver()),
    )
    with pytest.raises(ValueError, match="AGENT_OKF_URL"):
        build_port(ProbeConfig.load(env=env), env=env)


def test_the_okf_leg_points_a_rights_refusal_at_the_token(monkeypatch):
    """A refusal that is a RIGHTS fact points at the token: the URL
    answered — the outage advice would send the operator auditing a knob
    that works."""
    from conftest import adapters_stub

    import measurement.probe as probe_module
    from agent.scope import ScopeMode, ScopeRefused

    class RefusingResolver:
        mode = ScopeMode.OKF

        async def resolve(self, key, bearer):
            raise ScopeRefused("the scope authority grants this caller no read scope")

    env = _live_env(AGENT_PROBE_BEARER="Bearer probe-token")
    monkeypatch.setattr(
        probe_module,
        "build_stateless_adapters",
        lambda env=None: adapters_stub(scope_resolver=RefusingResolver()),
    )
    with pytest.raises(ValueError, match="AGENT_PROBE_BEARER") as refused:
        build_port(ProbeConfig.load(env=env), env=env)
    assert "AGENT_OKF_URL" not in str(refused.value)


def test_a_bearer_whose_payload_is_not_an_object_yields_no_claims():
    """The cache key reads claims by NAME: a payload that decodes to JSON
    that is not an object is no claims — the empty-claims key, never an
    AttributeError."""
    import base64

    def _b64(raw: str) -> str:
        return base64.urlsafe_b64encode(raw.encode()).decode().rstrip("=")

    from measurement.probe import _claims_of

    token = _b64('{"alg":"none"}') + "." + _b64('["a","b"]') + ".x"
    assert _claims_of("Bearer " + token) == {}
    assert _claims_of("Bearer " + _b64('{"alg":"none"}') + "." + _b64("not json") + ".x") == {}


def test_the_okf_leg_keys_the_tenant_through_the_ingress_normalizer(monkeypatch):
    """The probe's cache key carries the SAME normalized tenant a governed
    run's does: the internal-host alias of the deployment's realm rewrites
    onto the public issuer: the raw-iss key would split one realm into
    two partitions here too."""
    import base64
    import json

    from conftest import FakeScopeResolver, adapters_stub

    import auth as auth_module
    import measurement.probe as probe_module
    from agent.scope import ScopeMode

    def _b64(payload: dict) -> str:
        return base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")

    monkeypatch.setenv("KEYCLOAK_INTERNAL_URL", "http://keycloak-internal:8080")
    auth_module._reset_for_testing()
    alias = f"http://keycloak-internal:8080/realms/{auth_module._realm()}"
    canonical = f"{auth_module._public_base()}/realms/{auth_module._realm()}"
    # An unverified-decode bearer is enough: the key never decides rights,
    # the claim is what the key reads.
    bearer = "Bearer " + _b64({"alg": "none"}) + "." + _b64({"iss": alias, "sub": "probe-user"}) + ".x"

    seen = {}

    class RecordingResolver(FakeScopeResolver):
        mode = ScopeMode.OKF

        async def resolve(self, key, bearer):
            seen["key"] = key
            return await super().resolve(key, bearer)

    env = _live_env(AGENT_PROBE_BEARER=bearer)
    monkeypatch.setattr(
        probe_module,
        "build_stateless_adapters",
        lambda env=None: adapters_stub(scope_resolver=RecordingResolver(graph_names=("OKF_a_v1",))),
    )
    _, context = build_port(ProbeConfig.load(env=env), env=env)
    assert context.authorized_graph_names == ("OKF_a_v1",)
    assert seen["key"].tenant == canonical
    auth_module._reset_for_testing()


def test_build_port_assembles_without_the_okf_pillar():
    """A deployment that does NOT run the OKF pillar needs no okf-server URL.

    The pillar's posture is the deployment's own (``OKF_ENABLED``); when
    it is off, the okf-server base URL is not a knob the operator must name —
    the assembly runs in the legacy posture instead of refusing to start.
    """

    env = _live_env(OKF_ENABLED="0")
    del env["AGENT_OKF_URL"]
    port, _context = build_port(ProbeConfig.load(env=env), env=env)
    assert hasattr(port, "read_source")
