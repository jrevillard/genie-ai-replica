# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The run-event trace's pins (ADR-017 D6 as amended by ADR-018 R2).

The trace is a DIAGNOSTIC whose sink is the log sink: one JSON envelope
line per run event, the closed model only — ``run_id``, ``seq``, ``kind``,
``call_id``, tool name — NEVER ``payload``. The per-chunk kind
(``text_message_content``) is not traced at all: it says nothing once its
payload is left out, and it is the one kind emitted once per text chunk —
the volume the store rejected (R2) and the log does not need.
"""

import json
import logging

from agent.events import AgentEvent, EventKind
from agent.trace import LINE_KEYS, RunEventTracer, wire_run_event_logging


def _event(kind: EventKind, payload: dict, *, call_id: str | None = None, seq: int = 0) -> AgentEvent:
    return AgentEvent(run_id="run-1", call_id=call_id, seq=seq, kind=kind, payload=payload)


def _lines(tracer: RunEventTracer, events: list[AgentEvent]) -> list[dict]:
    """Drive the tracer and read back what its logger carried — the
    handler the wiring installs records the formatted message."""
    wire_run_event_logging()
    logger = logging.getLogger("agent.run_events")
    records: list[logging.LogRecord] = []

    class Capture(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            records.append(record)

    capture = Capture()
    logger.addHandler(capture)
    try:
        for event in events:
            tracer.handle(event)
    finally:
        logger.removeHandler(capture)
    return [json.loads(record.getMessage()) for record in records]


def test_every_kind_is_traced_except_the_per_chunk_one():
    tracer = RunEventTracer("run-1")
    events = [
        _event(EventKind.RUN_STARTED, {"question": "q"}),
        _event(EventKind.TEXT_MESSAGE_CONTENT, {"delta": "secret"}, seq=1),
        _event(EventKind.TOOL_CALL_STARTED, {"name": "search_knowledge", "arguments": {"q": "x"}}, call_id="c1", seq=2),
        _event(EventKind.RUN_FINISHED, {}, seq=3),
    ]
    lines = _lines(tracer, events)
    assert [line["kind"] for line in lines] == ["run_started", "tool_call_started", "run_finished"]


def test_the_line_is_the_closed_model_never_the_payload():
    """The ratchet (ADR-018 Ratchets §Run events): a run event emitted with
    a payload must not leak it — the line's keys are the closed set, whatever
    the payload carried."""
    tracer = RunEventTracer("run-1")
    lines = _lines(
        tracer,
        [
            _event(
                EventKind.TOOL_CALL_STARTED,
                {"name": "search_knowledge", "arguments": {"q": "the question text"}, "extra": "junk"},
                call_id="c1",
            ),
            _event(EventKind.RUN_ERROR, {"code": "error", "message": "failure detail"}),
        ],
    )
    assert all(set(line) <= LINE_KEYS for line in lines)
    assert all("payload" not in line for line in lines)
    assert not any("the question text" in json.dumps(line) for line in lines)
    assert not any("failure detail" in json.dumps(line) for line in lines)


def test_the_tool_name_rides_started_and_is_remembered_for_finished():
    tracer = RunEventTracer("run-1")
    lines = _lines(
        tracer,
        [
            _event(EventKind.TOOL_CALL_STARTED, {"name": "book_slot", "arguments": {}}, call_id="c9", seq=1),
            _event(EventKind.TOOL_CALL_FINISHED, {"result": {"booked": True}}, call_id="c9", seq=2),
        ],
    )
    assert lines[0]["tool"] == "book_slot"
    assert lines[1]["tool"] == "book_slot"


def test_run_level_lines_carry_no_call_id_and_no_tool():
    tracer = RunEventTracer("run-1")
    lines = _lines(tracer, [_event(EventKind.RUN_FINISHED, {})])
    assert lines[0]["call_id"] is None
    assert lines[0]["tool"] is None


def test_the_line_names_the_run_the_seq_and_the_kind():
    tracer = RunEventTracer("run-1")
    lines = _lines(tracer, [_event(EventKind.VERDICT, {"status": "grounded"}, seq=7)])
    assert lines[0]["run_id"] == "run-1"
    assert lines[0]["seq"] == 7
    assert lines[0]["kind"] == "verdict"
    assert isinstance(lines[0]["message"], str)


def test_the_wiring_installs_one_message_only_handler():
    """The HOST wiring (``wire_run_event_logging``): the module logger
    carries a bare formatter (the line IS the envelope the collector
    parses) and propagates nothing — a prefixed double-format would break
    the collector's JSON parse."""
    logger = logging.getLogger("agent.run_events")
    wire_run_event_logging()
    first = len(logger.handlers)
    assert first >= 1
    wire_run_event_logging()
    assert len(logger.handlers) == first
    assert logger.propagate is False
    assert logger.level == logging.INFO
    mine = [handler for handler in logger.handlers if getattr(handler, "_run_event_trace", False)]
    assert len(mine) == 1
    assert mine[0].formatter is not None and mine[0].formatter._fmt == "%(message)s"
