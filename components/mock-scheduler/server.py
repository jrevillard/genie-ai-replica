# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The scheduler mock MCP server (ADR agentic-005 §5's demo upstream).

An ``MCPServer`` over Streamable HTTP serving four in-memory tools: two
reads (``list_slots``, ``get_appointment``) and two writes (``book_slot``,
``cancel_slot``). The writes honor the idempotency contract (ADR-005
Decision §8): the key rides the MCP ``_meta`` of the request, is read
through the annotated ``ctx: Context`` parameter, and dedupes the write —
the SAME key returns the SAME result without a second state change. A write
without a key is refused (``MISSING_IDEMPOTENCY_KEY``), never guessed.

State is a set of plain dicts, process-life, no TTL — a mock's honest
lifetime. All state is lost on restart, and that is the stated contract
(see README.md).
"""

import argparse
import asyncio

from mcp.server.mcpserver import Context, MCPServer
from starlette.requests import Request
from starlette.responses import JSONResponse

mcp = MCPServer("scheduler-mock")

# The day the pause round-trip spec pins (the summary POST /reset returns
# names it) — ONE constant so the seed and the summary cannot drift.
PINNED_DAY = "2026-12-01"

# --- in-memory state (process-life, no TTL) --------------------------------

# date -> [{id, start, duration_min}]: the seeded calendar list_slots reads.
_slots: dict[str, list[dict]] = {}
# appointment_id -> {appointment_id, slot_id, patient_name, status}: the
# write ledger get_appointment reads (read-after-write settles an unknown
# write outcome).
_appointments: dict[str, dict] = {}
# idempotency key -> the result envelope of the FIRST write that carried it.
# Successful outcomes only: an error changed no state, so a retry of the
# same key after an error re-attempts the write.
_idempotency: dict[str, dict] = {}


def seed_slots() -> None:
    """Reset the calendar to the mock's fixed two-day availability.

    The WHOLE state resets: the availability list, the write ledger and
    the idempotency map — a reset that only re-seeded the slots would
    leave booked slots hidden (the ledger still marked them) and the
    dedupe map still replaying pre-reset writes."""
    _slots.clear()
    _appointments.clear()
    _idempotency.clear()
    _slots[PINNED_DAY] = [
        {"id": "s1", "start": f"{PINNED_DAY}T08:00", "duration_min": 30},
        {"id": "s2", "start": f"{PINNED_DAY}T09:00", "duration_min": 30},
        {"id": "s3", "start": f"{PINNED_DAY}T10:00", "duration_min": 30},
        {"id": "s4", "start": f"{PINNED_DAY}T11:00", "duration_min": 45},
        {"id": "s5", "start": f"{PINNED_DAY}T13:00", "duration_min": 30},
        {"id": "s6", "start": f"{PINNED_DAY}T14:00", "duration_min": 60},
    ]
    _slots["2026-12-02"] = [
        {"id": "s7", "start": "2026-12-02T09:30", "duration_min": 30},
        {"id": "s8", "start": "2026-12-02T14:00", "duration_min": 60},
    ]


def _error(code: str, message: str) -> dict:
    """The structured error envelope every refusal returns."""
    return {"status": "error", "error": {"code": code, "message": message}}


def _idempotency_key(ctx: Context) -> str | None:
    """The request's idempotency key, or None when the write carried none.

    The key arrives ONLY through the annotated context parameter — the SDK
    injects the request context into a tool whose signature carries
    ``ctx: Context``; a signature without it never sees the key.
    """
    meta = ctx.request_context.meta
    if not isinstance(meta, dict):
        return None
    key = meta.get("idempotency_key")
    return key if isinstance(key, str) and key else None


def _find_slot(slot_id: str) -> dict | None:
    for slots in _slots.values():
        for slot in slots:
            if slot["id"] == slot_id:
                return slot
    return None


def _slot_booked(slot_id: str) -> bool:
    return any(
        appointment["slot_id"] == slot_id and appointment["status"] == "booked"
        for appointment in _appointments.values()
    )


# --- the tools ---------------------------------------------------------------


@mcp.tool()
def list_slots(date: str) -> dict:
    """List the scheduler's open slots for a calendar date (YYYY-MM-DD)."""
    return {"date": date, "slots": [s for s in _slots.get(date, []) if not _slot_booked(s["id"])]}


