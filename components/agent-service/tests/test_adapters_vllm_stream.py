# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The vLLM adapter's streaming completion: the deltas the client sees.

The streaming path exists for ONE reason: the client's answer must arrive
token-by-token like the legacy ChatQNA relay, while the loop's governance
stays untouched — the turn the port returns is the SAME ``ModelTurn`` the
non-streaming path returns, the tool-call deltas never reach ``on_delta``
(they are the model's internal JSON, never display text), and the sink may
abort the stream at any delta (the governance's insufficiency gate consults
the ledger before the first delta is released; an aborted stream is a lost
turn whose call still counted server-side).
"""

import asyncio
import json

import httpx
import pytest

from capabilities.adapters.vllm.vllm import VllmModelClient, VllmTransientError
from capabilities.model import TransportStreamStatusError, VllmModelConfig


def _config():
    return VllmModelConfig(
        generation_endpoint="https://llm.invalid",
        model_id_override="ibm-granite/granite-4.1-8b",
        bearer="k",
        discovery_bearer="k",
        tls_verify=False,
        llm_timeout_seconds=30,
        discovery_timeout_seconds=10,
        window_override_tokens=0,
        fallback_window_tokens=4096,
    )


class _FakeStreamTransport:
    """A streaming transport over a recorded event sequence.

    ``events`` are the SSE event payloads the real transport yields: one
    string per SSE EVENT, the event's ``data:`` lines already joined (the
    framing lives in the transport — see the #2380 tests in
    ``test_adapters_httpx.py``). ``post_stream`` yields them verbatim;
    the assertion surface records whether the stream context was CLOSED
    (an abort mid-stream must close it, not leak the connection).
    """

    def __init__(self, events, status=200, error_body=None):
        self._events = events
        self._status = status
        self._error_body = error_body
        self.closed = False
        self.payloads = []

    async def post_stream(self, url, headers, payload, timeout_s):
        self.payloads.append(payload)
        if self._status >= 400:
            self.closed = True
            raise TransportStreamStatusError(self._status, json.dumps(self._error_body))
        try:
            for event in self._events:
                yield event
        finally:
            self.closed = True


def _content_chunk(text, finish_reason=None):
    delta = {"content": text} if text is not None else {}
    if finish_reason:
        delta["finish_reason"] = finish_reason
    return {"choices": [{"delta": delta}]}


def _tool_chunk(name=None, arguments=None, index=0, finish_reason=None):
    calls = [{"index": index}]
    if name:
        calls[0]["id"] = f"call_{index}"
        calls[0]["type"] = "function"
        calls[0]["function"] = {"name": name, "arguments": arguments or ""}
    elif arguments:
        calls[0]["function"] = {"arguments": arguments}
    delta = {"tool_calls": calls}
    if finish_reason:
        delta["finish_reason"] = finish_reason
    return {"choices": [{"delta": delta}]}


def _usage_chunk(prompt, completion):
    return {"choices": [], "usage": {"prompt_tokens": prompt, "completion_tokens": completion}}


def _sse(lines):
    return [json.dumps(line) if not isinstance(line, str) else line for line in lines]


async def _collect(transport, on_delta):
    client = VllmModelClient(_config(), transport=transport)
    deltas = []
    turn = await client.complete(
        [{"role": "user", "content": "q"}],
        (),
        max_output_tokens=100,
        on_delta=on_delta,
    )
    return turn, deltas


def test_content_deltas_flow_to_on_delta_and_turn_matches():
    transport = _FakeStreamTransport(
        _sse(
            [
                _content_chunk("Hel"),
                _content_chunk("lo wo"),
                _content_chunk("rld", finish_reason="stop"),
                _usage_chunk(7, 3),
                "[DONE]",
            ]
        )
    )
    seen = []

    turn, _ = asyncio.run(_collect(transport, seen.append))
    assert seen == ["Hel", "lo wo", "rld"]
    assert turn.content == "Hello world"
    assert turn.tool_calls == ()
    assert turn.finish_reason == "stop"
    assert turn.prompt_tokens == 7 and turn.completion_tokens == 3
    assert transport.closed


def test_tool_call_stream_never_reaches_on_delta():
    """The tool-call deltas are the model's internal JSON: they accumulate
    into the turn and NEVER touch ``on_delta`` — a client that saw them
    would see the model's plumbing, not the answer."""
    transport = _FakeStreamTransport(
        _sse(
            [
                _tool_chunk(name="list_slots", arguments='{"da'),
                _tool_chunk(arguments='te": "2026-12-01"}', index=0),
                _content_chunk(None, finish_reason="tool_calls"),
                "[DONE]",
            ]
        )
    )
    seen = []

    turn, _ = asyncio.run(_collect(transport, seen.append))
    assert seen == []
    assert turn.content is None
    assert len(turn.tool_calls) == 1
    assert turn.tool_calls[0].name == "list_slots"
    assert turn.tool_calls[0].arguments == {"date": "2026-12-01"}
    assert turn.finish_reason == "tool_calls"


