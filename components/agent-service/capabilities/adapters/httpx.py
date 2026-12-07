# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The async HTTP transport: the two verbs the core's clients speak.

The transport is the adapter of an HTTP call. It is built by the composition
root and handed to the client that needs it; the core names the Protocol, not
this class.

A timed-out call raises :class:`TransportTimeoutError` — a builtin
``TimeoutError`` — so the core can classify a timeout without naming an HTTP
library. Every other failure travels unwrapped: the core reads the upstream
error body off the exception, and a wrapper would hide it.
"""

from typing import Any

import httpx

from capabilities.model import TransportStreamStatusError


class TransportTimeoutError(TimeoutError):
    """The call timed out; the core classifies it as a timeout."""


class HttpxTransport:
    """The production transport: one ``AsyncClient`` per call.

    The per-call client is the deployed seam's shape (the deployed module
    builds an ``AsyncClient`` per request with the call's timeout and the
    TLS-verify knob); what the per-call shape trades away is connection
    pooling, never credential isolation — the bearer travels per call in the
    headers.
    """

    def __init__(self, verify: bool):
        self._verify = verify

    def _raise_transport_failure(self, failure: Exception) -> None:
        """Raise a timed-out call the way the core must read it.

        A timeout becomes the core's timeout type — the builtin
        ``TimeoutError`` — so the core can classify it without naming an
        HTTP library. Every OTHER failure travels unwrapped: it never
        reaches this helper (the callers catch a timeout and nothing else),
        and the core reads the upstream error body off the exception
        itself.
        """
        raise TransportTimeoutError(f"{type(failure).__name__}: {failure}") from failure

    async def _request(self, timeout_s: float, send):
        """Run one call and read its answer: the status and the JSON body.

        The client is per call (the deployed seam's shape — see the class
        docstring); the timeout and the TLS knob ride that call. The two
        verbs differ in their request, not in their failure handling, so
        the handling lives here and each verb states only its request.

        The body is parsed WHEN POSSIBLE and the status travels either way:
        a gateway's HTML 502 (or any non-JSON payload) must reach the core
        as ``(502, None)`` — the core branches on the status, and a decode
        crash would take the only fact the consumer needs with it. The
        sibling transport (the requests one, over its own port) answers the
        same way.
        """
        try:
            async with httpx.AsyncClient(timeout=timeout_s, verify=self._verify) as client:
                response = await send(client)
        except httpx.TimeoutException as failure:
            self._raise_transport_failure(failure)
        try:
            decoded = response.json()
        except ValueError:
            decoded = None
        return response.status_code, decoded

    async def get_json(self, url: str, headers: dict, timeout_s: float) -> tuple[int, Any]:
        return await self._request(timeout_s, lambda client: client.get(url, headers=headers))

    async def post_json(self, url: str, headers: dict, payload: dict, timeout_s: float) -> tuple[int, Any]:
        return await self._request(timeout_s, lambda client: client.post(url, headers=headers, json=payload))

    async def post_stream(self, url: str, headers: dict, payload: dict, timeout_s: float):
        """The streaming verb: yield the SSE events of one call.

        Each yielded string is ONE EVENT's data — the ``data:`` lines of
        the event with the prefix and their whitespace stripped, joined
        with ``\\n`` per the SSE framing rules (the framing exists so an
        endpoint or proxy that splits one event's JSON across several
        ``data:`` lines still delivers one parseable payload). A blank
        line dispatches the buffered event; comment (``:``) and other
        field lines (``event:``, ``id:``, ``retry:``) are ignored, and an
        event still buffered at end-of-stream dispatches there (a proxy
        that trims the tail must not drop the last chunk or the
        ``[DONE]`` sentinel). A single-line event's body arrives unmodified
        apart from the stripped whitespace; a multi-line event's payload is
        the RECONSTRUCTION its ``data:`` lines join to, not the endpoint's
        bytes. The status is checked
        BEFORE the first event (a ``>= 400`` answer raises
        :class:`TransportStreamStatusError` with the read body — no event
        ever yields past a failed status), and a timeout raises
        :class:`TransportTimeoutError` like the JSON verbs.

        A generator: the caller drives it to exhaustion (or abandons it —
        the ``async with`` blocks close the connection on the way out,
        including on an exception raised INTO the loop by the caller's
        sink).
        """
        try:
            async with (
                httpx.AsyncClient(timeout=timeout_s, verify=self._verify) as client,
                client.stream("POST", url, headers=headers, json=payload) as response,
            ):
                if response.status_code >= 400:
                    body = (await response.aread()).decode(errors="replace")
                    raise TransportStreamStatusError(response.status_code, body)
                buffered: list[str] = []
                async for line in response.aiter_lines():
                    if line.startswith("data:"):
                        # The field's value, whitespace stripped. An EMPTY
                        # value counts (the framing rules append it as an
                        # empty line) — the consumer skips an empty payload
                        # exactly as it skips any unparseable one.
                        buffered.append(line[len("data:") :].strip())
                    elif line == "" and buffered:
                        # An EMPTY line ends the event: dispatch what its
                        # data lines joined hold. (A whitespace-only line
                        # is a field line per the framing rules — ignored,
                        # not a dispatch.)
                        yield "\n".join(buffered)
                        buffered.clear()
                if buffered:
                    yield "\n".join(buffered)
        except httpx.TimeoutException as failure:
            self._raise_transport_failure(failure)
