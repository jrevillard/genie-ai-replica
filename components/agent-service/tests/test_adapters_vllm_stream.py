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
import logging
import sys
import time

import httpx
import pytest

from agent.events import MESSAGE_TRUNCATION
from capabilities.adapters.vllm.vllm import VllmModelClient, VllmTransientError
from capabilities.model import TransportStreamStatusError, VllmModelConfig


class _Abort(Exception):
    """The caller's own abort (a governance stop): the sink raises it."""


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


class _DyingStreamTransport:
    """The transport that dies mid-stream: one unreadable body, then the
    connection fails under the caller."""

    def __init__(self, failure):
        self._failure = failure
        self.closed = False

    async def post_stream(self, url, headers, payload, timeout_s):
        try:
            yield "not-json"
            raise self._failure
        finally:
            self.closed = True


class _CloseFailingStreamTransport(_FakeStreamTransport):
    """The transport whose TEARDOWN fails: it serves its events like the
    fake, and the generator's ``aclose`` raises the recorded failure."""

    def __init__(self, events, close_failure):
        super().__init__(events)
        self._close_failure = close_failure

    async def post_stream(self, url, headers, payload, timeout_s):
        try:
            async for event in super().post_stream(url, headers, payload, timeout_s):
                yield event
        finally:
            raise self._close_failure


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
    assert str(exc.value) == "the generation response carries no choice"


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


def test_a_synchronous_factory_raise_is_classified_too():
    """The parity above proves the failure raised at the FIRST read; a plain
    ``post_stream`` that raises before returning its iterator is the other
    half of the same promise ('every transport failure is transient') and
    used to escape raw (#2751)."""

    class _FactoryRaisingTransport:
        def post_stream(self, url, headers, payload, timeout_s):
            raise httpx.ConnectError("connection refused")

    with pytest.raises(VllmTransientError) as streamed:
        asyncio.run(_collect(_FactoryRaisingTransport(), lambda t: None))

    assert "ConnectError" in str(streamed.value)
    assert isinstance(streamed.value.__cause__, httpx.ConnectError)


# ---------------------------------------------------------------------
# The stream's tolerance of a non-conformant framing (issues #2394,
# #2395)
# ---------------------------------------------------------------------


_VLLM_LOGGER = "capabilities.adapters.vllm.vllm"

# CPython refuses to convert an integer literal of more than this many
# digits (3.11 and later: sys.get_int_max_str_digits(), 4 300 by
# default), so a body of one digit more is a number the decoder reads to
# the end of the payload and then refuses. An interpreter that converts
# integers of any length has no such shape.
_DIGIT_LIMIT = getattr(sys, "get_int_max_str_digits", lambda: 0)()
_DIGITS = _DIGIT_LIMIT + 1 if _DIGIT_LIMIT else 0


def _merged(*bodies) -> str:
    """The payload a separator-less endpoint delivers: ONE event whose body
    carries several bodies, joined the way the transport joins an event's
    ``data:`` lines (``\\n`` — see the framing tests in
    ``test_adapters_httpx.py``)."""
    return "\n".join(bodies)


def _unread_traces(caplog) -> list:
    """The traces that name the events the stream could not read."""
    return [record for record in caplog.records if "unread events" in record.getMessage()]


def test_two_events_merged_by_a_separatorless_endpoint_are_both_served():
    """An endpoint that omits the blank line between two SSE events makes
    the transport join their bodies into ONE payload (#2380 reads it as one
    event, per the framing rules). The joined payload is not one JSON
    value, so BOTH events were lost and the call died with "carries no
    choice" — a whole answer lost to one missing separator. The client
    reads such a payload body by body: each body that is one JSON object
    is an event of its own (issue #2394)."""
    transport = _FakeStreamTransport(
        [
            _merged(
                json.dumps(_content_chunk("AAA")),
                json.dumps(_content_chunk("BBB", finish_reason="stop")),
            ),
            "[DONE]",
        ]
    )
    seen = []

    turn, _ = asyncio.run(_collect(transport, seen.append))

    assert seen == ["AAA", "BBB"]
    assert turn.content == "AAABBB"
    assert turn.finish_reason == "stop"


