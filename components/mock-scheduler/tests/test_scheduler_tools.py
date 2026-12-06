"""The scheduler mock's tool contract.

Two tiers:

- DIRECT: the tool functions are called with a constructed ``Context`` whose
  ``ServerRequestContext`` carries ``meta={"idempotency_key": ...}`` — the
  exact shape the SDK injects on a real request (annotation-driven; verified
  against mcp 2.3.0).
- WIRE: a real ``MCPServer`` over Streamable HTTP (subprocess), driven with
  ``ClientSession.call_tool(..., meta=...)`` — the end-to-end proof that the
  client-side ``meta=`` kwarg lands in the server-side request context and
  the idempotency contract holds across the wire.

The idempotency pins (same key -> same result, ONE state change; no key on a
write -> rejected) go red if the dedupe map is dropped — that is the mutation
this suite guards against.
"""

import asyncio
import json
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest
from mcp.server.context import ServerRequestContext
from mcp.server.mcpserver import Context

import server as scheduler

COMPONENT_DIR = Path(__file__).resolve().parents[1]
SERVER_PATH = COMPONENT_DIR / "server.py"


def _ctx(meta: dict | None) -> Context:
    """A Context shaped exactly like the SDK's per-request injection."""
    return Context(
        request_context=ServerRequestContext(
            session=object(),
            lifespan_context={},
            protocol_version="2026-07-28",
            method="tools/call",
            meta=meta,
        )
    )


def _payload(result) -> dict:
    """Parse the JSON payload a tool returned over the wire."""
    return json.loads(result.content[0].text)


@pytest.fixture()
def fresh_state():
    scheduler.seed_slots()
    yield scheduler
    scheduler._slots.clear()
    scheduler._appointments.clear()
    scheduler._idempotency.clear()


# --- the reads -------------------------------------------------------------


def test_list_slots_returns_the_seeded_day(fresh_state):
    result = scheduler.list_slots("2026-12-01")
    assert result["date"] == "2026-12-01"
    assert [s["id"] for s in result["slots"]] == ["s1", "s2", "s3", "s4", "s5", "s6"]
    assert all({"id", "start", "duration_min"} == set(s) for s in result["slots"])


def test_list_slots_unknown_date_is_empty(fresh_state):
    result = scheduler.list_slots("2030-01-01")
    assert result == {"date": "2030-01-01", "slots": []}


def test_list_slots_hides_booked_slots(fresh_state):
    """Availability honesty: a booked slot leaves the list — a scheduler
    that offers taken slots lies to its caller, and the caller books a
    slot that cannot be taken. This is the pin that keeps consecutive
    test runs order-independent: each run books the first OPEN slot
    instead of re-finding every seeded slot including the taken ones."""
    booking = scheduler.book_slot(_ctx({"idempotency_key": "k1"}), "s1", "Alice")
    assert booking["status"] == "booked"
    result = scheduler.list_slots("2026-12-01")
    assert [s["id"] for s in result["slots"]] == ["s2", "s3", "s4", "s5", "s6"]


def test_list_slots_booked_slot_returns_after_cancellation(fresh_state):
    """The cancellation frees the slot: it comes back into the availability
    list — the ledger's status is the one source of the truth."""
    scheduler.book_slot(_ctx({"idempotency_key": "k1"}), "s1", "Alice")
    scheduler.cancel_slot(_ctx({"idempotency_key": "k2"}), "apt-s1")
    result = scheduler.list_slots("2026-12-01")
    assert [s["id"] for s in result["slots"]] == ["s1", "s2", "s3", "s4", "s5", "s6"]


def test_get_unknown_appointment_refused(fresh_state):
    result = scheduler.get_appointment("apt-does-not-exist")
    assert result["status"] == "error"
    assert result["error"]["code"] == "UNKNOWN_APPOINTMENT"


# --- book: the write contract ----------------------------------------------


def test_book_then_get_round_trip(fresh_state):
    result = scheduler.book_slot(_ctx({"idempotency_key": "k1"}), "s1", "Alice")
    assert result == {
        "status": "booked",
        "appointment_id": "apt-s1",
        "slot_id": "s1",
        "patient_name": "Alice",
    }
    stored = scheduler.get_appointment("apt-s1")
    assert stored == {
        "appointment_id": "apt-s1",
        "slot_id": "s1",
        "patient_name": "Alice",
        "status": "booked",
    }