def test_mixed_stream_text_flows_and_tools_assemble():
    transport = _FakeStreamTransport(
        _sse(
            [
                _content_chunk("Let me check."),
                _tool_chunk(name="search_knowledge", arguments='{"q": "rag"}', index=0),
                _content_chunk(None, finish_reason="tool_calls"),
                "[DONE]",
            ]
        )
    )
    seen = []

    turn, _ = asyncio.run(_collect(transport, seen.append))
    assert seen == ["Let me check."]
    assert turn.tool_calls[0].name == "search_knowledge"


def test_on_delta_abort_closes_the_stream_and_propagates():
    """The sink's gate may abort at any delta: the exception propagates out
    of ``complete`` (the turn is lost — the governance replaces the text on
    this path) and the stream context closes."""
    transport = _FakeStreamTransport(
        _sse(
            [
                _content_chunk("first"),
                _content_chunk("second"),
                _content_chunk("third", finish_reason="stop"),
            ]
        )
    )

    class _Abort(Exception):
        pass

    async def _run():
        def on_delta(text):
            if text == "second":
                raise _Abort()

        await _collect(transport, on_delta)

    with pytest.raises(_Abort):
        asyncio.run(_run())
    assert transport.closed


def test_stream_http_error_is_the_typed_transient():
    transport = _FakeStreamTransport(_sse([]), status=502, error_body={"error": "bad gateway"})

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))
    assert "502" in str(exc.value)


def test_streaming_payload_carries_stream_and_usage_options():
    transport = _FakeStreamTransport(_sse([_content_chunk("a", finish_reason="stop"), "[DONE]"]))

    asyncio.run(_collect(transport, lambda t: None))
    payload = transport.payloads[0]
    assert payload["stream"] is True
    assert payload["stream_options"] == {"include_usage": True}


def test_unarmed_port_takes_the_non_streaming_path():
    """``on_delta=None`` is today's call verbatim: the recorded
    ``stream: False`` sampling param stays (never ``True``), one
    whole-body read, no ``stream_options``."""

    class _WholeTransport:
        def __init__(self):
            self.payloads = []

        async def post_json(self, url, headers, payload, timeout_s):
            self.payloads.append(payload)
            body = {
                "choices": [{"message": {"content": "whole"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1},
            }
            return 200, body

    transport = _WholeTransport()
    client = VllmModelClient(_config(), transport=transport)
    turn = asyncio.run(client.complete([{"role": "user", "content": "q"}], (), max_output_tokens=100))
    assert turn.content == "whole"
    assert transport.payloads[0]["stream"] is False
    assert "stream_options" not in transport.payloads[0]


# ---------------------------------------------------------------------
# The stream's failure and tolerance contracts (audit gaps)
# ---------------------------------------------------------------------


def test_an_empty_stream_is_the_typed_no_choice_failure():
    """A 200 stream that carries NO choice chunk (usage-only, say) is the
    stream shape of "carries no choice": the typed transient, never a
    None-content answered turn."""
    transport = _FakeStreamTransport(_sse([_usage_chunk(1, 1), "[DONE]"]))

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))
    assert "no choice" in str(exc.value)


def test_malformed_and_non_object_chunks_are_skipped():
    """A keepalive shaped like data (unparseable) or a non-object chunk is
    skipped, not fatal: one garbage line must not kill the call."""
    transport = _FakeStreamTransport(_sse(["not-json", "[]", _content_chunk("a", finish_reason="stop"), "[DONE]"]))
    seen = []

    turn, _ = asyncio.run(_collect(transport, seen.append))
    assert seen == ["a"]
    assert turn.content == "a"


def test_a_stream_timeout_is_the_typed_transient():
    """The stream path wraps the transport's timeout into the typed
    transient — a raw TimeoutError would escape the loop's failure
    classification."""

    class _TimeoutTransport:
        async def post_stream(self, url, headers, payload, timeout_s):
            raise TimeoutError("read timed out")
            yield  # pragma: no cover — makes this an async generator

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(_TimeoutTransport(), lambda t: None))
    assert "TimeoutError" in str(exc.value)


