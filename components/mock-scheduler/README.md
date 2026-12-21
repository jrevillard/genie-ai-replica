# mock-scheduler

The scheduler mock MCP server: an `MCPServer` (mcp SDK, Streamable HTTP)
serving four in-memory scheduling tools. It is the demo upstream the
agent-service consumes through its MCP tool source, and the venue where the
write tools exist whole while their catalog entries wait (the loader refuses
`requires_approval` entries until the approval/pause machinery ships).

## Run

```bash
pip install -r requirements.txt
python server.py --host 0.0.0.0 --port 8090   # these are the defaults
```

The MCP endpoint is `/mcp` (Streamable HTTP). Compose ships the service
(the `agent` profile, `AGENT_ENABLED` replica gate on Swarm) — the agent
consumes it through the `AGENT_MCP_SERVER_SCHEDULER_URL` env knob (default
empty: unset, the agent never dials it and the catalog's scheduler entries
cost themselves).

## The tools

| Tool | Kind | Arguments | Returns |
|---|---|---|---|
| `list_slots` | read | `date` (`YYYY-MM-DD`) | `{date, slots: [{id, start, duration_min}]}` — OPEN slots only (booked ones are hidden; a cancelled booking frees its slot), empty list on an unknown date |
| `book_slot` | write | `slot_id`, `patient_name` (+ `_meta.idempotency_key`) | `{status: "booked", appointment_id, slot_id, patient_name}` |
| `cancel_slot` | write | `appointment_id` (+ `_meta.idempotency_key`) | `{status: "cancelled", appointment_id, slot_id}` |
| `get_appointment` | read | `appointment_id` | `{appointment_id, slot_id, patient_name, status}` |

Every refusal is a structured envelope, never an exception at the tool
boundary: `{status: "error", error: {code, message}}`. Codes:
`UNKNOWN_SLOT`, `SLOT_ALREADY_BOOKED`, `UNKNOWN_APPOINTMENT`,
`ALREADY_CANCELLED`, `MISSING_IDEMPOTENCY_KEY`.

Appointment ids derive from the slot (`apt-<slot_id>`): one live booking
per slot, so the id is unique.

## The reset door (POST /reset)

A plain HTTP endpoint on the same server as `/mcp` — a **transport-admin
surface, never an MCP tool**: the tool catalog stays the only model door,
so the mock's calendar cannot be wiped by anything the model can call.

- **Route**: `POST /reset`, empty body. A GET is refused (405).
- **What it does**: calls the same `seed_slots()` the startup uses — the
  whole process state resets (slots, write ledger, idempotency map; the
  #2357 semantics).
- **What it answers**: `{"date": "2026-12-01", "slots": 6}` — the seeded
  summary of the pinned day, COMPUTED from the state the reset re-seeded,
  so a caller can assert the reset landed.
- **Authentication**: none, by design. It is an ops door for the
  deployment's own network, which is exactly why it must **never be
  routed at the edge** (no Ingress, no HTTPRoute, no compose host port).

```bash
curl -X POST http://localhost:8090/reset
# {"date":"2026-12-01","slots":6}
```

Reachability: compose serves it in-network at
`http://mock-scheduler:8090/reset` (the service publishes no host port).
On a Kubernetes venue the chart ships no mock-scheduler — the port-forward
targets whatever Service the operator deployed the mock with (the
acceptance campaign's venue carries it as a manual `mock-scheduler` Service
in the app namespace, outside the HelmRelease):
`kubectl port-forward -n <namespace> svc/<that-service> <local-port>:<service-port>`
then POST to `http://127.0.0.1:<local-port>/reset`. The agent pause
round-trip spec (`tests/e2e/chatbot/agent-pause-roundtrip.spec.js`)
consumes the door in its own `beforeAll` through the
`E2E_MOCK_SCHEDULER_URL` env var, so consecutive suite runs start from
the known calendar without a restart.

The reset is an out-of-band ops action, NOT synchronized with the tool
handlers: it belongs before traffic (at startup, or the spec's
`beforeAll` before the first turn). A write landing mid-reset — a
completed write whose key the reset then clears lets a retry re-attempt —
is outside the mock's stated usage, and the idempotency pin holds only
outside that window.

## The `_meta` idempotency contract

Every write tool requires an idempotency key riding the request's MCP
`_meta`. The key identifies the CALL (derived upstream from the turn + the
call — never from the run id, which a retry would not repeat), and the mock
honors it exactly:

- **The same key returns the same result without a second state change.**
  A retry whose arguments differ from the first call still gets the FIRST
  result back; the state moved once.
- **Only successful outcomes are remembered.** An error envelope changed no
  state, so a retry of the same key after an error re-attempts the write.
- **A write without a key is refused** (`MISSING_IDEMPOTENCY_KEY`), never
  guessed. A key that is not a non-empty string is as good as no key.

The arrival shape (mcp 2.x, verified against the SDK): the CLIENT sends
`session.call_tool(name, arguments, meta={"idempotency_key": ...})` — the
kwarg is `meta=`; the SERVER reads it ONLY through the annotated context
parameter of the tool (`ctx: Context`, then
`ctx.request_context.meta["idempotency_key"]`). The SDK injects the context
only when the signature carries the annotation, so the write tools' `ctx`
parameter is not decoration — without it the contract is unimplementable.

## State model

Three plain dicts, in memory, process-life, no TTL — a mock's honest
lifetime:

| Dict | Contents |
|---|---|
| `_slots` | date → the seeded open slots (`list_slots` reads it) |
| `_appointments` | appointment_id → the appointment record (the write ledger; `get_appointment` reads it) |
| `_idempotency` | key → the remembered result envelope (the dedupe map) |

Everything is lost on restart. There is no persistence, no eviction, no
clock: the seeded calendar is fixed two days (`2026-12-01` with six slots
`s1`–`s6`, `2026-12-02` with `s7`–`s8`) and is reset by `seed_slots()` —
on startup and by the test fixture between tests. The wide day one is
deliberate: a venue's calendar lives until a reset — the POST /reset door
(above) or a pod restart — and a consumer that books "the first open
slot" takes one slot per run — six keeps consecutive suite runs
order-independent no matter which of the two resets them.

## Tests

```bash
pip install -r requirements-test.txt   # runtime tree + pytest
pytest tests/ -q
```

Two tiers: DIRECT (the tool functions called with a constructed `Context`
carrying `ServerRequestContext(meta=...)` — the exact shape the SDK
injects) and WIRE (the server as a subprocess on a free port, driven with a
real `ClientSession`, including the end-to-end key pin: the same
`meta={"idempotency_key": ...}` sent twice returns the first booking). The
idempotency pins are the suite's mutation gate: drop the dedupe map and
they go red.
