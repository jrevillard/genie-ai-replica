# Issue #2408 — the pause state moves to the agent store Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ADR-017 D3 (slice 8): the signed pause continuation stops riding the
`pause_requested` event and the BFF's `queries` doc; it is stored — encrypted at
rest — in the agent's own run store keyed by `pause_id`; the resume takes
`{pause_id, decisions}`; single-use and expiry are enforced once, atomically, by
the agent on one clock; the BFF keeps only the display projection and the
session-authenticated client door.

**Architecture:** New core port `agent/pause_store.py` (`PauseStore` Protocol +
`PauseRecord`), leaf adapter `capabilities/adapters/arangodb/pause.py`
(`ArangoPauseStore` over the `agentPauses` collection, Fernet at-rest encryption
keyed from `AGENT_PAUSE_SECRET`), wired by the assembly like the lane/memory
stores. The orchestrator mints → saves → emits (blob-free); the pre-stream
resume gate loads → validates → consumes atomically and hands the validated
`ResumedSegment` to the run (the in-run re-validation and the `resume_refused`
seam marker die with the BFF gate they served). The BFF stores display fields
only, relays the agent's 404/409/410 refusals verbatim, and loses
`recordAgentPauseDecision`/`revertAgentPauseDecision` entirely.

**Tech Stack:** Python 3.11 / FastAPI / pydantic / python-arango /
`cryptography.fernet` (already pinned in the image at 50.0.2); Node CommonJS
BFF (Jest).

**Spec:** `docs/adr/agentic-017-data-ownership-and-autonomy.md` (D3, D3b),
`docs/adr/agentic-018-agentic-platform-target.md` (T9 pause row, build order
step 7), issue #2408 + its scope comment.

## Global Constraints

- Wire answers the clients already pin are PRESERVED verbatim: 409 body
  `{error: 'PAUSE_ALREADY_DECIDED', message: 'this pause was already decided —
  single use'}`; 410 `{error: 'PAUSE_EXPIRED', message: 'the pause expired — its
  minted lifetime was N seconds'}`; 422 `{error: 'resume_refused', message}`;
  the decision endpoint path/body shape (`POST
  /:queryId/agent-pause/:pauseId/decision`, body `{decision: {call_index,
  approve?, chosen_option?}}`). Frontend and mobile are UNCHANGED consumers.
- No new environment knobs. `AGENT_PAUSE_TTL` (lifetime, default 86400) and
  `AGENT_PAUSE_SECRET` (at-rest key, no default — dark until set) keep their
  names and postures. No parity-manifest rows (no new env surface).
- Architecture layers (`tests/test_architecture.py`): the port lives in the
  core (`agent/`), the adapter in the leaf layer
  (`capabilities/adapters/arangodb/`); the adapter imports only its port, its
  technology directory and the declared `http/` seam; every `aql.execute`
  passes its bind dict BY KEYWORD; every driver call runs off the event loop
  (`asyncio.to_thread`).
- The agent never creates schema: the collection is demanded at build
  (`require_provisioned`, the lane/memory posture) and provisioned by the
  migrate tier via `scripts/run-store/manifest.json`.
- Header on every new `.py` file: ITU copyright + Apache-2.0 SPDX (see
  `components/agent-service/agent/pause.py`).
- Fail-closed everywhere the slice keeps the dark path: unset
  `AGENT_PAUSE_SECRET` keeps mint AND resume refused; a store write failure at
  mint refuses the pause (no announced pause nobody can resume); a store
  failure at resume answers 503 `pause_store_unavailable`, never a 4xx.
- Expiry is evaluated ONCE, by the agent, on the agent's clock, against the
  STORE record's `minted_at`/`lifetime_s`. No second clock anywhere.
- Shared artifacts (code, comments, commits, MR) in English.
- Test commands: `python -m pytest tests/ -q` from
  `components/agent-service/`; `npm test` from `components/gov-chat-backend/`.

## Review Focus

- **A second decision racing the first** — two concurrent POSTs on one pause
  must yield exactly one consumption; the loser answers 409, never a doubled
  tool write. Pinned in Task 4 (conditional consume, unique `consumed` flip).
- **A resume after the record was swept** — an expired-past-grace pause answers
  404 (not-found), a live-but-expired one 410; the boundary is the record's
  `expires_at`, and only the sweep may cross it. Pinned in Task 4.
- **The blob never travels again** — no `continuation` key on
  `pause_requested`, no `continuation` field on the resumed run body, no BFF
  persistence of it; legacy docs' persisted blobs stay stripped from every
  client-facing carrier. Pinned in Tasks 3/5/8/9 (wire contract + sweeps).