def test_a_merged_done_sentinel_closes_the_stream(caplog):
    """The ``[DONE]`` sentinel rides the same stream: an endpoint that omits
    the separator merges it with the last body. It is recognised among the
    bodies — not read as an unreadable one, so it is not COUNTED either —
    the last body is still served, and the stream CLOSES there: a client
    that went on reading would wait for an event that never comes, until
    the read timeout threw the whole answer away. The bodies after the
    sentinel are not events."""
    transport = _FakeStreamTransport(
        [
            _merged(
                json.dumps(_content_chunk("last", finish_reason="stop")),
                "[DONE]",
            ),
            json.dumps(_content_chunk("after the sentinel")),
        ]
    )
    seen = []

    with caplog.at_level(logging.INFO, logger=_VLLM_LOGGER):
        turn, _ = asyncio.run(_collect(transport, seen.append))

    assert seen == ["last"]
    assert turn.content == "last"
    assert turn.finish_reason == "stop"
    assert not _unread_traces(caplog)


@pytest.mark.parametrize(
    ("payload", "expected"),
    [
        pytest.param(
            _merged('{"choices": [{"delta": {"content": "hel', 'lo"}}]}'),
            1,
            id="one_event_cut_in_two",
        ),
        pytest.param(
            _merged(
                '{"choices": [{"delta": {"content": "a',
                'b"}}]}',
                '{"choices": [{"delta": {"content": "c',
                'd"}}]}',
            ),
            2,
            id="two_events_each_cut",
        ),
        pytest.param(
            _merged('{"choices": [{"delta": {"content": "a', "b", 'c"}}]}'),
            1,
            id="one_event_cut_in_three",
        ),
        pytest.param(
            _merged('{"choices": [{"delta": {"content": "', 't3x", "i":', " 3", "}}]}"),
            1,
            id="a_non_object_piece_inside_its_event",
        ),
        pytest.param(
            _merged("nul", "l"),
            1,
            id="a_delivery_reconstructing_into_a_non_object",
        ),
        pytest.param(
            _merged("not-json", "not-json-2"),
            2,
            id="two_bodies_that_reconstruct_nothing",
        ),
        pytest.param(
            _merged('"', "{", '"s"'),
            2,
            id="a_value_that_does_not_end_on_a_body_boundary",
        ),
        pytest.param(
            _merged('"', '"'),
            1,
            id="a_value_that_ends_on_a_body_boundary",
        ),
        pytest.param(
            _merged('{"a":', "1}", "not-json"),
            2,
            id="a_run_and_the_unreadable_body_that_follows_it",
        ),
    ],
)
def test_the_count_is_the_number_of_events_not_of_bodies(payload, expected):
    """The count is the number of EVENTS the stream could not read, never
    the number of bodies: the bodies of ONE event concatenate into that
    event — the shortest run that parses — so a count on the bodies would
    report one lost event twice (an event cut in two), three times (the
    same event cut in three) or four times (two events, each cut).

    Bodies that reconstruct NOTHING are each an event of their own: a
    payload carrying two of them lost TWO events, and a count that lumped
    them into one would hide the second loss.

    A delivery whose pieces reconstruct into a value that is NOT an object
    is still one lost event: it could not be read, and a count of zero
    would send the operator after the delivery instead of the framing
    (issue #2395).

    The run that counts is the one whose value ENDS on a body boundary —
    for a value that is not a number (a number's run is the shortest one
    that reads as a number; the number test states that rule): a value
    that ends inside a body belongs to no run, so the bodies before it
    are counted one by one (the pieces '"', '{' and '"s"' read as the
    string '{', which ends inside the third body — the first two bodies
    are lost events, the third reads on its own and carries no loss —
    two lost events), while a value that ends exactly on a boundary is
    one event (the pieces '"' and '"' read as the string '""' — one lost
    event)."""
    transport = _FakeStreamTransport(_sse([payload]))

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    assert f"unread events: {expected}; " in str(exc.value)


