# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The vLLM model client — the OpenAI-compatible completion over the injected
transport.

The client mirrors the component's recorded conventions — the fixed sampling
params, model discovery from ``/v1/models`` with the ``VLLM_LLM_MODEL_ID``
override — over the injected transport (the same seam
``PreparationFakeTransport`` answers in tests). The completion is whole-body
by default and streamed when the caller arms ``on_delta`` (the turn is the
same shape either way). One client per process; the discovered model id is
resolved once.

It is an adapter: the core drives the ``LoopModelClient`` protocol, and the
shapes it returns are the port's.
"""

import bisect
import json
import logging
import math

from capabilities.adapters.http.httpx import TransportStreamStatusError
from capabilities.model import (
    MODEL_CHARS_PER_TOKEN_ESTIMATE,
    MODEL_INPUT_SAFETY_TOKENS,
    MODEL_PROMPT_OFFSET_TOKENS,
    MODEL_SOURCE_DISCOVERED,
    MODEL_SOURCE_OVERRIDE,
    MODEL_SOURCE_UNRESOLVED,
    ModelTransport,
    ModelTurn,
    ToolCallRequest,
    VllmModelConfig,
    chat_auth_headers,
    chat_choice,
    chat_choice_content,
    chat_completions_url,
    chat_payload,
    coerce_sane_int,
    resolve_window_tokens,
)

logger = logging.getLogger(__name__)

# The core's failure-message cap (agent/events.py MESSAGE_TRUNCATION). The
# adapter may not import the core (the layer rule), so the number is
# re-declared here as mcp.py does: it must stay equal to the core's.
_MESSAGE_TRUNCATION = 200

# The decoder that reads a VALUE out of a text without demanding that the
# text ends there: the probe needs to know where a body run ends, not
# whether the text after it is another value.
_DECODER = json.JSONDecoder()

# The window the probe reads a value in: a value that reaches further
# than the window is not read, and the bodies are counted one by one —
# the over-report the depth guard already accepts. The window is what
# keeps the count's cost off the payload's size: a body whose value the
# payload never ends makes the decoder scan to the end of the payload,
# and that scan is paid once per body (two thousand bodies of four
# thousand three hundred one digits cost thirty-four seconds without the
# window, half a second with it). The cost of the window reads is
# therefore the number of probes times the window, bounded by the
# probe's budget below — and a window of thirty-two kilobytes leaves a
# legitimate run of ten kilobytes readable. The join and the read of
# each body on its own are not window-bounded: they are paid once over
# the payload. The law assumes the interpreter's integer-conversion
# limit is on: an interpreter that converts integers of any length makes
# a body of many digits the expensive one.
_WINDOW = 32768

# The number of window reads one payload's count may spend. Past the
# budget the bodies are counted one by one without probing. Each probe
# reads the window, so without the budget the cost of a payload of
# unreadable bodies is the number of bodies times the window - twenty
# thousand bodies cost ten seconds that way, and the event loop that
# serves every other run stalls with them. The budget bounds the count's
# cost and makes the count over-report past it: a run that would have
# been found after the budget is spent is counted body by body, the
# stance the window and the depth guard already take.
_PROBE_BUDGET = 64


class VllmTransientError(RuntimeError):
    """The model endpoint failed transiently or answered a shape the probe
    cannot read; the run fails instead of fabricating. ``CancelledError``
    never becomes one — it propagates untouched."""


def _read_event(payload: str) -> tuple[list[dict], int, bool]:
    """The chunks one streamed event carries, the events we could not read,
    and whether the payload closed the stream.

    A payload that is one JSON object is one event. A payload that is NOT
    one — an endpoint that omitted the blank line between two events joined
    their bodies into one payload, which is what the framing rules make of
    it (issue #2394) — is read body by body: each body that is one JSON
    object is an event of its own. Without that read, ONE missing
    separator loses BOTH events and the whole answer with them.

    The ``[DONE]`` sentinel closes the stream wherever it sits: the bodies
    after it are not events, and a client that did not stop there would
    wait for a stream that is over — until the read timeout, throwing the
    whole answer away.

    A body that is not JSON is a PIECE of an event the stream could not
    read: it is counted, never guessed at. The count is what tells the
    operator the framing is broken rather than the delivery truncated — an
    unread body used to vanish without a trace (issue #2395).

    A body that is empty, or that is JSON but not an object, is no event
    at all: a keepalive, or a shape the stream skips. Neither is a loss
    on its own — but the second one stays in the pool, because it may be
    one piece of an event whose other pieces are unreadable, and then it
    is counted with them. That is also why the same value counts
    differently by framing: a payload that IS one non-object value was
    read — the stream parsed it — while its pieces could not be read as
    one, and pieces that cannot be read are what the count is for.

    A payload the decoder refuses — malformed, or nested past its depth
    guard — is read body by body like any other: the count reports what
    could not be read instead of the read raising out of the stream.
    """
    try:
        chunk = json.loads(payload)
    except (ValueError, RecursionError):
        pass
    else:
        return ([chunk] if isinstance(chunk, dict) else []), 0, False
    chunks: list[dict] = []
    # The bodies that carried no event of their own: a piece of an event
    # whose other pieces are unreadable, or a shape the stream skips.
    pool: list[str] = []
    done = False
    for raw in payload.split("\n"):
        body = raw.strip()
        if not body:
            continue
        if body == "[DONE]":
            done = True
            break
        try:
            piece = json.loads(body)
        except (ValueError, RecursionError):
            pool.append(body)
            continue
        if isinstance(piece, dict):
            chunks.append(piece)
        else:
            # Not an event, so not served and not counted on its own — but
            # it may be one piece of an event whose other pieces are
            # unreadable, and then it is counted with them.
            pool.append(body)
    return chunks, _lost_events(pool), done


def _lost_events(pool: list[str]) -> int:
    """The events the bodies of one payload carried that we could not read.

    The framing rules join an event's data lines with a newline the JSON
    never carried, so the bodies of ONE event concatenate into one object
    — and the shortest run that parses IS that event (a JSON object
    cannot be a prefix of another one). A run that reconstructs nothing
    is one event of its own: two events merged into one payload and lost
    are two lost events, not one.

    A run of MORE THAN ONE body is one lost event: its FIRST body did not
    parse on its own — else the run would have stopped there — so the
    delivery could not be read, whatever the run reconstructs into. A lone
    body that parses carries no event and no loss; a lone body that does
    not parse is one lost event. An event payload that fails to parse
    must leave a trace (issue #2395).

    The count is the number of events the stream could not read. It never
    falls below that number, and it can exceed it: a fragment that is
    itself a valid JSON object is served as an event of its own, so the
    event it was a piece of is counted as several lost ones; a run whose
    value reaches past the window the probe reads in is not read at all,
    so its bodies are counted one by one though the run was one event;
    and a run that would have been found after the probe's budget is
    spent is counted body by body for the same reason.

    The probe decodes the joined text once per body — the body itself and
    the text at it, within the window — plus a bounded search inside a
    numeric run, instead of decoding every candidate run: a payload of
    two thousand unreadable bodies cost twenty-three seconds in the
    candidate search and now costs a fraction of a second (#2706).

    The worst shape is a payload whose bodies each open a value the
    payload never closes: the decode of such a body reaches the end of
    the window, and it is paid once per body — so the count's cost grows
    with the number of bodies times the window up to the probe's budget,
    plus the payload's size once: the join and the read of each body on
    its own are not window-bounded (two thousand bodies of four thousand
    three hundred one digits: thirty-four seconds before the window, half
    a second after it; twenty thousand bodies: ten seconds before the
    budget, under one second after it). The window-bounded part of the
    count stays inside the five seconds an operator can wait for whatever
    the payload carries; the read of each body on its own is not bounded,
    and a body whose parse builds containers before it fails — an array
    the payload never closes — costs seconds per hundred megabytes of
    payload, a cost the payload's size drives and this probe does not
    bound.

    Past the JSON decoder's depth guard the probe stops reading the run:
    a payload of ten thousand nested bodies trips the guard, and the
    bodies are then counted one by one. The count over-reports there —
    the run was one event — but it reports instead of raising, and the
    failure it rides stays a typed one.
    """
    text = "".join(pool)
    # Where each body ends in the joined text: a run of bodies is the
    # slice of the text between two of them.
    ends = []
    offset = 0
    for body in pool:
        offset += len(body)
        ends.append(offset)
    lost = 0
    index = 0
    probes = _PROBE_BUDGET
    while index < len(pool):
        if _reads_on_its_own(pool[index]):
            # A body that reads on its own carries no event and no loss.
            index += 1
            continue
        if not probes:
            # The probe's budget is spent: the body is a lost event of its
            # own, counted without probing - the cost of the count stays
            # bounded whatever the payload carries.
            lost += 1
            index += 1
            continue
        probes -= 1
        end = _reconstructing_run(text, ends, index)
        if end is None:
            # Nothing reconstructs: the body is a lost event of its own.
            lost += 1
            index += 1
            continue
        # A run of MORE THAN ONE body is one lost event.
        lost += 1
        index = end
    return lost


def _reads_on_its_own(body: str) -> bool:
    """Whether the body reads as one value on its own."""
    try:
        json.loads(body)
    except (ValueError, RecursionError):
        # A body that nests deeper than the decoder's depth guard does
        # not read either: the guard refuses the value, it does not raise
        # a defect of ours.
        return False
    return True


def _reconstructing_run(text: str, ends: list[int], index: int) -> int | None:
    """The index AFTER the run of bodies that reconstructs one value.

    The bodies of ONE event concatenate into it, so the run is the
    SHORTEST slice of the text that reads as one value. A number is the
    only value another value can extend, so only a number's run can end
    earlier than the value the text reads as — ``12`` is both a number
    and the first half of ``123``.

    A value the decoder refuses — malformed, or nested past its depth
    guard — reconstructs nothing: the bodies are then counted one by one
    rather than raising out of the count. So does a value that reaches
    past the window the probe reads in: the window bounds the cost, and
    the count over-reports there."""
    start = ends[index - 1] if index else 0
    try:
        value, stop = _DECODER.raw_decode(text[start : start + _WINDOW])
    except (ValueError, RecursionError):
        return None
    # The window is read from the run's first body, so the value ends
    # that many characters further on.
    stop += start
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        # The run's own body already failed to read on its own, so the
        # search starts at the body after it.
        for end in range(index + 2, len(ends) + 1):
            if ends[end - 1] > stop:
                # The number ends before this body, so no longer run reads
                # as a value: the search stops here and stays bounded.
                break
            if _reads_on_its_own(text[start : ends[end - 1]]):
                return end
        return None
    # The value ends at `stop`, so the run ends where a body ends: the
    # first boundary at or after `stop` is the one it ends on. `stop`
    # never exceeds the joined text, so the position is inside the list.
    position = bisect.bisect_left(ends, stop)
    if ends[position] == stop:
        return position + 1
    return None


def _unread_note(count: int) -> str:
    """The count of the events the stream could not read — the note a
    failure carries when the framing cost the stream events.

    The note rides at the FRONT of the message: the core clamps a failure
    message to 200 characters (agent/events.py), and a note at the tail is
    cut by that clamp — the count is exactly what the operator must not
    lose."""
    return f"unread events: {count}; " if count else ""


def _transport_failure_note(failure: BaseException) -> str:
    """The ONE formatting home for a TRANSPORT failure's identity — the
    class name plus the first _MESSAGE_TRUNCATION characters (the core
    clamps there, so more is dead weight). Every `VllmTransientError` body
    that wraps a transport exception rides on this helper: a change to the
    cap or the shape is one edit, never five f-strings. The protocol-level
    failures (a status error, a missing choice or finish reason, malformed
    tool arguments) carry their own messages and do not."""
    return f"{type(failure).__name__}: {str(failure)[:_MESSAGE_TRUNCATION]}"


def _tool_request(call_id, name, raw_arguments: str) -> ToolCallRequest:
    """The ONE strictness home both completion paths map a tool call
    through: the assembled arguments must parse to a JSON OBJECT and the
    call must carry an id.

    An absent id is a response-shape defect, not a tolerable one: the
    loop echoes the id back as tool_call_id on the follow-up request, and
    a strict OpenAI-compatible server (vLLM validates tool-call ids)
    would reject the shared-empty-id turn. Failing the call here names
    the defect instead of disguising it."""
    try:
        arguments = json.loads(raw_arguments or "{}")
    except (TypeError, ValueError, RecursionError) as error:
        raise VllmTransientError(f"the tool-call arguments are not valid JSON: {error}") from error
    if not isinstance(arguments, dict):
        raise VllmTransientError("the tool-call arguments are not a JSON object")
    if not call_id:
        raise VllmTransientError("a tool call carries no id; the endpoint's response shape is malformed")
    return ToolCallRequest(call_id=str(call_id), name=str(name or ""), arguments=arguments)


class _StreamAssembler:
    """The pure SSE-chunk accumulator behind one streaming completion.

    Text deltas come OUT (the caller's sink sees them, in order);
    tool-call fragments come IN — accumulated index-keyed (the fragments
    of one call share the index: id and name arrive with the first, the
    arguments string arrives in pieces), never emitted to the sink (they
    are the model's internal JSON, not display text). The finish reason
    and the usage block are captured from wherever the endpoint put them
    (the delta, the choice, or the terminal usage chunk). Pure: no I/O,
    no clock — the caller owns the stream and the failure mapping.
    """

    def __init__(self):
        self._text_parts: list[str] = []
        self._tools: dict[int, dict] = {}
        self.finish_reason: str | None = None
        self.usage: dict = {}
        self.saw_choice = False
        self.error: str | None = None

    def feed(self, chunk: dict) -> list[str]:
        """Consume one parsed SSE chunk; return the text deltas it carried.

        A chunk carrying an ``error`` object is the endpoint's mid-stream
        failure shape (vLLM yields it over HTTP 200 when the engine dies
        mid-generation): it is captured, never treated as content — the
        caller fails the call on it after the loop."""
        deltas: list[str] = []
        error = chunk.get("error")
        if error is not None and self.error is None:
            self.error = str(error.get("message") if isinstance(error, dict) and error.get("message") else error)
        choices = chunk.get("choices") or []
        if choices and isinstance(choices[0], dict):
            self.saw_choice = True
            choice = choices[0]
            delta = choice.get("delta") or {}
            text = delta.get("content")
            if isinstance(text, str) and text:
                self._text_parts.append(text)
                deltas.append(text)
            for raw in delta.get("tool_calls") or []:
                self._accumulate_tool(raw)
            reason = delta.get("finish_reason") or choice.get("finish_reason")
            if reason:
                self.finish_reason = str(reason)
        usage = chunk.get("usage")
        if isinstance(usage, dict):
            self.usage = usage
        return deltas

    def _accumulate_tool(self, raw) -> None:
        if not isinstance(raw, dict):
            return
        index = raw.get("index", 0)
        entry = self._tools.setdefault(index, {"id": None, "name": None, "arguments": []})
        if raw.get("id"):
            entry["id"] = str(raw["id"])
        function = raw.get("function")
        if isinstance(function, dict):
            if function.get("name"):
                entry["name"] = str(function["name"])
            args = function.get("arguments")
            if isinstance(args, str):
                entry["arguments"].append(args)

    @property
    def text(self) -> str | None:
        """The joined answer text (None when the stream carried none)."""
        return "".join(self._text_parts) or None

    def tool_calls(self) -> tuple[ToolCallRequest, ...]:
        """The assembled calls, in index order — mapped through the ONE
        strictness home the whole-body path shares (valid JSON object
        arguments, a present id)."""
        requests = []
        for index in sorted(self._tools):
            entry = self._tools[index]
            requests.append(_tool_request(entry["id"], entry["name"], "".join(entry["arguments"])))
        return tuple(requests)


class VllmModelClient:
    """The OpenAI-compatible model client (a ``LoopModelClient``), shared by
    the probe and the run surface.

    Mirrors the recorded generation conventions — the fixed sampling
    params, model discovery from ``/v1/models`` with the
    ``VLLM_LLM_MODEL_ID`` override — over the injected transport (the same
    seam ``PreparationFakeTransport`` answers in tests). The completion is
    whole-body by default; ``on_delta`` arms the stream. One client per
    process; the discovered model id is resolved once.
    """

    def __init__(self, config: VllmModelConfig, transport: ModelTransport):
        self._config = config
        self._transport = transport
        self._model_id: str | None = None
        self._discovered_window: int | None = None
        self._window: int | None = None

    async def _resolve_model_id(self) -> str:
        if self._config.model_id_override:
            return self._config.model_id_override
        if self._model_id is None:
            url = f"{self._config.generation_endpoint}/v1/models"
            bearer = self._config.discovery_bearer
            headers = chat_auth_headers(bearer)
            try:
                status, body = await self._transport.get_json(url, headers, self._config.discovery_timeout_seconds)
            except Exception as e:  # noqa: BLE001 — every discovery failure is transient
                raise VllmTransientError(f"the model discovery failed: {_transport_failure_note(e)}") from e
            if status >= 400:
                raise VllmTransientError(f"the model discovery answered {status}: {str(body)[:200]}")
            data = body.get("data") if isinstance(body, dict) else None
            entry = data[0] if data and isinstance(data[0], dict) else None
            if not entry or not entry.get("id"):
                raise VllmTransientError("the model discovery carried no model id")
            self._model_id = str(entry["id"])
            # The same probe serves the window the one-call cap is anchored
            # on; a garbage or absent value falls to the configured tier.
            # A proxy may serialize the served window as a float or a digit
            # string, so the value rides the shared coercion-then-sane-bound
            # stance: an absurd value must not disable the overflow guard.
            discovered = coerce_sane_int(entry.get("max_model_len"))
            if discovered is not None:
                self._discovered_window = discovered
        return self._model_id

    async def model_identity(self) -> tuple[str | None, str, str | None]:
        """The execution-version record's model axis, resolved FAIL-SOFT.

        The override wins without a probe (``override``); discovery reuses
        the same ``/v1/models`` GET — and the same per-client cache — the
        first model call runs (``discovered``); a discovery failure degrades
        to the unresolved identity carrying the truncated reason, never an
        exception past the run (the I/O matrix row: the record is built at
        assembly and the run proceeds).
        """
        if self._config.model_id_override:
            return self._config.model_id_override, MODEL_SOURCE_OVERRIDE, None
        try:
            return await self._resolve_model_id(), MODEL_SOURCE_DISCOVERED, None
        except VllmTransientError as failed:
            # The note rides raw — build_execution_version_record is the
            # single clamp home (_NOTE_LIMIT).
            return None, MODEL_SOURCE_UNRESOLVED, str(failed)

    async def _window_tokens(self) -> int:
        """The window one call must fit — the deployed three tiers of
        :func:`capabilities.model.resolve_window_tokens`, resolved once per
        client like the model id; the probed tier is this client's own
        single-discovery capture."""
        if self._window is None:
            await self._resolve_model_id()  # idempotent; runs the probe when no override
            self._window = resolve_window_tokens(self._config, self._discovered_window)
        return self._window

    async def complete(
        self,
        messages: list[dict],
        tool_definitions: tuple[dict, ...],
        *,
        max_output_tokens: int | None,
        response_format: dict | None = None,
        on_delta=None,
    ) -> ModelTurn:
        """One tool-calling completion — whole-body, or streamed when armed.

        ``max_output_tokens`` rides the request as ``max_tokens`` when the
        caller has a bound to state — omitted otherwise (the deployed
        only-when-configured rule). The bound is capped to what ONE call
        can serve: the run-level allowance may exceed the endpoint's
        window, and a ``max_tokens`` beyond the window makes vLLM reject
        the call outright — so the bound sent is the smaller of the
        allowance and the window room.

        ``response_format`` rides the request verbatim when given,
        omitted otherwise.

        ``on_delta`` (see the ``LoopModelClient`` contract): ``None`` —
        the default — takes the whole-body path verbatim; a callable
        arms the stream (``stream: true`` + ``include_usage``), every
        text delta fires the callable in order, and the returned turn is
        the SAME shape the whole-body call returns. Every transport
        failure wraps into :class:`VllmTransientError` — the same
        classification the whole-body path applies, so one fault
        classifies one way whatever the delivery path; an exception the
        CALLER raises inside ``on_delta`` propagates untouched (the
        sink's abort is governance, not a transport failure).

        An oversized prompt (room <= 0) OMITS the field, and the endpoint
        then applies its own default output cap — it does not fail on its
        own, and the call may well succeed (the estimate over-counted).
        Two honest limits of that estimate: it counts FOUR CHARACTERS per
        token, so a dense script (CJK — roughly one token per character)
        is under-counted up to fourfold, and the room is then overstated;
        and the house shares that heuristic (the deployed GPU translation
        backend derives ``max_tokens`` from the same chars/4 rule), so
        this is an inherited weakness, not one this adapter introduces.
        A prompt that really overflows the window is rejected by the
        endpoint, and the rejection surfaces as the typed transient
        failure below.
        """
        model_id = await self._resolve_model_id()
        tools = {"tools": list(tool_definitions), "tool_choice": "auto"} if tool_definitions else {}
        # Tool-shaped only when there are tools to declare: an empty
        # `tools: []` is not portable across OpenAI-compatible
        # endpoints (several validators reject it with 400), and the
        # aux callers (the grounding judge) legitimately speak without
        # a toolset.
        payload = chat_payload(model_id, messages, **tools)
        if response_format is not None:
            payload["response_format"] = response_format
        if max_output_tokens is not None:
            window = await self._window_tokens()
            # The offset is added AFTER the estimate: the +20 prompt-offset
            # tokens are tokens, not characters — inside the division they
            # would contribute only 5.
            # The declared tools are part of the request the endpoint sees,
            # so their serialized size counts against the room too: for a
            # tool-shaped call the schemas are the dominant term, and a
            # room computed without them overstates what one call can serve.
            request_chars = len(json.dumps(messages)) + len(json.dumps(payload.get("tools", [])))
            input_tokens = math.ceil(request_chars / MODEL_CHARS_PER_TOKEN_ESTIMATE) + MODEL_PROMPT_OFFSET_TOKENS
            room = window - input_tokens - MODEL_INPUT_SAFETY_TOKENS
            if room > 0:
                payload["max_tokens"] = min(max_output_tokens, room)
        url = chat_completions_url(self._config.generation_endpoint)
        headers = chat_auth_headers(self._config.bearer)
        if on_delta is None:
            return await self._complete_whole(url, headers, payload)
        return await self._complete_stream(url, headers, payload, on_delta)

    async def _complete_whole(self, url: str, headers: dict, payload: dict) -> ModelTurn:
        """The whole-body completion — the pre-streaming path, verbatim."""
        try:
            status, body = await self._transport.post_json(url, headers, payload, self._config.llm_timeout_seconds)
        except Exception as e:  # noqa: BLE001 — every transport failure is transient
            raise VllmTransientError(f"the generation call failed: {_transport_failure_note(e)}") from e
        if status >= 400:
            raise VllmTransientError(f"the generation endpoint answered {status}: {str(body)[:200]}")
        if not isinstance(body, dict):
            raise VllmTransientError(f"the generation endpoint answered a {type(body).__name__}, not an object")
        choice, finish_reason = chat_choice(body)
        if choice is None:
            raise VllmTransientError("the generation response carries no choice")
        message = choice.get("message") or {}
        content = chat_choice_content(choice)
        return ModelTurn(
            content=content if isinstance(content, str) else None,
            tool_calls=self._parse_tool_calls(message.get("tool_calls")),
            finish_reason=finish_reason,
            prompt_tokens=self._usage_field(body, "prompt_tokens"),
            completion_tokens=self._usage_field(body, "completion_tokens"),
        )

    async def _complete_stream(self, url: str, headers: dict, payload: dict, on_delta) -> ModelTurn:
        """The streamed completion: same turn, delivered delta by delta.

        The stream arms ``stream: true`` (overriding the recorded
        ``stream: False`` sampling param) and ``include_usage`` (the
        terminal usage chunk — without it a streamed call discards the
        accounting the evidence record reports). ``[DONE]`` ends the
        loop; a body that is not JSON is skipped (a keepalive shaped like
        data must not fail the call) and COUNTED — an unread body that
        vanishes without a trace names truncation where the defect is the
        framing (issue #2395). A payload carrying several bodies — an
        endpoint that omitted the blank line between two events — is read
        body by body, so both events are served (issue #2394). An EMPTY
        stream (no choice chunk at all) is the stream shape of "carries
        no choice" — the same typed transient.

        The count of the unread events rides every failure this method
        raises — the transport's own, the engine's, the malformed tool
        arguments', and the two honesty checks below: a failure that names
        the delivery where the defect is the framing sends the operator
        after the wrong thing. The transport's STATUS error is the one
        exception: it is raised before the first event, so there is
        nothing to count.
        """
        payload["stream"] = True
        payload["stream_options"] = {"include_usage": True}
        assembler = _StreamAssembler()
        unread_events = 0
        # The stream's deterministic close: a consumer that breaks out of the
        # loop (the [DONE] sentinel) never calls aclose() itself — without
        # this, the transport's connection closes only when the async
        # generator finalizer happens to run (a GC-timed release of a pooled
        # connection, not a deterministic close). The close runs in the
        # `finally` below so its failure is CLASSIFIED like every other
        # transport failure (#2751) instead of escaping `complete()` raw.
        # The factory call is guarded like the reads: a transport whose
        # post_stream raises before returning its iterator is a transport
        # failure like any other (#2751). Guarded BEFORE the stream loop so
        # the teardown below only ever sees a bound stream.
        try:
            stream = self._transport.post_stream(url, headers, payload, self._config.llm_timeout_seconds)
        except Exception as failure:  # noqa: BLE001 — every transport failure is transient
            raise VllmTransientError(f"the generation call failed: {_transport_failure_note(failure)}") from failure
        # This frame's OWN in-flight exception, recorded only from THIS try's
        # propagation (the except below): the thread's innermost HANDLED
        # exception would be the caller's when complete() is awaited inside
        # its own except block - a close failure would then be demoted to a
        # warning under an unrelated exception.
        in_flight = None
        try:
            while True:
                try:
                    data = await anext(stream)
                except StopAsyncIteration:
                    break
                except TransportStreamStatusError as failure:
                    # The transport raises the status error BEFORE the
                    # first event, so no event was lost here: the note
                    # would always be empty.
                    raise VllmTransientError(
                        f"the generation endpoint answered {failure.status}: {failure.body[:200]}"
                    ) from failure
                except Exception as failure:  # noqa: BLE001 — every transport failure is transient
                    raise VllmTransientError(
                        f"{_unread_note(unread_events)}the generation call failed: {_transport_failure_note(failure)}"
                    ) from failure
                chunks, unread, done = _read_event(data)
                unread_events += unread
                for chunk in chunks:
                    for delta in assembler.feed(chunk):
                        on_delta(delta)
                if done:
                    break
        except BaseException as failure:
            # Recorded, then re-raised: BaseException-wide so a cancellation
            # is seen too, and never swallowed.
            in_flight = failure
            raise
        finally:
            # The teardown's failure is a transport failure with THREE
            # cases. An exception already propagating from THIS call (the
            # sink's abort, the wrapped transport failure above, a
            # cancellation) is the one that must win, and so is an engine
            # error the stream already delivered (assembler.error — the
            # check below raises with the ENGINE's message); the close
            # failure is logged, never raised over either. A COMPLETED
            # delivery (a finish reason reached the assembler — the turn
            # below passes the honesty checks) keeps its turn too: the
            # close failure is the teardown of an answer in hand, not a
            # generation failure (#2829), and is logged. Only a close that
            # raises while the delivery is incomplete becomes the typed
            # transient the port promises. The catch below stays
            # Exception, so a BaseException raised BY the close still
            # propagates as itself.
            if unread_events:
                # One line per stream, and the COUNT only: a body can
                # carry personal data, and a per-body line would flood the
                # log the way the near-duplicate scan's did. The level is
                # INFO, not WARNING: an endpoint that keeps its framing
                # must not raise a warning on every call. Logged BEFORE the
                # close attempt: a close failure below raises, and this
                # line must not be lost to it.
                logger.info("the generation stream left unread events: %d", unread_events)
            try:
                await stream.aclose()
            except Exception as close_failure:  # noqa: BLE001 — every transport failure is transient
                # Two LOGGED close failures — under an in-flight exception
                # from THIS call, or after an engine error the stream
                # already delivered (the error check below raises with the
                # ENGINE's message — a teardown symptom must not raise
                # over the diagnosis it would mask) — plus the completed-
                # delivery case the branch below handles.
                if in_flight is not None or assembler.error is not None:
                    reason = (
                        f"under an in-flight {type(in_flight).__name__}"
                        if in_flight is not None
                        else "after an engine error"
                    )
                    logger.warning(
                        "the generation stream's close failed %s: %s",
                        reason,
                        _transport_failure_note(close_failure),
                    )
                elif assembler.finish_reason is not None:
                    # The delivery is COMPLETE: a finish reason reached the
                    # assembler, so the turn below passes the honesty checks
                    # and its deltas already streamed to the sink. A close-time
                    # transport failure is the teardown of an answer in hand,
                    # not a generation failure — the same call the BFF makes
                    # for the same shape (its answerInHand: a teardown failure
                    # after a complete delivery is not a turn failure).
                    # Raising here would discard a fully assembled turn, so it
                    # is logged instead.
                    logger.warning(
                        "the generation stream's close failed after a completed delivery: %s",
                        _transport_failure_note(close_failure),
                    )
                else:
                    raise VllmTransientError(
                        f"{_unread_note(unread_events)}the generation call failed closing the stream: "
                        f"{_transport_failure_note(close_failure)}"
                    ) from close_failure
        # The classification guard above covers ONLY the transport read
        # (``anext``): the caller's ``on_delta`` exceptions never enter it.
        # The stream's honesty checks — a failed generation must never
        # stream back as a successful truncated answer: the endpoint's
        # mid-stream error chunk fails the call with the ENGINE's message
        # (the whole-body path fails honestly on the same fault via its
        # HTTP status), and a stream that ends without a finish reason has
        # an UNKNOWN completion — vLLM always sets it on the final choice
        # chunk, so its absence is a truncated or malformed delivery.
        # Whichever check fires, the deltas the client already saw are
        # lost exactly like the whole-body path's failed call.
        if assembler.error is not None:
            raise VllmTransientError(
                f"{_unread_note(unread_events)}the generation stream carried an error: {assembler.error[:200]}"
            )
        if not assembler.saw_choice:
            raise VllmTransientError(f"{_unread_note(unread_events)}the generation response carries no choice")
        if assembler.finish_reason is None:
            raise VllmTransientError(
                f"{_unread_note(unread_events)}the generation stream ended without a finish reason; "
                "the delivery is incomplete"
            )
        try:
            tool_calls = assembler.tool_calls()
        except VllmTransientError as failure:
            # The malformed tool arguments are the MODEL's own defect, but
            # the stream may also have lost events before them: the count
            # rides this failure too, or the operator reads a framing
            # defect as a model defect.
            raise VllmTransientError(f"{_unread_note(unread_events)}{failure}") from failure
        return ModelTurn(
            content=assembler.text,
            tool_calls=tool_calls,
            finish_reason=assembler.finish_reason,
            # The usage chunk IS the usage block (not a whole body carrying
            # one), so the shared sane coercion applies to its fields
            # directly — the same stance _usage_field wraps for the
            # whole-body path.
            prompt_tokens=coerce_sane_int(assembler.usage.get("prompt_tokens")),
            completion_tokens=coerce_sane_int(assembler.usage.get("completion_tokens")),
        )

    @staticmethod
    def _parse_tool_calls(raw) -> tuple[ToolCallRequest, ...]:
        if not raw:
            return ()
        if not isinstance(raw, list):
            raise VllmTransientError("the generation response carries malformed tool calls")
        requests = []
        for entry in raw:
            if not isinstance(entry, dict) or not isinstance(entry.get("function"), dict):
                raise VllmTransientError("the generation response carries malformed tool calls")
            function = entry["function"]
            requests.append(_tool_request(entry.get("id"), function.get("name"), function.get("arguments") or ""))
        return tuple(requests)

    @staticmethod
    def _usage_field(body: dict, name: str) -> int | None:
        # The shared coerce_int stance: proxies serialize numbers as floats
        # or digit strings, and a boolean is never a count — the old
        # isinstance(int) gate flagged every float/string-served record
        # "incomplete" and left token enforcement degraded to a lower
        # bound for the run (agent/budget.py check_tokens). The sane cap
        # mirrors _coerce_window: a garbage-but-integral record (e.g.
        # 1e15) must not read as a spent budget and end the run as
        # budget-exhausted.
        usage = body.get("usage")
        if isinstance(usage, dict):
            return coerce_sane_int(usage.get(name))
        return None