- **At-rest confidentiality** — the stored record carries the pending write's
  arguments; the Fernet token is what sits in the collection, and an unset
  secret keeps the whole path dark. Pinned in Task 2.
- **Pre-stream refusals leave nothing consumed** — a refused validation (bad
  decisions, foreign user, wrong plan) consumes nothing; only a fully validated
  resume consumes. Pinned in Task 5.

---

### Task 1: The pause store port (core)

**Files:**
- Create: `components/agent-service/agent/pause_store.py`
- Test: `components/agent-service/tests/test_agent_pause_store.py`

**Interfaces:**
- Consumes: nothing (pure port).
- Produces: `PauseRecord` (frozen dataclass: `pause_id: str`, `blob: str`,
  `nonce: str`, `user_binding: str`, `minted_at: float`, `lifetime_s: int`,
  `expires_at: float`), `PauseStore` Protocol (`require_provisioned() -> None`,
  `async save(record) -> None`, `async load(pause_id) -> PauseRecord | None`,
  `async consume(pause_id, nonce) -> bool`, `async sweep(now) -> None`),
  `PauseUnavailable(RuntimeError)`, `PauseCorrupt(RuntimeError)`. The adapter
  implements it; the orchestrator consumes it (Task 5).

- [ ] **Step 1: Write the failing tests**

```python
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pause store port's contract: what the core may assume from ANY
implementation (the store adapter proves them, the fakes inherit them)."""

import pytest

from agent.pause_store import PauseCorrupt, PauseRecord, PauseStore, PauseUnavailable

RECORD = PauseRecord(
    pause_id="a" * 32,
    blob='{"version":1}',
    nonce="n" * 32,
    user_binding="https://id.example/realms/genie#user-1",
    minted_at=1000.0,
    lifetime_s=3600,
    expires_atactual=1000.0 + 3600 + 3600,
)


class FakePauseStore:
    """The in-memory double the core tests drive (the adapter's own suite
    proves the real one against a fake db)."""

    def __init__(self):
        self._records = {}

    def require_provisioned(self):
        return None

    async def save(self, record):
        self._records[record.pause_id] = record

    async def load(self, pause_id):
        return self._records.get(pause_id)

    async def consume(self, pause_id, nonce):
        record = self._records.get(pause_id)
        if record is None or record.consumed or record.nonce != nonce:
            return False
        self._records[pause_id] = replace(record, consumed=True)
        return True

    async def sweep(self, now):
        for pause_id in [p for p, r in self._records.items() if r.expires_at < now]:
            del self._records[pause_id]
```

(The `PauseRecord` above needs the `consumed` field — see Step 3: the record
carries `consumed: bool = False` and `consumed_at: float | None = None`; the
port's `consume` flips it, the adapter persists the flip. Fix the fixture
accordingly — `expires_at` not `expires_atactual`.)

The assertions, one test each:
- `consume` on a live record with the right nonce returns `True` and flips
  `consumed`; a SECOND `consume` returns `False` (single-use, in-memory).
- `consume` with a foreign nonce returns `False` and consumes nothing.
- `load` of an unknown id returns `None`.
- `sweep(now)` removes only records with `expires_at < now`.
- `PauseUnavailable` and `PauseCorrupt` are `RuntimeError` subclasses the
  surface can classify.
- `PauseStore` is a runtime-checkable Protocol the fake satisfies.

- [ ] **Step 2: Run to verify they fail**

Run: `cd components/agent-service && python -m pytest tests/test_agent_pause_store.py -q`
Expected: FAIL — `agent.pause_store` does not exist.

- [ ] **Step 3: Write the port**