@pytest.mark.parametrize(
    ("payload", "expected"),
    [
        pytest.param(
            _merged("1e", "5", "01"),
            2,
            id="a_number_run_and_the_piece_that_follows_it",
        ),
        pytest.param(
            _merged("1e", "01"),
            1,
            id="a_number_run_reading_as_one_value",
        ),
        pytest.param(
            _merged("-", "1", "07"),
            2,
            id="an_integer_run_and_the_piece_that_follows_it",
        ),
    ],
)
def test_the_count_of_a_run_that_reads_as_a_number(payload, expected):
    """A number is the only value another value can extend — ``12`` is both
    a number and the first half of ``123`` — so the pieces of a number are
    ONE lost event, and the run that counts is the shortest run that reads
    as one value. The pieces "1e" and "5" read as the number "1e5" (one
    lost event) and the "01" that follows reads as nothing (one more);
    "1e" and "01" read as the number "1e01" (one lost event, not two).
    The same holds for an integer: "-" and "1" read as the number "-1" and
    the "07" that follows reads as nothing."""
    transport = _FakeStreamTransport(_sse([payload]))

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    assert f"unread events: {expected}; " in str(exc.value)


def test_the_probe_spends_its_budget_and_counts_the_rest_without_probing():
    """The probe may read the window sixty-four times in one payload: past
    that the bodies are counted one by one without probing, whatever the
    payload carries. The budget bounds the cost of the count — and it
    makes the count over-report past it, the stance the window and the
    depth guard already take: sixty-four bodies that reconstruct nothing,
    then one event cut in two, are sixty-six lost events."""
    transport = _FakeStreamTransport(_sse([_merged(*(["not-json"] * 64), '{"a":', "1}")]))

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    assert "unread events: 66; " in str(exc.value)


def test_the_budget_counts_the_body_that_just_fits():
    """The probe's budget is exactly sixty-four window reads: the
    sixty-fourth unreadable body is still probed, so one event cut in two
    that starts there is ONE lost event — sixty-three bodies that
    reconstruct nothing, then one event cut in two, are sixty-four lost
    events. A budget one narrower counts sixty-five."""
    transport = _FakeStreamTransport(_sse([_merged(*(["not-json"] * 63), '{"a":', "1}")]))

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    assert "unread events: 64; " in str(exc.value)


def test_a_run_the_window_can_read_is_one_lost_event():
    """A run of bodies whose joined value is bigger than one body but
    still inside the window the probe reads in is ONE lost event: the
    window bounds the cost of the count, it does not change the unit the
    count is in. A run of ten kilobytes is inside the window, and a run
    of exactly the window's width is the last one inside it — the width
    is the count's contract, so it is pinned on both sides."""
    transport = _FakeStreamTransport(_sse([_merged('{"a":"' + "x" * 10000, '"}')]))

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    assert "unread events: 1; " in str(exc.value)


def test_a_run_of_exactly_the_windows_width_is_one_lost_event():
    """A run whose joined value is exactly as wide as the window the
    probe reads in is still read, and it is ONE lost event: a window one
    character narrower would cut it, and the count would double."""
    transport = _FakeStreamTransport(_sse([_merged('{"a":"' + "x" * 32760, '"}')]))

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    assert "unread events: 1; " in str(exc.value)


def test_a_run_one_wider_than_the_window_is_counted_body_by_body():
    """A run whose joined value is one character wider than the window is
    not read at all, so its two bodies are counted one by one — the
    window's width is the count's contract to the character, and a window
    one character wider would read this run as one lost event."""
    transport = _FakeStreamTransport(_sse([_merged('{"a":"' + "x" * 32761, '"}')]))

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    assert "unread events: 2; " in str(exc.value)


def test_a_run_past_the_window_is_counted_body_by_body():
    """A run whose value reaches past the window is not read at all, so
    its bodies are counted one by one: the count over-reports there —
    the run was one event — but it reports instead of losing the event
    without a trace. A run of forty kilobytes is past the window, and a
    window twice that wide would read it — so the width is pinned from
    that side too."""
    transport = _FakeStreamTransport(_sse([_merged('{"a":"' + "x" * 40000, '"}')]))

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    assert "unread events: 2; " in str(exc.value)