def test_fragmented_tool_arguments_that_are_not_json_are_the_typed_transient():
    """The streamed strictness mirrors the whole-body path's: arguments
    that assemble into non-JSON fail the call, they never reach the loop
    as a garbage dispatch."""
    transport = _FakeStreamTransport(
        _sse(
            [
                _tool_chunk(name="list_slots", arguments='{"da'),
                _tool_chunk(arguments='te": NOT_JSON}', index=0),
                _content_chunk(None, finish_reason="tool_calls"),
                "[DONE]",
            ]
        )
    )

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))
    assert "not valid JSON" in str(exc.value)


# ---------------------------------------------------------------------
# The stream's honesty contracts (review findings: a failed generation
# must never stream back as a successful truncated answer)
# ---------------------------------------------------------------------


def test_an_error_chunk_is_the_typed_transient_carrying_the_engine_message():
    """vLLM's mid-generation failure shape (engine death) yields
    ``{"error": {...}}`` over HTTP 200 and then ``[DONE]`` — the same
    fault surfaces as an HTTP 500 on the whole-body path and fails
    honestly there. The stream path must fail the same way, carrying the
    engine's message, never return the partial text as a success."""
    transport = _FakeStreamTransport(
        _sse(
            [
                _content_chunk("The grievance process takes"),
                {"error": {"message": "engine died mid-generation"}},
                "[DONE]",
            ]
        )
    )
    seen = []

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, seen.append))
    assert "engine died mid-generation" in str(exc.value)


def test_a_stream_that_never_finishes_is_the_typed_transient():
    """A stream whose last choice chunk carries no ``finish_reason`` has
    an UNKNOWN completion — vLLM always sets it on the final chunk, so a
    stream that reaches its end without one is a truncated or malformed
    delivery, never a success. The deltas the client already saw are
    lost, exactly like the whole-body path's failed call."""
    transport = _FakeStreamTransport(_sse([_content_chunk("partial"), _usage_chunk(1, 1), "[DONE]"]))
    seen = []

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, seen.append))
    assert "finish" in str(exc.value).lower()


def test_an_error_chunk_before_any_choice_names_the_engine_not_the_shape():
    """An engine failure that lands before the first content chunk must
    report the ENGINE's message, not the generic no-choice shape error —
    the operator debugs the engine, not the parser."""
    transport = _FakeStreamTransport(_sse([{"error": "the scheduler is wedged"}, "[DONE]"]))

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))
    assert "the scheduler is wedged" in str(exc.value)


def test_the_stream_connection_closes_when_the_loop_breaks_on_done():
    """``[DONE]`` breaks the consumer loop — the transport generator must
    be closed DETERMINISTICALLY at that break (aclosing), not whenever
    the async generator finalizer gets around to it: a pooled connection
    held by a finalized-later generator is a leak the suite cannot see."""
    transport = _FakeStreamTransport(_sse([_content_chunk("a", finish_reason="stop"), "[DONE]"]))

    async def _run():
        client = VllmModelClient(_config(), transport=transport)
        await client.complete([{"role": "user", "content": "q"}], (), max_output_tokens=100, on_delta=lambda t: None)
        # The close must already have happened by the time complete()
        # returns — no pending finalizer, no GC dependency.
        assert transport.closed

    asyncio.run(_run())


# ---------------------------------------------------------------------
# Transport-failure classification parity (issue #2378)
# ---------------------------------------------------------------------


@pytest.mark.parametrize(
    "failure",
    [
        httpx.ConnectError("connection refused"),
        httpx.ReadError("connection reset mid-stream"),
        httpx.RemoteProtocolError("peer closed connection without sending the complete body"),
    ],
)
def test_streamed_transport_failures_classify_like_the_whole_body_path(failure):
    """ONE classification rule per fault, whatever the delivery path: the
    whole-body path wraps every transport failure into the typed transient,
    and the streamed path must not surface a raw ``httpx.ReadError`` where
    the identical fault on the whole-body path surfaces
    ``VllmTransientError`` (issue #2378). The original rides as the
    ``__cause__``, so the upstream error body stays reachable — the same
    contract the whole-body wrap keeps."""

    class _WholeRaisingTransport:
        async def post_json(self, url, headers, payload, timeout_s):
            raise failure

    class _StreamRaisingTransport:
        async def post_stream(self, url, headers, payload, timeout_s):
            raise failure
            yield  # pragma: no cover — makes this an async generator

    whole_client = VllmModelClient(_config(), transport=_WholeRaisingTransport())
    with pytest.raises(VllmTransientError) as whole:
        asyncio.run(whole_client.complete([{"role": "user", "content": "q"}], (), max_output_tokens=100))

    with pytest.raises(VllmTransientError) as streamed:
        asyncio.run(_collect(_StreamRaisingTransport(), lambda t: None))

    assert str(streamed.value) == str(whole.value)
    assert streamed.value.__cause__ is failure