```python
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pause store's port (ADR agentic-017 D3): the paused segment's
continuation lives in the agent's own run store, keyed by pause_id.

The CORE decides through this port and never reaches a store client; the
leaf adapter (``capabilities/adapters/arangodb/pause.py``) implements it.
The record's ``blob`` is opaque to the port — the serialized continuation
the core handed over, whatever at-rest form the adapter keeps. Single-use
is ``consume``'s conditional flip keyed by the mint nonce: the caller that
loses the race reads ``False``. ``expires_at`` is the record's own
lifecycle bound (the pause lifetime plus the adapter's bounded grace);
``sweep`` erases the records past it — no reaper, the call rides the mint.
"""

from dataclasses import dataclass, replace
from typing import Protocol, runtime_checkable


@dataclass(frozen=True)
class PauseRecord:
    """One stored pause: the encrypted-at-rest continuation's envelope.

    ``user_binding`` is minted from the validated bearer's ``iss#sub``
    composite (ADR-017 D3) — never a body assertion. ``nonce`` is the mint
    nonce the continuation's idempotency keys derive from; the consume is
    keyed by it. ``expires_at`` is ``minted_at + lifetime_s`` plus the
    adapter's bounded grace: past it the record is erasable, and a resume
    that arrives before it is judged expired on the record's own numbers.
    """

    pause_id: str
    blob: str
    nonce: str
    user_binding: str
    minted_at: float
    lifetime_s: int
    expires_at: float
    consumed: bool = False
    consumed_at: float | None = None


class PauseUnavailable(RuntimeError):
    """The store did not answer: an outage, never a refused pause. The run
    surface maps it to the honest 503, never to a 4xx that would read as a
    consumed or expired pause."""


class PauseCorrupt(RuntimeError):
    """The stored blob did not decrypt (or would not parse): a tampered or
    corrupt record, refused like any invalid payload — never a crash."""


@runtime_checkable
class PauseStore(Protocol):
    """The one owner of the pause state (ADR-017 D3): save at mint, load at
    resume, consume once, sweep past grace."""

    def require_provisioned(self) -> None: ...

    async def save(self, record: PauseRecord) -> None: ...

    async def load(self, pause_id: str) -> PauseRecord | None: ...

    async def consume(self, pause_id: str, nonce: str) -> bool: ...

    async def sweep(self, now: float) -> None: ...


__all__ = [
    "PauseCorrupt",
    "PauseRecord",
    "PauseUnavailable",
    "PauseStore",
]
```

(`replace` import only if used by the docstring example — drop if unused.)

- [ ] **Step 4: Run to verify they pass**

Run: `cd components/agent-service && python -m pytest tests/test_agent_pause_store.py -q`
Expected: PASS.

- [ ] **Step 5: Architecture layer check**

Run: `cd components/agent-service && python -m pytest tests/test_architecture.py -q`
Expected: PASS — the new core module classifies without a manual row (prefix
patterns); if the classifier needs one, add `agent/pause_store` to the CORE set
following the file's own list.

- [ ] **Step 6: Commit**

```bash
git add components/agent-service/agent/pause_store.py components/agent-service/tests/test_agent_pause_store.py
git commit -m "feat(agent): the pause store port (ADR-017 D3, #2408)"
```

### Task 2: The store adapter (leaf) — `agentPauses`, Fernet at rest

**Files:**
- Create: `components/agent-service/capabilities/adapters/arangodb/pause.py`
- Modify: `components/gov-chat-backend/scripts/run-store/manifest.json`
  (collection row — the provisioning half of this task)
- Test: `components/agent-service/tests/test_adapters_pause.py`

**Interfaces:**
- Consumes: `agent.pause_store` (Task 1). The db handle shape of
  `capabilities/adapters/arangodb/lane.py` (same factory, same
  `aql.execute(query=..., bind_vars=...)` keyword discipline).
- Produces: `ArangoPauseStore(db, *, secret: str, grace_s: int = 3600,
  now: Callable[[], float] = time.time)` implementing `PauseStore`. Collection
  `agentPauses`, doc `_key = pause_id`, fields `nonce`, `user_binding`,
  `blob` (the Fernet token), `minted_at`, `lifetime_s`, `expires_at`,
  `consumed`, `consumed_at`.

- [ ] **Step 1: Write the failing tests** (fake db following
  `tests/test_adapters_memory.py`'s double; the fake records AQL calls so the
  keyword-bind discipline is assertable)