def test_a_non_object_piece_beside_an_unreadable_body_is_not_counted(caplog):
    """A body that PARSES into something that is not an object is no event:
    it is not counted, not even beside an unreadable one. Only the
    unreadable body is a lost event."""
    transport = _FakeStreamTransport(
        _sse([_merged("[]", "not-json"), _content_chunk("a", finish_reason="stop"), "[DONE]"])
    )

    with caplog.at_level(logging.INFO, logger=_VLLM_LOGGER):
        turn, _ = asyncio.run(_collect(transport, lambda t: None))

    assert turn.content == "a"
    traces = _unread_traces(caplog)
    assert len(traces) == 1
    assert "unread events: 1" in traces[0].getMessage()


def test_the_trace_is_one_line_per_stream(caplog):
    """Two lost events, one line: the trace names the loss of the stream,
    it does not repeat itself per event."""
    transport = _FakeStreamTransport(
        _sse(["not-json", "not-json", _content_chunk("a", finish_reason="stop"), "[DONE]"])
    )

    with caplog.at_level(logging.INFO, logger=_VLLM_LOGGER):
        turn, _ = asyncio.run(_collect(transport, lambda t: None))

    assert turn.content == "a"
    traces = _unread_traces(caplog)
    assert len(traces) == 1
    assert "unread events: 2" in traces[0].getMessage()


def test_a_body_that_is_json_but_not_an_object_is_not_a_lost_event(caplog):
    """A body that is JSON but not an object carries no event: nothing was
    lost, so it is not counted. The count is the number of EVENTS the
    stream could not read."""
    transport = _FakeStreamTransport(_sse(["[]", _content_chunk("a", finish_reason="stop"), "[DONE]"]))

    with caplog.at_level(logging.INFO, logger=_VLLM_LOGGER):
        turn, _ = asyncio.run(_collect(transport, lambda t: None))

    assert turn.content == "a"
    assert not _unread_traces(caplog)


def test_the_unread_count_rides_a_transport_failure(caplog):
    """The transport can die mid-stream, and the failure it raises must
    carry the count too: a stream that lost events and then lost its
    connection is a framing defect the failure would otherwise hide."""
    failure = httpx.ReadError("connection reset mid-stream")
    transport = _DyingStreamTransport(failure)

    with (
        caplog.at_level(logging.INFO, logger=_VLLM_LOGGER),
        pytest.raises(VllmTransientError) as exc,
    ):
        asyncio.run(_collect(transport, lambda t: None))

    assert "ReadError" in str(exc.value)
    assert "unread events: 1" in str(exc.value)
    # the trace fires even when the loop raised: the loss is what the
    # operator needs, and the failure is not the only place it can show.
    assert any("unread events: 1" in record.getMessage() for record in _unread_traces(caplog))
    assert transport.closed


def test_the_count_rides_a_long_failure_in_front_of_the_clamp():
    """The core clamps a failure message to 200 characters, and the count
    is exactly what the operator must not lose: a note at the TAIL of a
    long message would be cut by that clamp, and the failure would name
    the delivery where the defect is the framing. The note rides at the
    front, so it survives the clamp whatever the message's length."""
    failure = httpx.ReadError("x" * 300)

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(_DyingStreamTransport(failure), lambda t: None))

    message = str(exc.value)
    assert len(message) > MESSAGE_TRUNCATION
    assert message[:MESSAGE_TRUNCATION].startswith("unread events: 1; ")


def test_the_unread_count_rides_the_engine_error():
    """The engine's mid-stream error is a failure of its own: it must carry
    the count as well, or the framing defect stays invisible behind the
    engine's message. The engine's message is long here, so the count has
    to ride in FRONT of it: the core clamps the failure message to 200
    characters, and a note at the tail would be cut by that clamp."""
    transport = _FakeStreamTransport(_sse(["not-json", {"error": "the scheduler is wedged: " + "e" * 300}]))

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    message = str(exc.value)
    assert "the scheduler is wedged" in message
    assert "unread events: 1" in message
    assert len(message) > MESSAGE_TRUNCATION
    assert message[:MESSAGE_TRUNCATION].startswith("unread events: 1; ")


def test_the_unread_count_rides_the_tool_call_failure():
    """The model's malformed tool arguments are a failure of their own, but
    the stream may ALSO have lost events before them: the count rides that
    failure too, or the operator reads a framing defect as a model defect.
    The failure is the last thing the call raises, after the stream is
    read."""
    transport = _FakeStreamTransport(
        _sse(["not-json", _tool_chunk(name="search", arguments="NOT_JSON", index=0, finish_reason="stop")])
    )

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    message = str(exc.value)
    assert "not valid JSON" in message
    assert message.startswith("unread events: 1; ")


