# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The httpx-backed transport: the verbs it speaks and the timeout it raises.

The assertions drive the PUBLIC path — the verbs the core calls — because
the contract the core depends on is what the verbs do: a timeout arrives
as the builtin ``TimeoutError``, every other failure arrives unwrapped.
The private helper is the implementation, not the contract.
"""

import asyncio

import httpx
import pytest

from capabilities.adapters.http.httpx import HttpxTransport, TransportTimeoutError


class _RaisingClient:
    """The httpx client double: every call raises the canned failure."""

    def __init__(self, failure: Exception, **kwargs) -> None:
        self._failure = failure

    async def __aenter__(self) -> "_RaisingClient":
        return self

    async def __aexit__(self, *exc_info) -> bool:
        return False

    async def get(self, *args, **kwargs) -> None:
        raise self._failure

    async def post(self, *args, **kwargs) -> None:
        raise self._failure


def _client_raising(monkeypatch, failure: Exception) -> None:
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: _RaisingClient(failure, **kwargs))


class _AnsweringClient:
    """The httpx client double: it answers with a REAL httpx response, so
    the decode failure is the library's own (a JSONDecodeError) rather than
    a hand-written one — the assumption the transport's guard rests on
    stays proven by the test."""

    def __init__(self, response: httpx.Response, **kwargs) -> None:
        self._response = response

    async def __aenter__(self) -> "_AnsweringClient":
        return self

    async def __aexit__(self, *exc_info) -> bool:
        return False

    async def get(self, *args, **kwargs) -> httpx.Response:
        return self._response

    async def post(self, *args, **kwargs) -> httpx.Response:
        return self._response


def _client_answering_html(monkeypatch, status_code: int) -> None:
    """A gateway's HTML answer: the status is real, the body does not
    decode — exactly what httpx raises on."""
    response = httpx.Response(status_code, content=b"<html>gateway error</html>")
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: _AnsweringClient(response, **kwargs))


def _client_answering_json(monkeypatch, status_code: int, payload: dict) -> None:
    """A decodable answer: the body IS parsed when it can be."""
    response = httpx.Response(status_code, json=payload)
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: _AnsweringClient(response, **kwargs))


@pytest.mark.parametrize("verb", ["get", "post"])
def test_a_timed_out_call_raises_the_transport_timeout(monkeypatch, verb) -> None:
    """The core classifies a timeout by its TYPE — the builtin
    ``TimeoutError``. A transport that let the library's own timeout type
    escape would make the core report a generic failure where a timeout
    happened (the preparation's FALLBACK_TIMEOUT vs FALLBACK_ERROR)."""

    _client_raising(monkeypatch, httpx.ReadTimeout("read timed out"))
    transport = HttpxTransport(verify=True)

    with pytest.raises(TransportTimeoutError) as caught:
        asyncio.run(_call(transport, verb))

    assert "ReadTimeout" in str(caught.value)
    assert isinstance(caught.value, TimeoutError)


@pytest.mark.parametrize("verb", ["get", "post"])
def test_any_other_failure_travels_unwrapped(monkeypatch, verb) -> None:
    """A connection failure travels unchanged: the core reads the upstream
    error body off the exception, and a wrapper would hide it."""

    _client_raising(monkeypatch, httpx.ConnectError("connection refused"))
    transport = HttpxTransport(verify=True)

    with pytest.raises(httpx.ConnectError):
        asyncio.run(_call(transport, verb))


@pytest.mark.parametrize("verb", ["get", "post"])
def test_a_non_json_body_keeps_its_status(monkeypatch, verb) -> None:
    """A gateway's HTML 502 must reach the core as a STATUS, not as a decode
    crash that takes the status with it: the core branches on the status
    (429 admission, 5xx transient) and a body that does not decode must not
    erase the only fact the consumer needs. The port's other implementation
    (the requests transport) already answers ``(status, None)`` in this
    case — this transport must not be the one that loses it (epic-4-retro
    A6)."""

    _client_answering_html(monkeypatch, 502)
    transport = HttpxTransport(verify=True)

    status, body = asyncio.run(_call(transport, verb))

    assert status == 502
    assert body is None


@pytest.mark.parametrize("verb", ["get", "post"])
def test_a_decodable_body_is_parsed(monkeypatch, verb) -> None:
    """The other half of the contract: the body IS parsed when it can be.
    Without this, a transport that answered ``None`` for every payload
    would pass the suite — the parse is proven, not merely survived."""

    _client_answering_json(monkeypatch, 200, {"ok": True})
    transport = HttpxTransport(verify=True)

    status, body = asyncio.run(_call(transport, verb))

    assert status == 200
    assert body == {"ok": True}


def _call(transport: HttpxTransport, verb: str):
    """One call of the named verb — the two the core's clients speak."""

    if verb == "get":
        return transport.get_json("https://example.invalid/thing", {"authorization": "Bearer t"}, 1.0)
    return transport.post_json("https://example.invalid/thing", {"authorization": "Bearer t"}, {"q": "x"}, 1.0)


# ---------------------------------------------------------------------
# The streaming verb: SSE event framing (issue #2380)
# ---------------------------------------------------------------------


class _StreamedResponse:
    """The httpx response double: the SSE stream is a recorded line list,
    yielded the way ``aiter_lines`` delivers it (a blank line arrives as
    ``""``)."""

    def __init__(self, lines, status_code=200):
        self._lines = lines
        self.status_code = status_code

    async def aiter_lines(self):
        for line in self._lines:
            yield line

    async def aread(self):
        return b""


class _StreamedCall:
    """The async context manager ``client.stream(...)`` returns."""

    def __init__(self, response) -> None:
        self._response = response

    async def __aenter__(self):
        return self._response

    async def __aexit__(self, *exc_info) -> bool:
        return False


class _StreamingClient:
    """The httpx client double for the streaming verb."""

    def __init__(self, response, **kwargs) -> None:
        self._response = response

    async def __aenter__(self) -> "_StreamingClient":
        return self

    async def __aexit__(self, *exc_info) -> bool:
        return False

    def stream(self, method, url, headers=None, json=None):
        return _StreamedCall(self._response)


def _client_streaming(monkeypatch, lines) -> None:
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: _StreamingClient(_StreamedResponse(lines)))


