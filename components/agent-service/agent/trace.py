# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The run-event trace (ADR-017 D6 as amended by ADR-018 R2): one JSON
envelope line per run event to the log sink — a diagnostic, not evidence.

The logged event is a CLOSED MODEL — ``run_id``, ``seq``, ``kind``,
``call_id``, tool name — and never ``payload``: the stream frames already
carry the tool arguments, the raw tool result and the question, and the
sink's retention is the log's figure, not the store's. The per-chunk kind
(``text_message_content``) is not traced at all: it says nothing once its
payload is left out, and it is the one kind emitted once per text chunk —
the volume R2 moved out of the store. ``run_id`` and ``seq`` become
ATTRIBUTES at the sink: both copies of the collector's
``stamp_log_metadata_from_msg`` transform extract them (the compose
config and the chart's shared helper), so the rows are searchable and the
run's trace reconstructs by ``run_id`` ordered by ``seq``.

The line IS the message: the host wiring (:func:`wire_run_event_logging`,
called at startup) installs a bare formatter on the module logger, so the
line the collector sees starts with ``{`` and its JSON parse succeeds.
"""

import json
import logging

from .events import AgentEvent, EventKind

LOGGER_NAME = "agent.run_events"

LINE_KEYS = frozenset({"message", "run_id", "seq", "kind", "call_id", "tool"})
"""The closed model. A key outside this set in a trace line is a leak of
the payload discipline — the suite pins the set, so a refactor that widens
it fails the test that drives the tracer."""

_logger = logging.getLogger(LOGGER_NAME)


class RunEventTracer:
    """One run's trace sink, riding BESIDE the stream sink through the
    emitter's tee. Stateful only in the ``call_id`` → tool map a
    ``tool_call_finished`` needs: its payload is the tool's RESULT, which
    the trace never carries — the tool name comes from the started event
    of the same call."""

    def __init__(self, run_id: str) -> None:
        self._run_id = run_id
        self._tool_of_call: dict[str, str] = {}

    def handle(self, event: AgentEvent) -> None:
        if event.kind is EventKind.TEXT_MESSAGE_CONTENT:
            return
        tool: str | None = None
        if event.kind is EventKind.TOOL_CALL_STARTED:
            name = (event.payload or {}).get("name")
            tool = name if isinstance(name, str) else None
            if event.call_id and tool is not None:
                self._tool_of_call[event.call_id] = tool
        elif event.kind is EventKind.TOOL_CALL_FINISHED and event.call_id:
            tool = self._tool_of_call.get(event.call_id)
        # The dict is written key by key against LINE_KEYS: the closed
        # model holds by construction, and the suite pins the set.
        line = {
            "message": f"agent run event {event.kind.value}",
            "run_id": self._run_id,
            "seq": event.seq,
            "kind": event.kind.value,
            "call_id": event.call_id,
            "tool": tool,
        }
        _logger.info(json.dumps(line, separators=(",", ":")))


def wire_run_event_logging() -> None:
    """The HOST wiring: one bare-formatter handler on the module logger,
    propagate off. Idempotent — repeated startup paths install one
    handler, never a fan of duplicates."""
    if not any(
        isinstance(handler, logging.StreamHandler) and getattr(handler, "_run_event_trace", False)
        for handler in _logger.handlers
    ):
        handler = logging.StreamHandler()
        handler.setFormatter(logging.Formatter("%(message)s"))
        handler._run_event_trace = True  # type: ignore[attr-defined] — the idempotence marker
        _logger.addHandler(handler)
    _logger.setLevel(logging.INFO)
    _logger.propagate = False


__all__ = ["LINE_KEYS", "LOGGER_NAME", "RunEventTracer", "wire_run_event_logging"]