def test_double_book_refused(fresh_state):
    first = scheduler.book_slot(_ctx({"idempotency_key": "k1"}), "s1", "Alice")
    assert first["status"] == "booked"
    second = scheduler.book_slot(_ctx({"idempotency_key": "k2"}), "s1", "Bob")
    assert second["status"] == "error"
    assert second["error"]["code"] == "SLOT_ALREADY_BOOKED"


def test_unknown_slot_refused(fresh_state):
    result = scheduler.book_slot(_ctx({"idempotency_key": "k1"}), "nope", "Alice")
    assert result["status"] == "error"
    assert result["error"]["code"] == "UNKNOWN_SLOT"


def test_book_same_key_same_result_one_state_change(fresh_state):
    """THE idempotency pin: the same key replays the FIRST result and writes
    nothing new — a retry with a different payload cannot move the state."""
    first = scheduler.book_slot(_ctx({"idempotency_key": "k1"}), "s1", "Alice")
    replay = scheduler.book_slot(_ctx({"idempotency_key": "k1"}), "s2", "Bob")
    assert replay == first
    # ONE state change: only apt-s1 exists; s2 stayed free.
    assert scheduler.get_appointment("apt-s2")["status"] == "error"
    stored = scheduler.get_appointment("apt-s1")
    assert stored["patient_name"] == "Alice"
    assert stored["status"] == "booked"


def test_cancel_then_get_cancelled(fresh_state):
    booked = scheduler.book_slot(_ctx({"idempotency_key": "k1"}), "s1", "Alice")
    cancelled = scheduler.cancel_slot(_ctx({"idempotency_key": "k2"}), booked["appointment_id"])
    assert cancelled == {
        "status": "cancelled",
        "appointment_id": "apt-s1",
        "slot_id": "s1",
    }
    assert scheduler.get_appointment("apt-s1")["status"] == "cancelled"
    # a second cancel under a NEW key skips the replay map and hits the
    # status guard: ALREADY_CANCELLED, the state unchanged
    again = scheduler.cancel_slot(_ctx({"idempotency_key": "k3"}), booked["appointment_id"])
    assert again["status"] == "error"
    assert again["error"]["code"] == "ALREADY_CANCELLED"


def test_cancel_same_key_same_result(fresh_state):
    booked = scheduler.book_slot(_ctx({"idempotency_key": "k1"}), "s1", "Alice")
    first = scheduler.cancel_slot(_ctx({"idempotency_key": "k2"}), booked["appointment_id"])
    replay = scheduler.cancel_slot(_ctx({"idempotency_key": "k2"}), booked["appointment_id"])
    assert replay == first
    assert scheduler.get_appointment("apt-s1")["status"] == "cancelled"


def test_cancel_unknown_appointment_refused(fresh_state):
    result = scheduler.cancel_slot(_ctx({"idempotency_key": "k1"}), "apt-nope")
    assert result["status"] == "error"
    assert result["error"]["code"] == "UNKNOWN_APPOINTMENT"


# --- the no-key rejection pin ----------------------------------------------


def test_write_without_idempotency_key_rejected(fresh_state):
    """A write without a key is a contract violation: refused, never guessed,
    and the state is untouched."""
    for meta in (None, {}):
        booked = scheduler.book_slot(_ctx(meta), "s1", "Alice")
        assert booked["status"] == "error"
        assert booked["error"]["code"] == "MISSING_IDEMPOTENCY_KEY"
    cancelled = scheduler.cancel_slot(_ctx(None), "apt-s1")
    assert cancelled["error"]["code"] == "MISSING_IDEMPOTENCY_KEY"
    # nothing was written by any of the refused calls
    assert scheduler.get_appointment("apt-s1")["status"] == "error"


def test_keyless_meta_value_rejected(fresh_state):
    """A key that is not a string is as good as no key — the empty
    string AND the non-string both: the guard is
    ``isinstance(key, str) and key``, and dropping either half poisons
    the replay map (``''`` becomes a key; ``123`` becomes a key)."""
    for bad in ("", 123, {"deep": True}):
        booked = scheduler.book_slot(_ctx({"idempotency_key": bad}), "s1", "Alice")
        assert booked["error"]["code"] == "MISSING_IDEMPOTENCY_KEY", f"key={bad!r} was accepted"