async def _collect_stream(transport: HttpxTransport):
    payloads = []
    async for payload in transport.post_stream("https://example.invalid/v1/chat/completions", {}, {}, 1.0):
        payloads.append(payload)
    return payloads


def test_one_event_split_across_data_lines_is_one_payload(monkeypatch):
    """One SSE event split across two ``data:`` lines arrives as ONE
    payload: the framing rules join an event's data lines with ``\\n`` and
    the blank line dispatches the event (issue #2380). The transport that
    yielded one string per ``data:`` line made both fragments unparseable
    for the vLLM client, which silently dropped the whole event — the call
    then failed with the misleading "ended without a finish reason"."""
    _client_streaming(
        monkeypatch,
        [
            'data: {"choices":',
            'data: [{"delta": {"content": "hi"}, "finish_reason": "stop"}]}',
            "",
            "data: [DONE]",
            "",
        ],
    )
    transport = HttpxTransport(verify=True)

    payloads = asyncio.run(_collect_stream(transport))

    assert payloads == [
        '{"choices":\n[{"delta": {"content": "hi"}, "finish_reason": "stop"}]}',
        "[DONE]",
    ]


def test_two_events_without_their_separator_arrive_as_one_payload(monkeypatch):
    """The framing rules dispatch an event on the blank line — so an
    endpoint that OMITS that separator delivers ONE event whose body
    carries both bodies, joined with a newline. This is the premise the
    vLLM client answers with its body-by-body read (issue #2394): the
    transport does not merge the two events on its own, it delivers them
    as the one event the wire actually described."""
    _client_streaming(
        monkeypatch,
        [
            'data: {"choices": [{"delta": {"content": "AAA"}}]}',
            'data: {"choices": [{"delta": {"content": "BBB"}}]}',
            "",
        ],
    )
    transport = HttpxTransport(verify=True)

    payloads = asyncio.run(_collect_stream(transport))

    assert payloads == ['{"choices": [{"delta": {"content": "AAA"}}]}\n{"choices": [{"delta": {"content": "BBB"}}]}']


def test_a_trailing_event_without_its_blank_line_still_dispatches(monkeypatch):
    """The event is dispatched at end-of-stream too: a proxy that trims the
    stream's tail must not drop the last chunk or the ``[DONE]`` sentinel —
    a dropped ``[DONE]`` would end the streamed call as a truncation
    instead of a clean stop."""
    _client_streaming(monkeypatch, ['data: {"choices": [{"delta": {"content": "end"}}]}', "", "data: [DONE]"])
    transport = HttpxTransport(verify=True)

    payloads = asyncio.run(_collect_stream(transport))

    assert payloads == ['{"choices": [{"delta": {"content": "end"}}]}', "[DONE]"]


def test_an_empty_data_line_contributes_an_empty_line_to_the_event(monkeypatch):
    """Per the SSE framing rules an event's data is its data lines joined
    with ``\\n`` — an EMPTY data line counts as an empty line. The
    transport keeps the spec's join exact; the consumer skips an empty
    payload exactly as it skips any unparseable one."""
    _client_streaming(monkeypatch, ["data: a", "data:", "data: b", ""])
    transport = HttpxTransport(verify=True)

    payloads = asyncio.run(_collect_stream(transport))

    assert payloads == ["a\n\nb"]


def test_an_event_whose_only_data_line_is_empty_dispatches_an_empty_payload(monkeypatch):
    """An event whose only data line is empty IS dispatched — as an empty
    payload (the framing rules dispatch the event with empty data). The
    consumer skips an empty payload exactly as it skips any unparseable
    one, so this stays harmless end to end."""
    _client_streaming(monkeypatch, ["data:", ""])
    transport = HttpxTransport(verify=True)

    payloads = asyncio.run(_collect_stream(transport))

    assert payloads == [""]


def test_comment_and_field_lines_do_not_dispatch_an_event(monkeypatch):
    """SSE comment (``:``) and field (``event:``/``id:``) lines carry no
    data: they must neither yield nor terminate the buffered event — only
    an EMPTY line dispatches (a whitespace-only line is a field line per
    the framing rules, ignored like the rest)."""
    _client_streaming(
        monkeypatch,
        [
            ": keepalive",
            "event: completion",
            'data: {"choices": [{"delta": {"content": "a"}}]}',
            "   ",
            "",
            "",
        ],
    )
    transport = HttpxTransport(verify=True)

    payloads = asyncio.run(_collect_stream(transport))

    assert payloads == ['{"choices": [{"delta": {"content": "a"}}]}']
