# S6-plan-1 — the scheduler mock MCP server and McpToolSource — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`-` [ ]) syntax for tracking.

**Goal:** the scheduler mock MCP server (a compose service), `McpToolSource` (the catalog's MCP door), the `mcp` SDK adoption with its PRICED dependency move, and the two READ tools end-to-end in the registry — per ADR agentic-005 (§5 MCP consumption, §3 catalog, §8 write tools) and spec §11 S6-plan-1.

**Architecture:** the mock is a SEPARATE compose service (`components/mock-scheduler/`, `mcp` SDK `MCPServer` over Streamable HTTP); the agent-service consumes it through `McpToolSource`, the third `ToolSource` implementation. Discovery at startup, per-request registry as today. The write tools are BUILT in the mock but NOT catalog-declared yet: the loader refuses `requires_approval` entries and the pause path is plan-2 — the dark launch is the loader's existing honest contract, kept untouched.

**Tech Stack:** Python 3.11 (mcp 2.3.0, MCPServer 2.x API), compose, pytest.

**Spec:** `docs/superpowers/specs/2026-11-25-agentic-iteration-2-architecture-design.md` (§5.6 errand consumer, §11 S6, §13.2 the mock shape) + `docs/adr/agentic-005-tool-sources-and-mcp-consumption.md` (§3, §5, §7, §8) + `docs/adr/agentic-006-pipelines-and-pause-as-run-outcome.md` (§8 idempotency).

## Global Constraints

- **THE PRICED DEPENDENCY MOVE (verified live 2026-11-28, pre-proof):** the OTel line moves **1.27.0/0.48b0 → 1.45.2/0.66b2** in LOCKSTEP (12 packages), and `mcp==2.3.0` enters. The full S5 suite (1146 tests) PASSES on the moved line + mcp — proven in an isolated venv (the joint install + `pytest tests/ -q` green). The transitive tree `mcp` brings: `httpx2 2.16.2` (a SEPARATE distribution — verified coexisting with the tree's `httpx`), `jsonschema 4.26.0`, `mcp-types 2.3.0`, `python-multipart`, `sse-starlette 3.7.1`, `pyjwt[crypto]` → `cryptography`, `truststore`, `uvicorn`. **requirements.txt is FULLY PINNED** (its own header: "so the licence audit (V07a) covers EXACTLY what ships") — Task 1 regenerates the WHOLE file with `uv pip compile`, so every transitive lands pinned (the file's own documented procedure).
- **The mcp 2.x API (verified by the live smoke, NOT the v1 docs):** `from mcp.server.mcpserver import MCPServer` (FastMCP is GONE); `server.run_streamable_http_async(host=..., port=..., streamable_http_path='/mcp')`; client `from mcp.client.streamable_http import streamable_http_client` yielding a **2-tuple** `(read, write)`; `from mcp import ClientSession`; `await session.initialize()` then `list_tools()` / `call_tool(name, arguments)`.
- **READS ONLY in this plan.** The mock carries the write tools; the catalog declares ONLY `list_slots` and `get_appointment`. The loader's existing refusal of `requires_approval` entries is the contract plan-2 lights up — this plan does NOT touch it (no write without approval, ever).
- **Idempotency is the mock's own contract** (ADR-005 Decision §8): every write tool honors an idempotency key riding the MCP `_meta`; the key derives from the TURN + call (never the run id — a fresh uuid per run would land a retry's write twice). The read tools don't need it; the mock's write tools IMPLEMENT it now (they are built whole; their catalog entries just wait). The dedupe state is an in-memory dict, process-life, no TTL — a mock's honest lifetime, stated.
- **A tool absent from the catalog is neither listed nor dispatchable** (ADR-005 §3). An MCP catalog entry whose server URL knob is unset **COSTS THE ENTRY, not the service** — a loud ERROR naming the knob, the entry absent from the registry (the loader's own doctrine, tool_catalog.py: "EVERY per-entry defect costs the ENTRY, not the catalog"). NOT a startup refusal: the catalog file is mounted into EVERY agent-enabled venue (compose + ansible) — a hard refusal would 503 whole deployments that mount the shared catalog without the mock. The ansible-venue consequence is deliberate and named in Task 5.
- **New deployment knobs go into the `env` template and the config validator's coverage** (spec §11).
- **The compose change triggers `tests/compose-non-root/check-runtime.sh`** (the manual gate; run it in the compose-venue validation, not in CI).
- **ASYNC TESTS use the component idiom**: `def test_x():` + inner `async def _scenario():` + `asyncio.run(_scenario())` — NO pytest-asyncio.
- Every new test must be able to RED (each pin names the production change that flips it).

---

### Task 1: the priced dependency move

**Files:**
- Modify: `components/agent-service/requirements.txt` (the OTel line + mcp + the REGENERATED full pin set)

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

- [ ] **Step 2: regenerate the full pin set.** The file's own documented procedure (its header): `uv pip compile <top-level pins> --python-version 3.11` → the regenerated requirements.txt so EVERY transitive (httpx2, jsonschema, mcp-types, python-multipart, sse-starlette, pyjwt, cryptography, truststore, uvicorn, ...) lands pinned — the licence audit covers exactly what ships. uv.lock is NOT touched (it locks the test extra only; the runtime pins never reach it).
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
  - `book_slot(ctx: Context, slot_id: str, patient_name: str) -> {...status: "booked"}` — write. The annotated `ctx` carries the request's `_meta` (the idempotency key). Refuses an unknown or already-booked slot with a structured error envelope.
  - `cancel_slot(ctx: Context, appointment_id: str) -> {...status: "cancelled"}` — write (the same annotated-ctx rule).
  - `get_appointment(appointment_id: str) -> {appointment_id, slot_id, patient_name, status}` — read-after-write: settles an unknown write outcome (ADR-006 §8, the errand's `confirm` step reads after writing).
  - **`_meta.idempotency_key`**: the mock dedupes write calls by it — the SAME key returns the SAME result without a second state change. No key on a write = the mock REJECTS the call (a write without one is a contract violation — ADR-005 Decision §8 — refused, never guessed).
  - **The `_meta` ARRIVAL SHAPE (verified against the SDK source in the pricing venv, r2):** the CLIENT sends it as `session.call_tool(name, arguments, meta={"idempotency_key": ...})` — the kwarg is `meta=`, NOT `_meta=`; the SERVER receives it ONLY through an annotated context parameter — a write tool's signature carries `ctx: Context` and reads `ctx.request_context.meta["idempotency_key"]` (the SDK injects the context ONLY when annotated). A signature without `ctx` never sees the key: the idempotency contract is unimplementable without it (the r2 review's find).
- The server: `MCPServer("scheduler-mock")` + `run_streamable_http_async(host="0.0.0.0", port=8090)` inside a tiny `uvicorn`-served entrypoint (`server.py` main). The Dockerfile: python 3.11-slim, `pip install mcp==2.3.0` (uvicorn rides mcp's own transitive tree — the mock declares no other direct dep), non-root USER (the compose no-root contract — `tests/compose-non-root/check-runtime.sh` will inspect it).

- [ ] **Step 1: the failing tool tests** — the tools are called DIRECTLY with a constructed `Context` carrying `ServerRequestContext(meta={"idempotency_key": ...})` (the r2-verified injection shape): book→get round-trip; double-book refusal; cancel→get shows cancelled; **the idempotency pin** (same key, same result, ONE state change — the mutation: drop the dedupe dict, the pin goes red); **the no-key write rejection pin**. AND the wire-level key: Step 3's smoke drives `call_tool(..., meta={"idempotency_key": "k1"})` twice — the second call returns the FIRST booking (the end-to-end key pin).
- [ ] **Step 2: implement** the functions + registration + the entrypoint.
- [ ] **Step 3: the wire smoke** — the S6 pre-proof's smoke pattern (`s6_sdk_smoke.py` in the job tmp is the VERIFIED reference): serve on a free port, `streamable_http_client` + `ClientSession`, list the 4 tools, call `list_slots`, assert the payload. The fixture shape (no repo precedent exists — this DEFINES it): the port comes from a fixture that binds socket 0 and reads the picked port; the server runs as a SUBPROCESS (`sys.executable server.py --port <picked>`), readiness = a bounded poll on `/mcp`'s connection (max ~30 attempts × 0.2 s — the smoke's `asyncio.sleep` is NOT the shape), teardown = terminate + wait in a `finally`. The mock's OWN integration pin.
- [ ] **Step 4: commit** — `feat(mock-scheduler): the scheduler mock MCP server — reads, writes with _meta idempotency, read-after-write (S6 task 2)`

---

### Task 3: `McpToolSource` — the catalog's MCP door

**Files:**
- Create: `components/agent-service/capabilities/adapters/mcp.py` (the LEAF adapter — it imports `mcp`; the layer rules forbid a core module from importing an I/O library, so the SDK lives HERE, the `HttpxTransport` precedent)
- Modify: `components/agent-service/agent/sources.py` (the `McpToolSource` — consumes the adapter, imports NO mcp symbol; the `WebSearchToolSource`/`DocumentToolSource` sibling pattern)
- Modify: `components/agent-service/tool_catalog.py` (the server-scoped refusal relaxes: an entry naming a DECLARED mcp source with a discovered served tool is accepted; undeclared still refused — read the exact block first)
- Modify: `components/agent-service/app.py` (the discovery ordering: raw catalog → discovery → `served_names` → `load_catalog`)
- Modify: `components/agent-service/assembly.py` (the per-request assembly wires the declared sources; the MCP server URL knob read joins its fail-closed sibling reads — the knob reader lives HERE beside `build_web_search_port`, NOT in `noagent/config.py` which owns the numeric/flag family)
- Modify: `components/agent-service/tests/test_architecture.py` (the ratchet: `mcp` leaves `IO_LIBRARIES_NOT_YET_IMPORTED` — a library that enters the tree leaves the set; it is imported ONLY by the leaf adapter)
- Test: `components/agent-service/tests/test_mcp_tool_source.py`, `components/agent-service/tests/test_assembly_mcp_source.py`

**Interfaces:**
- Consumes: the `ToolSource` protocol — ONE method `tools(context, bearer)` (`sources.py`); the sibling builders' shape — `from_bundle(bundle, *, budgets)` with the operation budget riding the EXECUTOR closure (`sources.py`'s `WebSearchToolSource`/`DocumentToolSource` are the pattern; `build_tool_source_factory` calls every declared source's `build(bundle, budgets=...)` — a builder without `budgets` is a TypeError at the first per-request build).
- Produces:
  - `McpServerAdapter(server_name, url, timeout)` (leaf): `discover()` → the served tool map; `call(tool_name, arguments, timeout)` → the result dict, per-call session (`streamable_http_client` → `ClientSession` → `initialize` → `call_tool`) — the mock is in-process compose, a session per call is the KISS shape; errors map to the structured envelope the dispatcher carries (`CapabilityError`-shaped).
  - `McpToolSource.from_bundle(adapter_factory, bundle, *, budgets)` — the siblings' shape EXACTLY (`from_bundle(cls, port_factory, bundle, *, budgets)` — the factory positional FIRST, `build_tool_source_factory` pre-binds it via `partial(from_bundle, <factory>)` and calls `declared.build(bundle, budgets=...)`; a two-arg literal breaks the partial); the operation budget rides the executor closure (`budget.timeout_ms` bounds the wire call — ADR-005 §4).
  - **The discovery ordering** (the seam the plan must name): `_build_orchestrator` is SYNC and built lazily on the first request inside a running loop — `asyncio.run` there is a `RuntimeError`. The discovery runs ONCE in the app's LIFESPAN startup (async context), the discovered map lands in an app-state holder; the sync assembly reads the cache. An entry whose server URL is unset or whose server does not serve the tool **COSTS THE ENTRY** (a loud ERROR naming the knob/server/tool) — never a refusal, never a silent skip.
  - `requires_approval` entries: the loader refuses them upstream — they never reach this source through the real path (the invariant pin asserts the SOURCE-side refusal for the direct-construction path only, documenting that plan-2's pause machinery is the only thing that may light writes).

- [ ] **Step 1: the failing adapter tests** (against a scripted in-process `MCPServer` — the smoke's server shape as a fixture): discovery returns the served map; `call` round-trips; a server error maps to the structured envelope; the timeout bounds the call.
- [ ] **Step 2: the failing source tests**: `from_bundle` signature (the sibling shape); discovery filters to the catalog's declared tools (the mutation: drop the filter — register every discovered tool regardless — the pin goes red); an entry whose server is unset COSTS THE ENTRY (absent from the registry, the ERROR logged naming the knob); a tool the server does not carry costs the entry naming server+tool.
- [ ] **Step 3: implement** (adapter first, then the source, then the catalog relaxation: a server-scoped entry naming a DECLARED mcp source with a discovered served tool is ACCEPTED — the current refusal is unconditional and this task narrows it).
- [ ] **Step 4: the ordering + assembly + FULL-CHAIN DISPATCH test** — the lifespan discovery runs before the first `_build_orchestrator`; the registry carries `list_slots` with the knob set; the knob unset → `list_slots` ABSENT (the entry costed, the ERROR naming `AGENT_MCP_SERVER_SCHEDULER_URL`), the run answers on the remaining tools. The test drives the PRODUCTION path (the lifespan/cache holder), not a bare `asyncio.run`. AND THE DISPATCH CHAIN PIN (the S5 audit's slipped-dedent class: registration is not dispatch — a source whose executor never fires ships green through every registration pin): take `list_slots`'s (definition, executor) pair FROM THE PRODUCTION FACTORY's registry and INVOKE the executor against the Step-1 in-process server fixture — the real payload returns. The mutation: a source whose executor is a dead closure stays green without this pin (it stayed green through EVERY registration pin in the r2's own reading).
- [ ] **Step 5: the ratchet edit** — `mcp` out of `IO_LIBRARIES_NOT_YET_IMPORTED` into the leaf adapters' allowed set; the architecture suite green (and red-verified: re-import mcp in a core module → the rule fires).
- [ ] **Step 6: FULL suite green.**
- [ ] **Step 7: commit** — `feat(agent-service): McpToolSource — the leaf adapter, the priced source, the per-entry cost rule, the lifespan discovery (S6 task 3)`

---

### Task 4: the catalog's scheduler read entries

**Files:**
- Modify: the catalog file the deployment ships (`configs/agent/tool-catalog.yml` or its real name — READ `AGENT_TOOL_CATALOG_PATH`'s default and the loader's home first)
- Modify: `tests/config-validator/` coverage IF the catalog schema is validated there (read first)
- Test: the loader's existing suite gains the two entries' pins

**Interfaces:**
- Adds: `list_slots` (source: mcp, server: scheduler, risk: read, requires_approval: false, egress: internal, scopes: [], budget: the operation budget shape) and `get_appointment` (same, read-after-write's read). The write tools are NOT here — plan-2.

- [ ] **Step 1: the loader pins** — the two entries load THROUGH the ordering Task 3 landed (discovery feeds `served_names`, then `load_catalog` accepts the server-scoped entries naming the declared source); a duplicate exposed name still refuses (the existing contract, unchanged). The write/approval refusal stays UNTOUCHED (its pins green, unmodified — plan-2 lights it).
- [ ] **Step 2: commit** — `feat(catalog): the scheduler mock's read entries (S6 task 4)`

---

### Task 5: compose + the runtime gate

**Files:**
- Modify: `docker-compose.yaml` (the `mock-scheduler` service: build from `components/mock-scheduler/`, internal port 8090, no host port, `[agent]`-tier profile, the agent-service's `AGENT_MCP_SERVER_SCHEDULER_URL=http://mock-scheduler:8090/mcp` env)
- Modify: the `env` template (the new knob, unset default: `AGENT_MCP_SERVER_SCHEDULER_URL=${AGENT_MCP_SERVER_SCHEDULER_URL:-}`)
- Modify: `deploy/ansible/templates/env.j2` + `deploy/ansible/group_vars/all.yml` (the knob renders on the ansible venue TOO — unset default; the validator's coverage pattern asserts the channels TOGETHER. The ansible venue does NOT run the mock: with the knob unset the scheduler entries COST THEMSELVES per Task 3's rule — the deployment serves without them, the ERROR names the knob for the operator who wants them)
- Test: `tests/config-validator/__tests__/agent-service.test.js` (the knob's coverage: compose + env template + env.j2 + group_vars — the four channels), `tests/compose-non-root/check-runtime.sh` (the MANUAL gate — compose venue validation, not CI)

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
7. The plan-2 boundary, STRUCTURAL (the comment-grep trap: the S5 pipelines docstring legitimately names the pause pair — grep comments and you false-fail): `EventKind` carries NO pause member (`grep -i pause components/agent-service/agent/events.py` → nothing), `RunRequestBody` carries NO `resume`/`pause` field (`grep -iE "resume|pause" components/agent-service/app.py` → nothing), the catalog carries NO `requires_approval: true` entry, and the loader's write-refusal contract is UNTOUCHED (its own pins green, unmodified).
8. The P3 tool-calling matrix (ADR-005 Consequences: "more registered tools may degrade tool-calling... measured by a probe before the first external tool ships"): five tools registered (2 document + 1 web + 2 scheduler reads) — the matrix runs against the venue per the v06 recipe, or the deferral is RECORDED in the MR description with the reason (the run-or-defer-with-reason pattern).

## Handoff notes for the workers

- Read EVERY file you touch first — the line references here are from the S5 tip (13a6e0dc6) and drift as tasks land.
- The plan's verified facts (the lockstep set, the 2.x API, the smoke shape) are EVIDENCE, not suggestions — where the real code disagrees, the real code wins and the test fixtures adapt; the pinned assertions never adapt.
- The dependency move is Task 1 and NOTHING else may run before it lands (every later task imports mcp).
- No story references in comments; no dead code; existing comments are payload.
- The mock is a SOVEREIGN component: its requirements pin mcp + uvicorn only — the agent-service's heavier tree never leaks into the mock's image.