def test_tool_call_arguments_nested_past_the_decoders_depth_guard_are_counted_not_raised():
    """The model's tool arguments are read by the same decoder as the
    stream's bodies: arguments nested past its depth guard must raise the
    TYPED failure — the one that carries the count — not a raw
    RecursionError that leaves the run without the count it owes."""
    transport = _FakeStreamTransport(
        _sse(["not-json", _tool_chunk(name="search", arguments='{"a":' * 20000, index=0, finish_reason="stop")])
    )

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    message = str(exc.value)
    assert "not valid JSON" in message
    assert message.startswith("unread events: 1; ")


def test_an_unreadable_body_is_counted_in_the_failure():
    """A body that is not JSON is lost — but it no longer vanishes
    silently: the terminal failure names the count, so the operator
    debugs the FRAMING instead of the delivery (issue #2395)."""
    transport = _FakeStreamTransport(_sse(["not-json", _content_chunk("partial")]))

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    assert "finish reason" in str(exc.value)
    assert "unread events: 1" in str(exc.value)


def test_an_unreadable_body_in_a_healthy_stream_leaves_a_trace(caplog):
    """A stream that SUCCEEDS but lost a body is the worst case: the answer
    is amputated and nothing says so. The loss leaves a trace — one line
    per stream, carrying the count and never the body itself (a chunk can
    carry personal data)."""
    transport = _FakeStreamTransport(_sse(["not-json", _content_chunk("a", finish_reason="stop"), "[DONE]"]))

    with caplog.at_level(logging.INFO, logger=_VLLM_LOGGER):
        turn, _ = asyncio.run(_collect(transport, lambda t: None))

    assert turn.content == "a"
    traces = [record for record in _unread_traces(caplog) if "unread events: 1" in record.getMessage()]
    assert traces
    # INFO, not WARNING: an endpoint that keeps its framing must not raise
    # a warning on every call.
    assert traces[0].levelno == logging.INFO
    assert "not-json" not in caplog.text


@pytest.mark.parametrize(
    "body",
    [
        pytest.param("", id="an_empty_body"),
        pytest.param(" ", id="a_body_of_spaces"),
        pytest.param("\t", id="a_body_of_a_tab"),
    ],
)
def test_a_body_with_no_value_is_a_keepalive_and_is_not_counted(body):
    """A ``data:`` line with no value is a keepalive, not an event: it is
    skipped, it does not fail the call, and it does not inflate the count
    — a proxy that sends keepalives must not send the operator hunting a
    framing defect that is not there. A body that carries only whitespace
    carries no value either."""
    transport = _FakeStreamTransport(_sse([body, _content_chunk("partial")]))

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    assert "finish reason" in str(exc.value)
    assert "unread events" not in str(exc.value)


@pytest.mark.parametrize(
    ("bodies", "bound"),
    [
        pytest.param(["not-json"] * 2000, 5, id="bodies_that_fail_at_their_first_character"),
        pytest.param(['{"a":' + " " * 93] * 2000, 5, id="bodies_that_open_a_value_the_payload_never_closes"),
        pytest.param(["1" * 1000 + "x"] * 2000, 5, id="bodies_that_start_a_number_the_payload_never_ends"),
        pytest.param(
            ["1" * _DIGITS] * 2000,
            5,
            id="bodies_that_are_a_number_the_payload_never_ends",
            marks=pytest.mark.skipif(not _DIGITS, reason="this interpreter converts integers of any length"),
        ),
        pytest.param(
            ['{"a":' + " " * 93] * 20000,
            5,
            id="twenty_thousand_bodies_that_open_a_value_the_payload_never_closes",
        ),
    ],
)
def test_a_payload_of_thousands_of_unreadable_bodies_does_not_stall_the_loop(bodies, bound):
    """The count of the events the stream could not read must not cost the
    event loop seconds. The probe used to try every candidate run of the
    payload, so a payload of two thousand unreadable bodies spent
    twenty-three seconds in the count alone — on the thread that serves
    every other run. The count is still exact, and the read stays inside
    the five seconds an operator can wait for.

    The second shape is the expensive one: a body that opens a value the
    payload never closes, so its decode fails at the END of the payload.
    Every failed decode builds its message over the text that precedes
    the failure, so the cost grows with the number of bodies times the
    payload's size. The third shape is the one the numeric branch
    searches: a body that opens a number the payload never ends, so the
    search for the run that reads as one value runs on until that number
    ends — a bound stops it there, and without that bound the search
    walks the rest of the payload. The fourth shape is that number with
    no terminator at all: the decoder scans to the end of the payload
    and then refuses the conversion, so the window the probe reads in is
    what keeps the cost off the payload's size. The constant is
    machine-specific, so the gate asserts a bound (five seconds) rather
    than a measurement: all five shapes finish well under a second
    here."""
    transport = _FakeStreamTransport([_merged(*bodies)])

    started = time.perf_counter()
    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))
    elapsed = time.perf_counter() - started

    assert f"unread events: {len(bodies)}" in str(exc.value)
    assert elapsed < bound


