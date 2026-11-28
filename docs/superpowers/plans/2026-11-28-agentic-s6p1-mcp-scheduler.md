# S6-plan-1 — the scheduler mock MCP server and McpToolSource — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`-` [ ]) syntax for tracking.

**Goal:** the scheduler mock MCP server (a compose service), `McpToolSource` (the catalog's MCP door), the `mcp` SDK adoption with its PRICED dependency move, and the two READ tools end-to-end in the registry — per ADR agentic-005 (§5 MCP consumption, §3 catalog, §8 write tools) and spec §11 S6-plan-1.

**Architecture:** the mock is a SEPARATE compose service (`components/mock-scheduler/`, `mcp` SDK `MCPServer` over Streamable HTTP); the agent-service consumes it through `McpToolSource`, the third `ToolSource` implementation. Discovery at startup, per-request registry as today. The write tools are BUILT in the mock but NOT catalog-declared yet: the loader refuses `requires_approval` entries and the pause path is plan-2 — the dark launch is the loader's existing honest contract, kept untouched.

**Tech Stack:** Python 3.11 (mcp 2.3.0, MCPServer 2.x API), compose, pytest.

**Spec:** `docs/superpowers/specs/2026-11-25-agentic-iteration-2-architecture-design.md` (§5.6 errand consumer, §11 S6, §13.2 the mock shape) + `docs/adr/agentic-005-tool-sources-and-mcp-consumption.md` (§3, §5, §7, §8) + `docs/adr/agentic-006-pipelines-and-pause-as-run-outcome.md` (§8 idempotency).

## Global Constraints

- **THE PRICED DEPENDENCY MOVE (verified live 2026-11-28, pre-proof):** the OTel line moves **1.27.0/0.48b0 → 1.45.2/0.66b2** in LOCKSTEP (12 packages), and `mcp==2.3.0` enters. The full S5 suite (1146 tests) PASSES on the moved line + mcp — proven in an isolated venv (the joint install + `pytest tests/ -q` green). The transitive tree `mcp` brings: `httpx2 2.16.2` (a SEPARATE distribution — no clobber with the tree's `httpx`), `jsonschema 4.26.0`, `mcp-types 2.3.0`, `python-multipart`, `sse-starlette 3.7.1`, `pyjwt[crypto]` → `cryptography`, `truststore`, `uvicorn`. The plan pins DIRECT deps only; the transitives ride the resolver.
- **The mcp 2.x API (verified by the live smoke, NOT the v1 docs):** `from mcp.server.mcpserver import MCPServer` (FastMCP is GONE); `server.run_streamable_http_async(host=..., port=..., streamable_http_path='/mcp')`; client `from mcp.client.streamable_http import streamable_http_client` yielding a **2-tuple** `(read, write)`; `from mcp import ClientSession`; `await session.initialize()` then `list_tools()` / `call_tool(name, arguments)`.
- **READS ONLY in this plan.** The mock carries the write tools; the catalog declares ONLY `list_slots` and `get_appointment`. The loader's existing refusal of `requires_approval` entries is the contract plan-2 lights up — this plan does NOT touch it (no write without approval, ever).
- **Idempotency is the mock's own contract** (ADR-006 §8): every write tool honors an idempotency key riding the MCP `_meta`; the key derives from the TURN + call. The read tools don't need it; the mock's write tools IMPLEMENT it now (they are built whole; their catalog entries just wait).
- **A tool absent from the catalog is neither listed nor dispatchable** (ADR-005 §3). An MCP catalog entry whose server URL knob is unset is a STARTUP refusal naming the knob (the web pair's precedent).
- **New deployment knobs go into the `env` template and the config validator's coverage** (spec §11).
- **The compose change triggers `tests/compose-non-root/check-runtime.sh`** (the manual gate; run it in the compose-venue validation, not in CI).
- **ASYNC TESTS use the component idiom**: `def test_x():` + inner `async def _scenario():` + `asyncio.run(_scenario())` — NO pytest-asyncio.
- Every new test must be able to RED (each pin names the production change that flips it).

---

### Task 1: the priced dependency move

**Files:**
- Modify: `components/agent-service/requirements.txt` (the OTel line + mcp)
- Modify: `components/agent-service/uv.lock` (re-locked after the pins move)

**Interfaces:**
- Produces: an agent-service environment where `import mcp` works, the OTel line is 1.45.2/0.66b2, and the FULL suite is green (proven: 1146 passed on exactly this set — the joint install is the evidence).

- [ ] **Step 1: move the pins.** In `requirements.txt`: the 12 `opentelemetry-*` lines → `1.45.2` (api, exporter-otlp-proto-common, exporter-otlp-proto-http, proto, sdk) / `0.66b2` (instrumentation, instrumentation-asgi, instrumentation-fastapi, instrumentation-httpx, instrumentation-requests, semantic-conventions, util-http). Append the mcp block (the DIRECT deps of the door this plan builds):

```
# --- S6-plan-1: the MCP door (ADR agentic-005 §5) ------------------------
# mcp 2.3.0 (MIT) — the client over Streamable HTTP (protocol 2026-07-28).
# Its transitive tree was PRICED before adoption (ADR agentic-005 §5's rule):
# opentelemetry-api moves 1.27.0 -> 1.45.2 (this file's line above moves in
# lockstep — proven jointly green), and httpx2/jsonschema/mcp-types/
# python-multipart/sse-starlette/pyjwt[crypto] enter the tree. httpx2 is a
# SEPARATE distribution: the tree's httpx stays.
mcp==2.3.0
```

(Adapt the comment to the file's existing voice — read its header first. The pin discipline follows the file's own.)

- [ ] **Step 2: re-lock.** `uv lock` (or the file's documented lock command) from `components/agent-service/`.
- [ ] **Step 3: the joint proof.** Fresh venv: install `requirements.txt` + `requirements-test.txt`, run `pytest tests/ -q` — **green at the moved line** (the pre-proof already showed 1146; the committed tree must reproduce it).
- [ ] **Step 4: commit** — `build(agent-service): the priced mcp adoption — the otel line moves 1.27.0/0.48b0 -> 1.45.2/0.66b2 in lockstep, mcp 2.3.0 enters (S6 task 1)`

---

### Task 2: the scheduler mock MCP server

**Files:**
- Create: `components/mock-scheduler/server.py` (the whole service), `components/mock-scheduler/requirements.txt`, `components/mock-scheduler/Dockerfile`, `components/mock-scheduler/README.md` (the contract: tools, `_meta` idempotency, state model)
- Test: `components/mock-scheduler/tests/test_scheduler_tools.py`

**Interfaces:**
- Produces (the contract the catalog, the errand pipeline and plan-2's pause consume):
  - `list_slots(date: str) -> {slots: [{id, start, duration_min}]}` — read. One `in-memory` dict keyed by date.
  - `book_slot(slot_id: str, patient_name: str) -> {appointment_id, slot_id, patient_name, status: "booked"}` — write. Refuses an unknown or already-booked slot with a structured error envelope.
  - `cancel_slot(appointment_id: str) -> {appointment_id, status: "cancelled"}` — write.
  - `get_appointment(appointment_id: str) -> {appointment_id, slot_id, patient_name, status}` — read-after-write: settles an unknown write outcome (ADR-006 §8, the errand's `confirm` step reads after writing).
  - **`_meta.idempotency_key`**: the mock dedupes write calls by it — the SAME key returns the SAME result without a second state change. No key on a write = the mock REJECTS the call (the key is not optional for writes — ADR-006 §8: "Every write call carries an idempotency key"; a write without one is a contract violation, refused, never guessed).
- The server: `MCPServer("scheduler-mock")` + `run_streamable_http_async(host="0.0.0.0", port=8090)` inside a tiny `uvicorn`-served entrypoint (`server.py` main). The Dockerfile: python 3.11-slim, `pip install mcp==2.3.0` (the mock needs ONLY mcp + uvicorn), non-root USER (the compose no-root contract — `tests/compose-non-root/check-runtime.sh` will inspect it).

- [ ] **Step 1: the failing tool tests** — the mock's tools are PLAIN FUNCTIONS first (registered with `server.add_tool`), so the tests call the functions directly: book→get round-trip; double-book refusal; cancel→get shows cancelled; **the idempotency pin** (same `_meta` key, same result, ONE state change — the mutation check: drop the dedupe dict, the pin goes red); **the no-key write rejection pin**.
- [ ] **Step 2: implement** the functions + registration + the entrypoint.
- [ ] **Step 3: the wire smoke** — the S6 pre-proof's smoke pattern (`s6_sdk_smoke.py` in the job tmp is the reference): serve on a free port, `streamable_http_client` + `ClientSession`, list the 4 tools, call `list_slots`, assert the payload. A pytest that spawns the server as a subprocess (port from a fixture) and drives the real wire — the mock's OWN integration pin.
- [ ] **Step 4: commit** — `feat(mock-scheduler): the scheduler mock MCP server — reads, writes with _meta idempotency, read-after-write (S6 task 2)`

---

### Task 3: `McpToolSource` — the catalog's MCP door

**Files:**
- Modify: `components/agent-service/agent/sources.py` (the `ToolSource` implementations' home — read its current shape first; `WebSearchToolSource` is the sibling pattern)
- Modify: `components/agent-service/assembly.py` (the per-request assembly wires the declared sources — the MCP server URL knobs join the fail-closed reads)
- Modify: `components/agent-service/noagent/config.py` (the knob reader: the MCP servers map)
- Test: `components/agent-service/tests/test_mcp_tool_source.py`, `components/agent-service/tests/test_assembly_mcp_source.py`

**Interfaces:**
- Consumes: the `ToolSource` protocol (`sources.py` — `(ToolDefinition, executor)` pairs for a caller context + bearer); the catalog entries (`tool_catalog.py`: `source`, `server`, `tool`, `risk`, `requires_approval`, `scopes`, budget).
- Produces:
  - `McpToolSource(servers: dict[str, McpServerEndpoint], catalog_entries)` where `McpServerEndpoint` = name + url + timeout. Startup DISCOVERY: for each catalog MCP entry whose server has a URL, `list_tools` is called ONCE at assembly (the ADR: "MCP tools are discovered at startup"); a tool the server does not carry = a startup refusal naming server+tool; a catalog entry whose server URL is unset = a startup refusal naming the knob (never silently skipped).
  - The executor: per-call session (`streamable_http_client` → `ClientSession` → `initialize` → `call_tool`) — the mock is in-process compose, a session per call is the KISS shape (no pool machinery); `call_tool` errors map to the structured error envelope the dispatcher already carries (`CapabilityError`-shaped, the port's declared error surface).
  - `requires_approval` entries: NOT registered by this source in this plan — the loader refuses them upstream; the source never sees one (the invariant pins in the test: an entry with requires_approval reaching the source raises, because plan-2's pause path is the only thing that may light it).
- The knobs: `AGENT_MCP_SERVER_SCHEDULER_URL` (one per catalog MCP server name; fail-closed: absent URL + catalog entry naming that server = startup refusal naming the knob).

- [ ] **Step 1: the failing source tests** (against a scripted in-process `MCPServer` — the smoke's server shape as a fixture): discovery filters to the catalog's tools; an uncarried tool refuses at startup; an unset server URL refuses naming the knob; the executor's call_tool round-trip; a server error maps to the structured envelope; the requires_approval entry raises at the source.
- [ ] **Step 2: implement.**
- [ ] **Step 3: the assembly test** — the catalog with a scheduler entry + the URL knob set → the registry carries `list_slots`; the knob unset → the assembly refuses naming `AGENT_MCP_SERVER_SCHEDULER_URL`.
- [ ] **Step 4: mutation check** — drop the discovery filter (register every discovered tool regardless of catalog): the filter pin goes red. Revert.
- [ ] **Step 5: FULL suite green.**
- [ ] **Step 6: commit** — `feat(agent-service): McpToolSource — startup discovery, catalog filter, the fail-closed server knobs (S6 task 3)`

---

### Task 4: the catalog's scheduler read entries

**Files:**
- Modify: the catalog file the deployment ships (`configs/agent/tool-catalog.yml` or its real name — READ `AGENT_TOOL_CATALOG_PATH`'s default and the loader's home first)
- Modify: `tests/config-validator/` coverage IF the catalog schema is validated there (read first)
- Test: the loader's existing suite gains the two entries' pins

**Interfaces:**
- Adds: `list_slots` (source: mcp, server: scheduler, risk: read, requires_approval: false, egress: internal, scopes: [], budget: the operation budget shape) and `get_appointment` (same, read-after-write's read). The write tools are NOT here — plan-2.

- [ ] **Step 1: the loader pins** — the two entries load; a duplicate exposed name still refuses (the existing contract, unchanged).
- [ ] **Step 2: commit** — `feat(catalog): the scheduler mock's read entries (S6 task 4)`

---

### Task 5: compose + the runtime gate

**Files:**
- Modify: `docker-compose.yaml` (the `mock-scheduler` service: build from `components/mock-scheduler/`, internal port 8090, no host port, the agent-service's `AGENT_MCP_SERVER_SCHEDULER_URL=http://mock-scheduler:8090/mcp` env)
- Modify: the `env` template (the new knob, unset default — the knob is deployment intent, the pair's rule does NOT apply here: one knob, one server)
- Test: `tests/compose-non-root/check-runtime.sh` (the MANUAL gate — compose venue validation, not CI)

- [ ] **Step 1: the compose service** — follow the repo's compose conventions (profiles? The mock serves the agentic tier: decide BY the file's existing agent-service shape — same profile as agent-service, never a host port).
- [ ] **Step 2: the env template** — `AGENT_MCP_SERVER_SCHEDULER_URL` documented, unset default (compose states it: `AGENT_MCP_SERVER_SCHEDULER_URL=${AGENT_MCP_SERVER_SCHEDULER_URL:-}`).
- [ ] **Step 3: the config validator** — the knob's coverage entry (the validator's suite green).
- [ ] **Step 4: check-runtime.sh** — on a converged local compose stack (the manual gate's own procedure; the no-root contract on the new image).
- [ ] **Step 5: commit** — `feat(compose): the mock-scheduler service + the agent-service MCP knob (S6 task 5)`

---

## The gate (§10.3 tool sources + the slice's own, at the END)

1. `cd components/agent-service && pytest tests/ -q` — the FULL suite green at the MOVED dependency line.
2. `cd components/mock-scheduler && pytest tests/ -q` — the mock's suite green (tools + wire smoke).
3. `ruff check` on both components; format clean.
4. The mutation checks of Tasks 2/3 red-confirmed.
5. `npm run test` (config-validator) if Task 5 touched its coverage.
6. check-runtime.sh on a converged compose stack (the manual gate — recorded in the MR description, run or explicitly deferred to the venue session with the reason).
7. The plan-2 boundary: `grep -rn "pause_requested\|run_paused\|resume" components/agent-service/` over NON-test code returns NOTHING; the catalog carries NO `requires_approval: true` entry; the loader's write-refusal contract is UNTOUCHED (its own pins green, unmodified).

## Handoff notes for the workers

- Read EVERY file you touch first — the line references here are from the S5 tip (13a6e0dc6) and drift as tasks land.
- The plan's verified facts (the lockstep set, the 2.x API, the smoke shape) are EVIDENCE, not suggestions — where the real code disagrees, the real code wins and the test fixtures adapt; the pinned assertions never adapt.
- The dependency move is Task 1 and NOTHING else may run before it lands (every later task imports mcp).
- No story references in comments; no dead code; existing comments are payload.
- The mock is a SOVEREIGN component: its requirements pin mcp + uvicorn only — the agent-service's heavier tree never leaks into the mock's image.