@mcp.tool()
def book_slot(ctx: Context, slot_id: str, patient_name: str) -> dict:
    """Book an open slot for a patient. Requires an idempotency key in the
    request _meta; the same key replays the first booking without a second
    state change."""
    key = _idempotency_key(ctx)
    if key is None:
        return _error(
            "MISSING_IDEMPOTENCY_KEY",
            "book_slot is a write and requires meta.idempotency_key",
        )
    if key in _idempotency:
        return _idempotency[key]
    if _find_slot(slot_id) is None:
        return _error("UNKNOWN_SLOT", f"no slot {slot_id!r} in the calendar")
    if _slot_booked(slot_id):
        return _error("SLOT_ALREADY_BOOKED", f"slot {slot_id!r} is already booked")
    appointment_id = f"apt-{slot_id}"
    if appointment_id in _appointments:
        # The id derives from the slot, so re-booking a freed slot would
        # overwrite the cancelled record. The old record archives under a
        # suffixed key — the cancelled booking stays readable, the live
        # booking owns the canonical id.
        archived = appointment_id
        n = 1
        while f"{archived}#{n}" in _appointments:
            n += 1
        old_record = _appointments.pop(archived)
        # The record's own id moves with the key: get_appointment reads the
        # id off the record, so the archived row must answer its archive key.
        old_record["appointment_id"] = f"{archived}#{n}"
        _appointments[old_record["appointment_id"]] = old_record
    appointment = {
        "appointment_id": appointment_id,
        "slot_id": slot_id,
        "patient_name": patient_name,
        "status": "booked",
    }
    _appointments[appointment["appointment_id"]] = appointment
    result = {
        "status": "booked",
        "appointment_id": appointment["appointment_id"],
        "slot_id": slot_id,
        "patient_name": patient_name,
    }
    _idempotency[key] = result
    return result


@mcp.tool()
def cancel_slot(ctx: Context, appointment_id: str) -> dict:
    """Cancel a booked appointment. Requires an idempotency key in the
    request _meta; the same key replays the first cancellation."""
    key = _idempotency_key(ctx)
    if key is None:
        return _error(
            "MISSING_IDEMPOTENCY_KEY",
            "cancel_slot is a write and requires meta.idempotency_key",
        )
    if key in _idempotency:
        return _idempotency[key]
    appointment = _appointments.get(appointment_id)
    if appointment is None:
        return _error("UNKNOWN_APPOINTMENT", f"no appointment {appointment_id!r} on record")
    if appointment["status"] == "cancelled":
        return _error("ALREADY_CANCELLED", f"appointment {appointment_id!r} is already cancelled")
    appointment["status"] = "cancelled"
    result = {
        "status": "cancelled",
        "appointment_id": appointment_id,
        "slot_id": appointment["slot_id"],
    }
    _idempotency[key] = result
    return result


@mcp.tool()
def get_appointment(appointment_id: str) -> dict:
    """Read one appointment by id — the read-after-write step that settles
    an unknown write outcome."""
    appointment = _appointments.get(appointment_id)
    if appointment is None:
        return _error("UNKNOWN_APPOINTMENT", f"no appointment {appointment_id!r} on record")
    return dict(appointment)


# --- the ops door (transport-admin, NOT a tool) ------------------------------
#
# POST /reset: the deployment's own-network reset door (compose
# http://mock-scheduler:8090; a k8s venue exposes the Service only to a
# port-forward). It is registered as a plain custom_route — never an MCP
# tool, so the model cannot reach it — and it is UNAUTHENTICATED by
# design, which is why it must never be routed at the edge. The summary
# is computed from the reseeded state so the caller can assert the reset
# landed.


@mcp.custom_route("/reset", methods=["POST"])
async def reset_calendar(request: Request) -> JSONResponse:
    seed_slots()
    return JSONResponse({"date": PINNED_DAY, "slots": len(_slots[PINNED_DAY])})


def main() -> None:
    parser = argparse.ArgumentParser(description="scheduler mock MCP server")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8090)
    args = parser.parse_args()
    seed_slots()
    asyncio.run(mcp.run_streamable_http_async(host=args.host, port=args.port))


if __name__ == "__main__":
    main()