@pytest.mark.parametrize(
    "body",
    [
        pytest.param('{"a":' * 20000, id="a_body_that_nests_objects"),
        pytest.param("[" * 11000, id="a_body_that_nests_arrays"),
    ],
)
def test_a_payload_nested_past_the_decoders_depth_guard_is_counted_not_raised(body):
    """A payload nested deeper than the JSON decoder's depth guard must be
    COUNTED, not raised: the guard refuses the value, and a refusal that
    escapes the read takes the whole answer with it — the count the
    failure carries is what tells the operator the framing is broken
    rather than the delivery truncated (issue #2395).

    The body is one unreadable piece, so the count is one. The second
    shape trips the guard inside the window the probe reads in — the
    first trips it on the body itself — so both of the probe's reads are
    pinned against it."""
    transport = _FakeStreamTransport([body])

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    assert "unread events: 1; " in str(exc.value)


def test_a_failure_without_an_unreadable_body_keeps_its_plain_message():
    """The count rides the failure only when there is one: a stream that
    ends without a finish reason for any other reason keeps the message it
    has always carried."""
    transport = _FakeStreamTransport(_sse([_content_chunk("partial")]))

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    assert str(exc.value) == "the generation stream ended without a finish reason; the delivery is incomplete"


# ---------------------------------------------------------------------
# The close-time failure (#2751): a transport failure raised while the
# stream generator is being CLOSED is a transport failure too — except
# when the delivery is already complete (#2829): an answer in hand is
# not a generation failure, the same call the BFF makes for the same
# shape.
# ---------------------------------------------------------------------


def _close_failing(events=None):
    """The transport whose TEARDOWN fails, over a stream that otherwise
    completes: the close is the only failure the call can see. An
    ``events`` override serves an incomplete delivery."""
    return _CloseFailingStreamTransport(
        events
        if events is not None
        else _sse([_content_chunk("first"), _content_chunk("second", finish_reason="stop"), "[DONE]"]),
        httpx.ReadError("connection reset while closing"),
    )


def _incomplete_close_failing():
    """The teardown failure over a stream that never finished: no finish
    reason reached the assembler, so the delivery is incomplete and the
    close failure is the typed transient (#2751). The [DONE] sentinel
    ends the LOOP (never the [DONE]-less exhaustion whose transport
    failure would surface through an ``anext`` read instead of the
    ``aclose`` teardown this section exercises)."""
    return _close_failing(_sse([_content_chunk("partial"), "[DONE]"]))


def _abort_on_first(text):
    """The caller's sink that aborts (governance) on the first delta."""
    if text == "first":
        raise _Abort()


def test_a_close_time_transport_failure_is_the_typed_transient():
    """A transport failure raised by the aclose teardown (never by an
    ``anext`` read) over an INCOMPLETE delivery is the typed transient:
    the port promises every transport failure becomes a
    ``VllmTransientError``, whatever the delivery path and wherever in
    the stream's life it is raised (#2751)."""
    transport = _incomplete_close_failing()

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    assert "ReadError" in str(exc.value)
    assert isinstance(exc.value.__cause__, httpx.ReadError)
    assert transport.closed