Cover, one test each:
- `require_provisioned` passes when the collection exists, raises
  `ValueError` naming the migrate tier when it does not (the lane's texts).
- `save` inserts a doc whose `blob` is a Fernet token (decryptable with the
  same secret back to the handed-over JSON) and whose `nonce`/`user_binding`/
  `minted_at`/`lifetime_s`/`expires_at` match the record; `expires_at` =
  `minted_at + lifetime_s + grace_s`.
- `save` sweeps past-grace records first: a record with `expires_at < now`
  inserted before the save is gone after it.
- `load` returns a record whose `blob` decrypts to the original JSON; an
  unknown id answers `None`.
- `load` of a doc whose `blob` is not a valid token (tampered) raises
  `PauseCorrupt`.
- `consume` with the right nonce on an unconsumed record returns `True` and
  persists `consumed: true` + `consumed_at`; a second `consume` (same nonce)
  returns `False`; a foreign nonce returns `False`.
- `sweep` removes only `expires_at < now` rows.
- Every driver call went through `aql.execute(query=..., bind_vars=...)` —
  keyword binds (the house guard `test_aql_call_shapes.py` also scans this).
- An empty `secret` makes `save`/`load`/`consume` raise (the dark path stays
  dark even if a caller skips the orchestrator's own check).
- A driver failure classifies `PauseUnavailable` (the fake db raises).

- [ ] **Step 2: Run to verify they fail**

Run: `cd components/agent-service && python -m pytest tests/test_adapters_pause.py -q`
Expected: FAIL — module missing.

- [ ] **Step 3: Write the adapter**

Follow `capabilities/adapters/arangodb/lane.py` structurally: module docstring
naming the system + contract, `asyncio.to_thread` off the loop, keyword bind
dicts, `require_provisioned` with the migrate-tier naming. Key pieces:

```python
_FERNET_KEY = lambda secret: base64.urlsafe_b64encode(hashlib.sha256(secret.encode("utf-8")).digest())

class ArangoPauseStore:
    def __init__(self, db, *, secret, grace_s=PAUSE_RECORD_GRACE_S, now=time.time):
        self._db = db
        self._grace_s = grace_s
        self._now = now
        self._fernet = Fernet(_FERNET_KEY(secret)) if secret else None
```

- `save`: sweep (fail-soft) → INSERT `{"_key": record.pause_id, "nonce": …,
  "user_binding": …, "blob": fernet.encrypt(record.blob.encode()).decode(),
  "minted_at": …, "lifetime_s": …, "expires_at": …, "consumed": False,
  "consumed_at": None}`. Driver failure → `PauseUnavailable`. No secret →
  raise `PauseUnavailable`-class refusal naming `AGENT_PAUSE_SECRET` (the
  dark path; the message is server-log material).
- `load`: read by `_key` → `None` | decrypt (`fernet.decrypt(blob.encode())
  .decode()`; failure → `PauseCorrupt`) → `PauseRecord(..., consumed=doc.get(
  "consumed", False), consumed_at=doc.get("consumed_at"))`.
- `consume`: conditional UPDATE
  `FILTER d._key == @pause_id AND d.nonce == @nonce AND d.consumed != true
  UPDATE d WITH {consumed: true, consumed_at: @now}` → matched count is the
  bool.
- `sweep`: `REMOVE d FILTER d.expires_at < @now IN agentPauses`, best-effort
  (a failure logs a warning and returns — the sweep is hygiene, never a
  refusal).
- `require_provisioned`: same posture and text family as the lane's.

- [ ] **Step 4: Add the manifest row**

`components/gov-chat-backend/scripts/run-store/manifest.json`:
`agentCollections` gains `"agentPauses"`. (The migrate tier's grants derive
from the manifest; the idempotent migration creates the collection on the
next run.)

- [ ] **Step 5: Run the provisioning-side tests that pin the manifest**

Run: `cd components/gov-chat-backend && npx jest __tests__/scripts --testPathPatterns run-store -t '' 2>/dev/null || npx jest __tests__/scripts -t ''`
If a test pins the collection list exactly, update it to include
`agentPauses`. Also run any `provision` suite that scans the manifest
(`npx jest __tests__/scripts/provision-ddl-document-repository.test.js`).

- [ ] **Step 6: Run adapter tests to green**

Run: `cd components/agent-service && python -m pytest tests/test_adapters_pause.py tests/test_aql_call_shapes.py tests/test_architecture.py -q`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add components/agent-service/capabilities/adapters/arangodb/pause.py components/agent-service/tests/test_adapters_pause.py components/gov-chat-backend/scripts/run-store/manifest.json
git commit -m "feat(agent): the pause store adapter over agentPauses, Fernet at rest (ADR-018 T9, #2408)"
```

### Task 3: The continuation model — `pause_id` resume, signing retired

**Files:**
- Modify: `components/agent-service/agent/continuation.py`
- Test: `components/agent-service/tests/test_continuation.py`

**Interfaces:**
- Consumes: nothing new.
- Produces: `ResumeBody(pause_id: str, decisions: tuple[PauseDecision, ...])`
  (was `continuation: str`); `serialize_continuation(continuation) -> str`
  (no secret); `parse_continuation(raw) -> Continuation | None` (no secret);
  `sign_continuation` and `MAC_SEPARATOR` DELETED; the mint keeps drawing its
  idempotency nonce internally (Task 4 threads it out).

- [ ] **Step 1: Rewrite the affected tests first** — the signing round-trip
  tests become raw round-trip tests; the forged/tampered-payload tests move to
  the adapter's encryption suite (Task 2 covers the at-rest integrity); the
  `ResumeBody` shape test takes `pause_id`.

- [ ] **Step 2: Run to verify red** (import errors: `sign_continuation`
  still exported).

- [ ] **Step 3: Edit the model** — delete `sign_continuation`,
  `MAC_SEPARATOR`, the `secret` branches of `serialize_continuation`/
  `parse_continuation`; `ResumeBody.continuation: str` → `pause_id: str`;
  docstrings updated (the blob is no longer a client-held or BFF-relayed
  artifact — it is the store's at-rest payload; the resume body names the
  pause, never the blob). Update the module docstring: the payload is opaque
  to the BFF AND never leaves the agent; its integrity at rest is the
  adapter's Fernet (T9), its single-use the orchestrator's conditional
  consume (D3).

- [ ] **Step 4: Run to green** — `pytest tests/test_continuation.py -q`;
  then `pytest tests/ -q` to find every importer the shape change breaks
  (orchestrator/app tests fail here — Tasks 5/6 fix them; note the failing
  files and move on ONLY if the failures are all downstream-of-design;
  nothing else may break).

- [ ] **Step 5: Commit** (with the test rewrite)

```bash
git add components/agent-service/agent/continuation.py components/agent-service/tests/test_continuation.py
git commit -m "feat(agent): the resume names the pause, not the blob; signing retired (ADR-017 D3, #2408)"
```

### Task 4: Mint, store, emit — the pause event stops carrying the blob

**Files:**
- Modify: `components/agent-service/agent/pause.py`
- Modify: `components/agent-service/agent/events.py` (delete
  `RESUME_REFUSED` — its consumer dies in Task 5)
- Test: `components/agent-service/tests/test_agent_orchestrator.py`
  (mint/emit cases live there), `tests/test_wire_contract.py` (vocabulary +
  payload shape), `tests/test_agent_events.py` (kind list)

**Interfaces:**
- Consumes: `PauseRecord`/`PauseStore` (Task 1).
- Produces: `mint_continuation(..., nonce: str)` — the nonce becomes a
  REQUIRED parameter (the orchestrator draws it once and shares it with the
  store record); `emit_pause(emitter, *, pause_id, kind, pending_calls,
  minted_at, lifetime_s)` — `continuation_raw` DELETED, the emitted
  `pause_requested` payload carries `pause_id, kind, minted_at, lifetime_s,
  items[, options]` and NO `continuation` key; `new_pause_id()` unchanged.

- [ ] **Step 1: Update the tests** — mint tests pass `nonce=`;
  emit tests assert the payload has NO `continuation` key and keeps
  `pause_id/kind/minted_at/lifetime_s/items/options`; the wire contract's
  `pause_requested` shape row and vocabulary list drop `continuation`/
  `resume_refused` respectively.

- [ ] **Step 2: Verify red**, then **Step 3: edit** `pause.py` (parameter +
  payload) and `events.py` (delete the kind).

- [ ] **Step 4: Verify green** for the two touched suites
  (`pytest tests/test_agent_orchestrator.py tests/test_wire_contract.py
  tests/test_agent_events.py -q`). Orchestrator-level failures (mint call
  sites) belong to Task 5 — if and only if they are those call sites, leave
  them red and note it.

- [ ] **Step 5: Commit**

```bash
git add components/agent-service/agent/pause.py components/agent-service/agent/events.py components/agent-service/tests/test_agent_orchestrator.py components/agent-service/tests/test_wire_contract.py components/agent-service/tests/test_agent_events.py
git commit -m "feat(agent): pause_requested carries display-safe fields only (ADR-017 D3, #2408)"
```

### Task 5: The orchestrator — store at mint, gate at resume, one consumption

**Files:**
- Modify: `components/agent-service/agent/orchestrator.py`
- Test: `components/agent-service/tests/test_agent_orchestrator.py`,
  `tests/test_agent_governed_flow.py` / `tests/test_governed_streaming.py`
  (resume paths)

**Interfaces:**
- Consumes: `PauseStore` port (Task 1), `mint_continuation(nonce=…)`/
  `emit_pause` (Task 4), `serialize_continuation`/`parse_continuation`
  (Task 3).
- Produces:
  - `RequestOrchestrator.__init__(..., pause_store: PauseStore | None = None)`
    — `None` keeps the pause path dark.
  - `async resume_segment(request) -> ResumedSegment` — REPLACES
    `resume_refusal`; raises `ResumeRefused` (which gains
    `status: int = 422`) on every refusal; raises `PauseUnavailable` through
    on a store outage.
  - `async run(request, sink=None, lease=None, resumed: ResumedSegment | None
    = None)` — the in-run `_validate_resume` call and the in-run
    `ResumeRefused`/`RESUME_REFUSED` handling are DELETED; `resumed` is the
    gate's product.
  - The mint block: draws `pause_id = new_pause_id()` and
    `nonce = uuid.uuid4().hex`, mints, saves
    `PauseRecord(pause_id, blob=serialize_continuation(continuation),
    nonce, user_binding=request.caller_identity, minted_at, lifetime_s,
    expires_at=minted_at + lifetime_s + GRACE_S)`, THEN emits. Save and emit
    share the existing failure handler (register usage record, re-raise).

`_resume_segment`'s ordered refusals (each raising `ResumeRefused` with its
status; store outage = `PauseUnavailable` propagates):

1. `pause_secret` unset → 422, client-generic text, `server_detail` names the
   knob (unchanged posture);
2. `pause_store` None → 422 same class ("the pause path is not served");
3. `load(pause_id)` → `None` → **404**, "no pending agent pause under that id";
4. `record.consumed` → **409**, "this pause was already decided — single use";
5. `now >= record.minted_at + record.lifetime_s` → **410**, "the pause expired
   — its minted lifetime was N seconds";
6. `record.user_binding != request.caller_identity` → 422 (the D3 binding
   check — record-side, never a body field);
7. `parse_continuation(record.blob)` → None (or `PauseCorrupt` caught) → 422
   invalid payload;
8. plan binding mismatch → 422 (unchanged);
9. decisions coverage + option-set checks → 422 (unchanged);
10. `consume(pause_id, record.nonce)` → False → **409** (the race loser);
    True → return the `ResumedSegment`.

- [ ] **Step 1: Write the failing tests** — with a fake `PauseStore` (Task 1's
  contract): each refusal's status + text; the consume happened only when the
  segment returned; the race loser's 409; the store outage → `PauseUnavailable`;
  the mint saves before emitting and the emitted payload has no blob (the
  orchestration test drives a fake emitter + fake store and asserts the store
  got the record first — order via a call log).

- [ ] **Step 2: Verify red.** **Step 3: implement.** **Step 4: verify green**
  (`pytest tests/test_agent_orchestrator.py tests/test_agent_governed_flow.py
  tests/test_governed_streaming.py -q`).

- [ ] **Step 5: Commit**

```bash
git add components/agent-service/agent/orchestrator.py components/agent-service/tests/test_agent_orchestrator.py components/agent-service/tests/test_agent_governed_flow.py components/agent-service/tests/test_governed_streaming.py
git commit -m "feat(agent): single-use moves into the agent's store, atomically (ADR-017 D3, #2408)"
```

### Task 6: The run surface — gate statuses, resumed passed in

**Files:**
- Modify: `components/agent-service/app.py`
- Test: `components/agent-service/tests/test_app_runs.py`

**Interfaces:**
- Consumes: `resume_segment` (Task 5), `ResumeRefused.status`,
  `PauseUnavailable` (Task 1).
- Produces: `POST /v1/runs` — the pre-stream gate
  `resumed = await runtime.resume_segment(request)`; `ResumeRefused` maps by
  status to `404 {error: 'PAUSE_NOT_FOUND'}` / `409 {error:
  'PAUSE_ALREADY_DECIDED'}` / `410 {error: 'PAUSE_EXPIRED'}` / `422 {error:
  'resume_refused'}`, each `{"message": str(refused)}` (the 410 message keeps
  the lifetime figure the frontend relays), each AFTER
  `admit_ctx.__aexit__`; `PauseUnavailable` → `503 {error:
  'pause_store_unavailable'}`; `_run_stream(runtime, request, admit_ctx,
  lease, resumed)` passes the segment into `orchestrator.run`.

- [ ] **Step 1: Failing tests** — a resumed request against a fake
  orchestrator whose `resume_segment` raises each status; assert status, body
  error name, slot released; a `PauseUnavailable` → 503; a passing gate → the
  stream starts and `run` received the segment.

- [ ] **Step 2: red → implement → green** (`pytest tests/test_app_runs.py
  tests/test_app.py -q`).

- [ ] **Step 3: Commit**

```bash
git add components/agent-service/app.py components/agent-service/tests/test_app_runs.py
git commit -m "feat(agent): the run surface maps the pause gate's statuses (ADR-017 D3, #2408)"
```

### Task 7: The assembly wires the store

**Files:**
- Modify: `components/agent-service/assembly.py`
- Modify: `components/agent-service/app.py` (the runtime assembly passes
  `pause_store=adapters.pause_store` into `RequestOrchestrator`)
- Test: `components/agent-service/tests/test_adapters_pause.py` (build-side
  cases appended) or `tests/test_app.py` (assembly refusal)

**Interfaces:**
- Consumes: `ArangoPauseStore` (Task 2), `_arango_db_factory`.
- Produces: `StatelessAdapters.pause_store: ArangoPauseStore` (always built —
  the pause is a core run outcome, not an opt-in feature; the SECRET keeps the
  path dark, the collection demand keeps a misprovisioned store a loud 503);
  the assembly reads `AGENT_PAUSE_SECRET` once for the adapter and demands the
  collection at build.

- [ ] **Step 1: Failing test** — `build_stateless_adapters` with a fake db
  factory exposes a pause store whose `require_provisioned` was called;
  a missing collection refuses the assembly (naming the migrate tier).
  [Follow `build_admission_lane`'s test shape.]

- [ ] **Step 2: red → implement → green** (assembly + the app wiring line;
  `pytest tests/ -q` for the whole agent suite — this is the integration
  moment of Tasks 1–6; every red above must be green here).

- [ ] **Step 3: Commit**

```bash
git add components/agent-service/assembly.py components/agent-service/app.py components/agent-service/tests/
git commit -m "feat(agent): the assembly wires the pause store (ADR-017 D2/D3, #2408)"
```

### Task 8: The BFF — display-only block, relay ladder

**Files:**
- Modify: `components/gov-chat-backend/services/agent-run-contract.js`
  (`agentPauseBlock`: `{pause_id, kind, items, minted_at, lifetime_s[,
  options]}` — no `continuation`, no `decided`; `clientFacingPause` KEEPS
  `delete display.continuation` for legacy persisted docs and drops the
  `decided` strip only if no legacy doc shape needs it — keep BOTH deletes:
  the projection guards every persisted shape)
- Modify: `components/gov-chat-backend/services/agent-frame-writer.js`
  (status ladder gains 404/409/410 verbatim passthrough — before the 502
  catch-all; `onResumeRefused` + the `resume_refused` case DELETED)
- Modify: `components/gov-chat-backend/services/agent-json-result.js`
  (same ladder passthrough for its consumer; the paused render keeps working
  off the display-only block)
- Test: `components/gov-chat-backend/__tests__/services/agent-run-contract.test.js`,
  `__tests__/services/agent-frame-writer.test.js`,
  `__tests__/services/agent-json-result.test.js`

**Interfaces:**
- Consumes: the agent's new payloads (no `continuation` on
  `pause_requested`; 404/409/410 pre-stream refusal bodies).
- Produces: the persisted `agent_run.pause` = display fields only; the
  client-facing projection unchanged in shape (still strips `continuation`);
  the relay passes `{status, parsed}` through for 404/409/410 with fallback
  `{error: 'resume_refused'}`.

- [ ] **Step 1: Failing tests** — `agentPauseBlock` output shape (no
  continuation/decided keys); the ladder: an upstream 409 body
  `{error: 'PAUSE_ALREADY_DECIDED', message: 'this pause was already decided —
  single use'}` lands on the client as 409 with THAT body; same for 404/410;
  the marker hook tests removed.

- [ ] **Step 2: red → implement → green** (`npx jest agent-run-contract
  agent-frame-writer agent-json-result` from the backend dir).

- [ ] **Step 3: Commit**

```bash
git add components/gov-chat-backend/services/agent-run-contract.js components/gov-chat-backend/services/agent-frame-writer.js components/gov-chat-backend/services/agent-json-result.js components/gov-chat-backend/__tests__/services/
git commit -m "feat(backend): the pause block is display-only; the relay passes the agent's pause refusals through (#2408)"
```

### Task 9: The decision endpoint — the agent's gate, the BFF's door

**Files:**
- Modify: `components/gov-chat-backend/services/query-service.js` — DELETE
  `recordAgentPauseDecision` and `revertAgentPauseDecision`;
  `resolveAgentPause` docstring updated (the block no longer carries the
  continuation)
- Modify: `components/gov-chat-backend/routes/query-routes.js` — the decision
  endpoint: resolve (ownership 404s) → arity check → `initStreamQuery` →
  `proxyAgentRun(..., resume: {pause_id: pauseId, decisions: [decision]})`;
  the record/revert machinery (`decisionRecorded`,
  `revertDecisionIfStartFailed`, `onResumeRefused`) DELETED; the swagger
  block updated (409/410 now relayed from the agent's store gate; the revert
  language gone)
- Test: `components/gov-chat-backend/__tests__/routes/query-routes.test.js`,
  `__tests__/services/query-service.test.js`,
  `__tests__/services/query-service-agent-run.test.js`

**Interfaces:**
- Consumes: Task 8's relay ladder.
- Produces: the endpoint's observable contract PRESERVED for clients (same
  path, same decision body, same status set, same SSE success); internally no
  BFF-side single-use write exists.

- [ ] **Step 1: Rewrite the tests** — the record/revert tests deleted; new
  cases: the resumed run body carries `{pause_id, decisions}` (captured via
  the proxy spy); an upstream 409/410/404 relays to the client with the
  agent's body; a 200 relay proceeds; ownership 404s unchanged.

- [ ] **Step 2: red → implement → green** (`npx jest query-routes
  query-service`).

- [ ] **Step 3: Commit**

```bash
git add components/gov-chat-backend/services/query-service.js components/gov-chat-backend/routes/query-routes.js components/gov-chat-backend/__tests__/
git commit -m "feat(backend): the decision endpoint stops gating what the agent's store owns (ADR-017 D3, #2408)"
```

### Task 10: The ADRs record the landed amendment

**Files:**
- Modify: `docs/adr/agentic-015-pause-data-ownership.md` (Decision 1: the
  auth-claims list — single-use + minted-lifetime move to the agent's store;
  Decision 3: the continuation exists in ONE place — the agent's store;
  Decision 4: the secret is the at-rest key; each as a dated inline amendment
  naming ADR-017 D3, following the file's existing "(revised …)" pattern)
- Modify: `docs/adr/agentic-006-pipelines-and-pause-as-run-outcome.md`
  (Decision 4: single-use guaranteed by the agent, atomically; Decision 5:
  the resume request carries the pause_id; Decision 7: the BFF endpoint checks
  ownership, the state lives in the agent's store)
- Modify: `docs/agentic-wire-contract.md` — IF it documents the
  `pause_requested` payload or the resume body (grep first), update both
  shapes.

- [ ] **Step 1: Grep + edit** the three files with dated amendment notes.
- [ ] **Step 2: Commit**

```bash
git add docs/adr/agentic-015-pause-data-ownership.md docs/adr/agentic-006-pipelines-and-pause-as-run-outcome.md docs/agentic-wire-contract.md
git commit -m "docs(adr): D3 landed — pause state in the agent store, agent-enforced single-use (#2408)"
```

### Task 11: Full local validation

- [ ] **Step 1:** `cd components/agent-service && python -m pytest tests/ -q`
  — the WHOLE suite (architecture, wire contract, AQL shapes, mutation gates).
- [ ] **Step 2:** `cd components/gov-chat-backend && npm test` — the whole
  backend suite (CI order: `cd components/shared/lib && npm ci && cd
  ../gov-chat-backend && npm ci` first if node_modules are absent).
- [ ] **Step 3:** Frontend suite green UNCHANGED:
  `cd components/gov-chat-frontend && npm test` (contract preserved proof).
- [ ] **Step 4:** Lint/format per component the CI way
  (`rtk proxy npx eslint …` / component prettier — see memory
  `feedback_rtk_lint_false_positives`: use `rtk proxy`).
- [ ] **Step 5:** E2E pause spec — locate it
  (`grep -rl "agent-pause" tests/e2e/`); assess the local venue (memory:
  laptop venue serves main, STALE; a branch venue costs a build). If no
  venue serves this branch, record the gap honestly in the report; the unit +
  contract suites cover the wire.

### Task 12: Branch prep

- [ ] **Step 1:** `git fetch origin && git rebase origin/feat/agentic-foundations/prd`
  (base is the prd branch, NOT main — the chain merges there).
- [ ] **Step 2:** Re-run both suites after the rebase if it moved anything.
- [ ] **Step 3:** Push, open the DRAFT MR to `feat/agentic-foundations/prd`,
  body with `Closes #2408`, the legitimacy/design summary, the
  `resume_refused` vocabulary-removal note, test evidence, and the
  review-process record as it accumulates.
