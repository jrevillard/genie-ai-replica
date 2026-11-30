# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The MCP adapter: one MCP server's client door, over Streamable HTTP.

The leaf that imports the ``mcp`` SDK (the layer rules forbid a core
module from importing an I/O library, so the SDK lives HERE — the
``HttpxTransport`` precedent). The source above it
(``agent.sources.McpToolSource``) consumes this adapter and imports no
``mcp`` symbol.

Two operations, each on its OWN session (``streamable_http_client`` →
``ClientSession`` → ``initialize`` → the call): the servers this adapter
reaches are in-process compose services, a session per call is the whole
lifecycle, and no state is shared between calls. Discovery runs once at
startup and returns the served tool map; a call carries the arguments the
model wrote and the bound timeout.

Every failure — transport, protocol, a server-side refusal (the MCP
``isError`` result), a payload that is not a JSON object, a timeout — is
the contract's declared carrier: :class:`TransientError`, which the
dispatcher maps onto the structured error envelope the loop feeds back as
tool data. Nothing here is a run failure; nothing here is retried here.
"""

import asyncio
import json
from collections.abc import Awaitable

from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

from capabilities.contract import TransientError

_MESSAGE_TRUNCATION = 200


class McpServerAdapter:
    """One MCP server's client: discovery and calls, per-call sessions.

    ``timeout`` bounds the DISCOVERY round-trip (the startup pass); each
    call carries its own bound — the executor passes the operation budget's
    ``timeout_ms`` (ADR agentic-005 §4), so a catalogued tool cannot
    outlive its budget on the wire.
    """

    def __init__(self, server_name: str, url: str, timeout: float) -> None:
        self._server_name = server_name
        self._url = url
        self._timeout = timeout

    async def discover(self) -> dict[str, dict]:
        """The served tool map: name → {description, parameters}. The
        description and the JSON schema are the server's own — the model is
        told what the server declares, verbatim."""
        return await self._bounded(self._discover_session(), self._timeout)

    async def call(self, tool_name: str, arguments: dict, timeout: float, *, meta: dict | None = None) -> dict:
        """One tool call on its own session: the served tool's name, the
        model's arguments, the bound in seconds. ``meta`` is the request's
        ``_meta`` pass-through (the SDK's ``call_tool(meta=...)``); the
        default ``None`` sends none. The result is the tool's JSON object,
        exactly as the server returned it."""
        return await self._bounded(self._call_session(tool_name, arguments, meta), timeout)

    async def _discover_session(self) -> dict[str, dict]:
        async with streamable_http_client(self._url) as (read, write), ClientSession(read, write) as session:
            await session.initialize()
            listing = await session.list_tools()
            return {
                tool.name: {"description": tool.description or "", "parameters": dict(tool.input_schema or {})}
                for tool in listing.tools
            }

    async def _call_session(self, tool_name: str, arguments: dict, meta: dict | None = None) -> dict:
        async with streamable_http_client(self._url) as (read, write), ClientSession(read, write) as session:
            await session.initialize()
            result = await session.call_tool(tool_name, arguments, meta=meta)
            return self._payload(tool_name, result)

    def _payload(self, tool_name: str, result) -> dict:
        """The served payload: the structured content when the server sent
        one, the JSON text content otherwise. An ``isError`` result is the
        server's own refusal — raised as transient, never returned as
        data."""
        if result.is_error:
            raise TransientError(
                f"the {self._server_name} MCP server refused {tool_name!r}: {_text(result)[:_MESSAGE_TRUNCATION]}"
            )
        structured = result.structured_content
        if isinstance(structured, dict):
            return structured
        try:
            payload = json.loads(_text(result))
        except json.JSONDecodeError as broken:
            raise TransientError(
                f"the {self._server_name} MCP server answered {tool_name!r} with a payload that is not JSON"
            ) from broken
        if not isinstance(payload, dict):
            raise TransientError(
                f"the {self._server_name} MCP server answered {tool_name!r} with a payload that is not an object"
            )
        return payload

    async def _bounded(self, scenario: Awaitable[dict], timeout: float) -> dict:
        """The bound around the whole session — a server that accepts and
        stalls answers a transient failure within the timeout, never a hung
        dispatch.

        The race, not ``asyncio.wait_for``: the SDK drives its session
        inside a task group, and on cancellation the group's unwind
        artifacts (a half-read stream's error) win the race to the caller —
        the timeout would surface as whatever the dying transport raised.
        Here the timeout is OUR exception, deterministically; the artifact
        dies with the cancelled task. A completed task's failure is
        unwrapped from the task group's ``ExceptionGroup`` — a declared
        transient carrier re-raised as itself, everything else wrapped."""
        task = asyncio.ensure_future(scenario)
        try:
            done, _pending = await asyncio.wait({task}, timeout=timeout)
        except asyncio.CancelledError:
            # The CALLER was cancelled (the dispatcher's step deadline)
            # while this wait was parked: ``asyncio.wait`` does not cancel
            # its own child on the way out, so without this the session
            # task keeps running unsupervised — a live streamable-HTTP
            # session held open past its caller's lifetime, and a
            # "Task exception was never retrieved" log later. Cancel and
            # reap it, then honor the cancellation.
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            raise
        if task not in done:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            raise TransientError(f"the {self._server_name} MCP server did not answer within {timeout}s")
        try:
            return task.result()
        except TransientError:
            raise
        except BaseExceptionGroup as failure:
            # The SDK drives its session inside task groups: a declared
            # carrier raised inside the session arrives NESTED — flattened
            # here, everything else wrapped.
            transient = _transient_in(failure)
            if transient is not None:
                raise transient from failure
            raise TransientError(
                f"the {self._server_name} MCP server failed: {type(failure).__name__}: "
                f"{str(failure.exceptions[0])[:_MESSAGE_TRUNCATION]}"
            ) from failure
        except Exception as failure:  # noqa: BLE001 — every MCP failure is transient for the caller
            raise TransientError(
                f"the {self._server_name} MCP server failed: {type(failure).__name__}: "
                f"{str(failure)[:_MESSAGE_TRUNCATION]}"
            ) from failure


def _transient_in(group: BaseExceptionGroup) -> TransientError | None:
    """The first declared transient carrier in a (possibly nested) exception
    group, or ``None``."""
    for sub in group.exceptions:
        if isinstance(sub, BaseExceptionGroup):
            nested = _transient_in(sub)
            if nested is not None:
                return nested
        elif isinstance(sub, TransientError):
            return sub
    return None


def _text(result) -> str:
    """The result's first text content, or the empty string."""
    if result.content and hasattr(result.content[0], "text"):
        return result.content[0].text
    return ""