def test_a_close_failure_after_a_completed_delivery_keeps_the_turn(caplog):
    """#2829 of the stream contract: the stream delivered every chunk with
    its finish reason — the answer is complete — and the ``aclose``
    teardown hits a connection reset while releasing the pooled
    connection. Raising there would discard a fully assembled turn whose
    deltas the client already saw, and make the adapter contradict the
    BFF, which keeps the answer for the same shape (answerInHand: a
    teardown failure after a complete delivery is not a turn failure).
    The close failure is logged, the turn stands."""
    transport = _close_failing()
    seen = []

    with caplog.at_level(logging.WARNING, logger=_VLLM_LOGGER):
        turn, _ = asyncio.run(_collect(transport, seen.append))

    assert seen == ["first", "second"]
    assert turn.content == "firstsecond"
    assert turn.finish_reason == "stop"
    assert transport.closed
    warnings = [r for r in caplog.records if "close failed after a completed delivery" in r.getMessage()]
    assert len(warnings) == 1
    assert "connection reset while closing" in warnings[0].getMessage()


def test_a_close_time_failure_never_replaces_the_sink_abort():
    """On a sink abort (the caller's ``on_delta`` raises, governance), the
    teardown failure must not replace the exception the loop was already
    handling: the caller's abort is the one that propagates (#2751)."""
    transport = _close_failing()

    with pytest.raises(_Abort):
        asyncio.run(_collect(transport, _abort_on_first))
    assert transport.closed


def test_a_close_time_failure_under_an_abort_is_logged(caplog):
    """The warning is the ONLY observable trace of a teardown failure that
    must not be raised over an in-flight exception: a refactor that drops it
    would leave a real connection-teardown defect with no signal anywhere
    (#2751)."""
    transport = _close_failing()

    with caplog.at_level(logging.WARNING, logger=_VLLM_LOGGER), pytest.raises(_Abort):
        asyncio.run(_collect(transport, _abort_on_first))

    warnings = [r for r in caplog.records if "close failed under an in-flight" in r.getMessage()]
    assert len(warnings) == 1
    assert "_Abort" in warnings[0].getMessage()
    assert "connection reset while closing" in warnings[0].getMessage()


def test_a_close_failure_after_an_error_chunk_does_not_mask_the_engine_message(caplog):
    """The engine's fault is the diagnosis; the teardown's failure is a
    symptom. When the endpoint streamed an error chunk and the connection
    dies during the close, the raised transient carries the ENGINE's
    message — the close failure is logged, never raised over it (a fix
    that raises the close transient here fails this test: the engine
    message below would be replaced by the teardown wording)."""
    transport = _CloseFailingStreamTransport(
        _sse([_content_chunk("partial"), {"error": {"message": "engine died mid-generation"}}, "[DONE]"]),
        httpx.ReadError("connection reset while closing"),
    )

    with caplog.at_level(logging.WARNING, logger=_VLLM_LOGGER), pytest.raises(VllmTransientError) as exc:
        asyncio.run(_collect(transport, lambda t: None))

    assert "engine died mid-generation" in str(exc.value)
    assert "failed closing the stream" not in str(exc.value)
    warnings = [r for r in caplog.records if "close failed after an engine error" in r.getMessage()]
    assert len(warnings) == 1
    assert "connection reset while closing" in warnings[0].getMessage()


def test_a_close_failure_classifies_even_under_the_callers_handled_exception():
    """The close failure must be classified from THIS call's own in-flight
    exception, never from the thread's innermost HANDLED one: a caller that
    awaits complete() inside its own except block must still get the typed
    transient, not a warning and a silently truncated turn (#2751). The
    delivery here is incomplete (no finish reason) — a COMPLETED delivery
    keeps its turn instead (#2829)."""
    transport = _incomplete_close_failing()

    async def _run():
        try:
            raise _Abort()
        except _Abort:
            # The handled exception is still on the thread's exception stack.
            await _collect(transport, lambda t: None)

    with pytest.raises(VllmTransientError) as exc:
        asyncio.run(_run())

    assert isinstance(exc.value.__cause__, httpx.ReadError)
