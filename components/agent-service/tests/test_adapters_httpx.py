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

from capabilities.adapters.httpx import HttpxTransport, TransportTimeoutError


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