# --- the wire: a real MCPServer over Streamable HTTP -----------------------


@pytest.fixture()
def wire_server():
    """The server as a subprocess on a free port, readiness bounded,
    teardown unconditional."""
    with socket.socket() as picker:
        picker.bind(("127.0.0.1", 0))
        port = picker.getsockname()[1]
    proc = subprocess.Popen(
        [sys.executable, str(SERVER_PATH), "--host", "127.0.0.1", "--port", str(port)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        cwd=str(COMPONENT_DIR),
    )
    try:
        for _ in range(30):
            try:
                socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
                break
            except OSError:
                time.sleep(0.2)
        else:
            raise AssertionError("mock scheduler never accepted a connection")
        yield f"http://127.0.0.1:{port}/mcp"
    finally:
        proc.terminate()
        proc.wait(timeout=10)


def test_wire_tools_and_idempotency(wire_server):
    """The end-to-end key pin: the client's ``meta=`` kwarg reaches the tool's
    request context, the same key replays the FIRST booking, and a no-key
    write is refused across the wire."""

    async def _scenario():
        from mcp import ClientSession
        from mcp.client.streamable_http import streamable_http_client

        async with streamable_http_client(wire_server) as (read, write), ClientSession(read, write) as session:
            await session.initialize()
            tools = await session.list_tools()
            assert {t.name for t in tools.tools} == {
                "list_slots",
                "book_slot",
                "cancel_slot",
                "get_appointment",
            }

            slots = _payload(await session.call_tool("list_slots", {"date": "2026-12-01"}))
            assert [s["id"] for s in slots["slots"]] == ["s1", "s2", "s3", "s4", "s5", "s6"]

            first = _payload(
                await session.call_tool(
                    "book_slot",
                    {"slot_id": "s1", "patient_name": "Alice"},
                    meta={"idempotency_key": "k1"},
                )
            )
            assert first["status"] == "booked"
            assert first["appointment_id"] == "apt-s1"

            # the SAME key, DIFFERENT arguments: the first booking wins
            replay = _payload(
                await session.call_tool(
                    "book_slot",
                    {"slot_id": "s2", "patient_name": "Bob"},
                    meta={"idempotency_key": "k1"},
                )
            )
            assert replay == first
            assert (
                _payload(await session.call_tool("get_appointment", {"appointment_id": "apt-s2"}))["status"] == "error"
            )

            refused = _payload(await session.call_tool("book_slot", {"slot_id": "s2", "patient_name": "Bob"}))
            assert refused["error"]["code"] == "MISSING_IDEMPOTENCY_KEY"

            cancelled = _payload(
                await session.call_tool(
                    "cancel_slot",
                    {"appointment_id": "apt-s1"},
                    meta={"idempotency_key": "k2"},
                )
            )
            assert cancelled["status"] == "cancelled"
            assert (
                _payload(await session.call_tool("get_appointment", {"appointment_id": "apt-s1"}))["status"]
                == "cancelled"
            )

    asyncio.run(_scenario())


def test_seed_slots_is_a_true_reset(fresh_state):
    """seed_slots resets the WHOLE calendar state: a booking made before
    the reset leaves neither a hidden slot (the availability list shows
    every seeded slot again) nor a live ledger entry (book_slot succeeds
    for the same slot). The fixture's own teardown masks this contract
    otherwise — it clears the dicts itself."""
    assert scheduler.book_slot(_ctx({"idempotency_key": "k1"}), "s1", "Alice")["status"] == "booked"
    scheduler.seed_slots()
    assert [s["id"] for s in scheduler.list_slots("2026-12-01")["slots"]] == ["s1", "s2", "s3", "s4", "s5", "s6"]
    assert scheduler.book_slot(_ctx({"idempotency_key": "k2"}), "s1", "Bob")["status"] == "booked"


def test_rebooking_a_freed_slot_keeps_the_cancelled_record_readable(fresh_state):
    """The appointment id derives from the slot (apt-<slot_id>), so a new
    booking of a freed slot would overwrite the cancelled record. The
    ledger archives the old record under a suffixed key instead — the
    cancelled booking stays readable at apt-s1#1, the live booking owns
    the canonical id."""
    scheduler.book_slot(_ctx({"idempotency_key": "k1"}), "s1", "Alice")
    scheduler.cancel_slot(_ctx({"idempotency_key": "k2"}), "apt-s1")
    booking = scheduler.book_slot(_ctx({"idempotency_key": "k3"}), "s1", "Bob")
    assert booking == {
        "status": "booked",
        "appointment_id": "apt-s1",
        "slot_id": "s1",
        "patient_name": "Bob",
    }
    assert scheduler.get_appointment("apt-s1")["patient_name"] == "Bob"
    archived = scheduler.get_appointment("apt-s1#1")
    assert archived == {
        "appointment_id": "apt-s1#1",
        "slot_id": "s1",
        "patient_name": "Alice",
        "status": "cancelled",
    }


# --- the ops door: POST /reset ----------------------------------------------


def test_reset_handler_is_a_true_reset(fresh_state):
    """The transport-admin reset (POST /reset's handler) resets the WHOLE
    process state through the same seed_slots() the startup uses: a booking
    made before the reset leaves neither a hidden slot nor a remembered
    key, and the summary it returns is COMPUTED from the reseeded state —
    a handler that answered a constant would lie to the caller that
    asserts the reset landed."""
    scheduler.book_slot(_ctx({"idempotency_key": "k1"}), "s1", "Alice")
    response = asyncio.run(scheduler.reset_calendar(None))
    assert json.loads(response.body) == {"date": "2026-12-01", "slots": 6}
    assert [s["id"] for s in scheduler.list_slots("2026-12-01")["slots"]] == [
        "s1",
        "s2",
        "s3",
        "s4",
        "s5",
        "s6",
    ]
    # the ledger AND the dedupe map are gone: the same key books fresh
    again = scheduler.book_slot(_ctx({"idempotency_key": "k1"}), "s1", "Bob")
    assert again == {
        "status": "booked",
        "appointment_id": "apt-s1",
        "slot_id": "s1",
        "patient_name": "Bob",
    }


def test_wire_reset_endpoint(wire_server):
    """The route is really mounted on the same ASGI app the MCP endpoint
    serves: POST /reset answers 200 with the seeded summary, a GET is
    refused (405 — the door is POST-only), and a booking made before the
    reset is gone after it (the whole process state, across the wire)."""
    import urllib.error
    import urllib.request

    base = wire_server.rsplit("/mcp", 1)[0]

    async def _book_first_slot():
        from mcp import ClientSession
        from mcp.client.streamable_http import streamable_http_client

        async with streamable_http_client(wire_server) as (read, write), ClientSession(read, write) as session:
            await session.initialize()
            first = _payload(
                await session.call_tool(
                    "book_slot",
                    {"slot_id": "s1", "patient_name": "Alice"},
                    meta={"idempotency_key": "k1"},
                )
            )
            assert first["status"] == "booked"

    asyncio.run(_book_first_slot())

    req = urllib.request.Request(f"{base}/reset", data=b"", method="POST")
    with urllib.request.urlopen(req, timeout=10) as res:
        assert res.status == 200
        assert json.loads(res.read()) == {"date": "2026-12-01", "slots": 6}

    try:
        urllib.request.urlopen(urllib.request.Request(f"{base}/reset", method="GET"), timeout=10)
        raise AssertionError("GET /reset answered — the door must be POST-only")
    except urllib.error.HTTPError as e:
        assert e.code == 405

    async def _verify_reset():
        from mcp import ClientSession
        from mcp.client.streamable_http import streamable_http_client

        async with streamable_http_client(wire_server) as (read, write), ClientSession(read, write) as session:
            await session.initialize()
            slots = _payload(await session.call_tool("list_slots", {"date": "2026-12-01"}))
            assert [s["id"] for s in slots["slots"]] == ["s1", "s2", "s3", "s4", "s5", "s6"]
            # the dedupe map died with the reset: the SAME key books fresh
            again = _payload(
                await session.call_tool(
                    "book_slot",
                    {"slot_id": "s1", "patient_name": "Bob"},
                    meta={"idempotency_key": "k1"},
                )
            )
            assert again == {
                "status": "booked",
                "appointment_id": "apt-s1",
                "slot_id": "s1",
                "patient_name": "Bob",
            }

    asyncio.run(_verify_reset())
