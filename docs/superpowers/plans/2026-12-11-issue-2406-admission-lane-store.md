# Issue #2406 — The admission lane becomes a database-backed global bound; multi-replica supported (ADR-017 D7+D8) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the flock-over-/tmp admission lane with a conditional-write slot pool in the agent's ArangoDB store (heartbeat renewal, lazy reclaim, no reaper), lifting the chart's single-replica pin to the fixed two-replica + PodDisruptionBudget posture (ADR-018 R1).

**Architecture:** The core's `Lane` port (`agent/lane.py`) gains a `LaneLease` (the claim handle a lost lease is observable through); a new leaf adapter `capabilities/adapters/lane.py` implements the port over the agent's own `genie-agent` store with conditional AQL writes and a self-cancelling heartbeat task; the host builds it at assembly like the memory store, and the orchestrator aborts a run whose lease is lost through the run's existing `CancellationToken`. The chart drops the `replicas != 1` hard-fail, floors at 2, renders an agent PDB with `minAvailable = replicas - 1`, and carries a stop grace that covers one turn.

**Tech Stack:** Python 3.11 / FastAPI / python-arango (handle injected, never imported by the adapter — the house rule), AQL conditional writes; Helm (umbrella chart + vendored deps); docker-compose; Jest (provisioning migration test).

**Spec:** issue #2406 description + the ADR-018 scope comment (2026-12-08); ADR `docs/adr/agentic-017-data-ownership-and-autonomy.md` D7/D8; ADR `docs/adr/agentic-018-agentic-platform-target.md` R1/T11.

## Global Constraints

- **English** for every shared artifact (code, comments, commits, MR text).
- **KISS/LEAN**: smallest change; no speculative abstractions. The flock pool is REPLACED (ADR-017 D7: "replaced by a slot pool in the agent's store") — `AGENT_LANE_LOCK_PATH` dies with it, no compatibility flag.
- **Reclaim is lazy at claim time; no reaper.** A lease past its freshness window is claimable by conditional write. No TTL index on the lane collection, no background sweeper.
- **Renewal is conditional on the claim's owner token (replica id + claim nonce).** A renewal that matches nothing (or lands on another owner) means the lease was lost → the run aborts (never continues on a stolen slot). Abort = the run's existing cancellation path (`CancellationToken`), logged distinctly.
- **Release at run end.** The claim doc is removed by its owner only; a stolen slot's release removes nothing.
- **The agent never creates schema at runtime**: the lane collection is provisioned by the migrate tier (manifest + `000-provision-agent-store.js`) and DEMANDED at assembly (fail-closed 503, same posture as `require_provisioned` for memory).
- **Layer rules** (`tests/test_architecture.py`): the lane adapter is a LEAF adapter (implements the `Lane` port, takes the db handle, imports no driver); core (`agent/`) imports no I/O; HOST builds the adapter. The HOST tuple loses `lane.py` (deleted file) — update the ratchet's listed sets with it.
- **A new env knob = compose + ansible + chart forwarding + the `env` template** (D18 discipline). Knobs: `AGENT_LANE_HEARTBEAT_MS` (default 10000), `AGENT_LANE_LEASE_FRESH_MS` (default 60000) — the topic-link heartbeat pair's naming. `AGENT_LANE_LOCK_PATH` rows are REMOVED everywhere.
- **Chart**: any `charts/genieai-umbrella/**` touch = version bump `0.2.242` → `0.2.243` (+ `appVersion` mirror). Render gates: `-n genieai`, `--api-versions opentelemetry.io/v1beta1/OpenTelemetryCollector`, `--set data.keycloak.failOnPlaceholderSecrets=false` + the required values (see K8s-WORKFLOW Gate B) when rendering without an overlay.
- **Never** edit service source to change sizing — the slot count, heartbeat and freshness are env/chart values.
- Tests mirror the module name; pytest timeout 60 s is already configured. Python work in a venv (`uv venv .venv` per project convention).
- The MR body carries `Closes #2406`; target branch `feat/agentic-foundations/prd`; never push `main`/`release/*`; never merge.

## Review Focus

1. **A lost lease must never silently continue.** Renewal mismatched → token cancel → the run unwinds through the existing cancellation path. Test: a fake lease that fires lost mid-run → run's usage outcome is `cancelled`, no terminal event, abort log line present (`test_agent_orchestrator.py`).
2. **Two replicas must not double the bound.** Two `ArangoAdmissionLane` instances over ONE fake store: N slots admitted, N+1th refused `LaneBusyError` — from either replica. Test in `test_lane.py`.
3. **A crashed holder's slot must be claimable without any reaper.** Claim with `expires_at` in the past from a foreign owner → claim succeeds (lazy reclaim). Test in `test_lane.py`.
4. **Release must never remove a reclaimed slot.** Owner A's release after owner B reclaimed the slot removes nothing. Test in `test_lane.py`.
5. **A misprovisioned store must refuse at assembly, loudly, by name** — missing collection → `ValueError` naming the migrations tier → `503 run_surface_unconfigured` (never a 429, never a half-run). Test in `test_app_runs.py` (replaces the old broken-lock-path test).

---

### Task 1: The store-backed lane adapter + port change + test double

**Files:**
- Modify: `components/agent-service/agent/lane.py` (the port: gains `LaneLease`)
- Create: `components/agent-service/capabilities/adapters/lane.py` (`ArangoAdmissionLane`)
- Delete: `components/agent-service/lane.py` (the flock pool)
- Modify: `components/agent-service/tests/test_lane.py` (rewritten against a fake store)
- Create: `components/agent-service/tests/fixtures/local_lane.py` + `tests/fixtures/__init__.py` (the in-process lane the other suites use)

**Interfaces:**
- Produces (for Tasks 2–7): `ArangoAdmissionLane(db, *, slots, heartbeat_ms, lease_fresh_ms, replica_id, now=...)` implementing `Lane`; `LaneLease` protocol with `async def wait_lost(self) -> None`; `LocalLane(slots)` implementing `Lane` (test tree only).
- The port: `Lane.acquire() -> AbstractAsyncContextManager[LaneLease]` — the claim handle is the yield; `LaneBusyError` / `LaneConfigError` unchanged.

- [ ] **Step 1: Write the failing port test** (in `tests/test_lane.py`, replacing the flock tests wholesale — the file is rewritten):

```python
# tests/test_lane.py — rewritten. The store lane's unit tests use a fake
# store (tests/fixtures/store_fake.py created in Step 2) that reproduces
# the conditional-write semantics the adapter relies on.
import asyncio

import pytest

from agent.lane import LaneBusyError
from capabilities.adapters.lane import ArangoAdmissionLane
from fixtures.store_fake import FakeStoreDb


def _lane(slots=2, db=None, **kw):
    return ArangoAdmissionLane(
        db or FakeStoreDb(collection_exists=True),
        slots=slots,
        heartbeat_ms=10000,
        lease_fresh_ms=60000,
        replica_id="replica-a",
        **kw,
    )


async def _drain(agen):
    """Collect the AQL result rows a claim/renew returns."""
    return [row async for row in agen] if hasattr(agen, "__aiter__") else agen


@pytest.mark.anyio
async def test_claim_and_release_round_trip():
    db = FakeStoreDb(collection_exists=True)
    lane = _lane(slots=1, db=db)
    async with lane.acquire() as lease:
        assert db.docs  # the claim doc exists
        owner = next(iter(db.docs.values()))["owner"]
        assert owner.startswith("replica-a:")  # replica id + nonce
    assert db.docs == {}  # release removed it
```

- [ ] **Step 2: Write the fake store** (`tests/fixtures/store_fake.py`) — reproduces the EXACT semantics the adapter's AQL relies on (one writer at a time per doc; conditional match counts; unique `_key` conflict on INSERT; `error_code` 1210 shape):

```python
# tests/fixtures/store_fake.py
"""A fake ArangoDB database handle for the admission lane's tests.

It reproduces the three semantics the adapter's AQL relies on:
- one writer at a time per document (a Python lock);
- a conditional UPDATE answers the count of matched documents;
- an INSERT with an existing _key raises a stub carrying
  ``error_code == 1210`` (ArangoDB's unique-constraint error), the same
  surface python-arango raises ``AQLQueryExecuteError`` with.
"""
import threading


class UniqueConstraintError(Exception):
    error_code = 1210


class FakeCollection:
    def __init__(self, docs):
        self._docs = docs
        self._lock = threading.Lock()

    def get(self, key):
        with self._lock:
            return self._docs.get(key)

    def insert(self, doc, overwrite=False):
        with self._lock:
            if doc["_key"] in self._docs:
                raise UniqueConstraintError("unique constraint violated")
            self._docs[doc["_key"]] = dict(doc)

    def delete(self, key):
        with self._lock:
            return self._docs.pop(key, None)


class FakeAql:
    def __init__(self, docs):
        self._docs = docs
        self._lock = threading.Lock()

    async def execute(self, query, bind_vars=None):
        bind_vars = bind_vars or {}
        with self._lock:
            # The RENEW/CLAIM conditional update (the adapter's one query
            # shape): match on _key AND (owner is mine OR expired).
            if bind_vars.get("owner") is not None and "key" in bind_vars:
                doc = self._docs.get(bind_vars["key"])
                now = bind_vars.get("now", 0)
                if doc is not None and (
                    doc["owner"] == bind_vars["owner"] or doc["expires_at"] <= now
                ):
                    doc["owner"] = bind_vars["owner"]
                    doc["expires_at"] = bind_vars["expires"]
                    return 1
                return 0
            raise AssertionError(f"unexpected AQL: {query}")


class FakeStoreDb:
    """The db handle shape the lane adapter consumes: ``has_collection``
    plus ``collection(name)`` with ``aql`` attached."""

    def __init__(self, *, collection_exists=True, docs=None):
        self._exists = collection_exists
        self.docs = docs if docs is not None else {}
        self.collection_handle = None

    def has_collection(self, name):
        return self._exists

    def collection(self, name):
        if self.collection_handle is None:
            self.collection_handle = FakeCollection(self.docs)
            self.collection_handle.aql = FakeAql(self.docs)
        return self.collection_handle
```

(Adjust the fake as the adapter's final query shape dictates — the fake and the adapter are written together in this task and the fake must mirror the adapter's actual bind-var names. The assertions above are the CONTRACT: conditional count answers, unique-conflict raise, `has_collection` demand.)

- [ ] **Step 3: Run the test to verify it fails**

Run: `cd components/agent-service && python -m pytest tests/test_lane.py -q -x`
Expected: FAIL — `ModuleNotFoundError: capabilities.adapters.lane` (the adapter does not exist yet).

- [ ] **Step 4: Write the port change** — `agent/lane.py` gains the lease protocol; the acquire return type widens:

```python
class LaneLease(Protocol):
    """The claim a run holds; observable loss (ADR-017 D7).

    A lease whose renewal stopped matching (stolen or expired-past-claim)
    resolves ``wait_lost`` — the run aborts through its own cancellation
    path, never continuing on a slot another replica owns."""

    async def wait_lost(self) -> None:
        """Resolve when the lease was lost; never resolves while held."""
        ...


class Lane(Protocol):
    """One slot for the duration of the block; a refusal when none is free."""

    def acquire(self) -> AbstractAsyncContextManager["LaneLease"]: ...
```

Keep `LaneBusyError` / `LaneConfigError` docstrings; update the module docstring: the port no longer names the flock pool (the store pool implements it).

- [ ] **Step 5: Write the adapter** — `capabilities/adapters/lane.py`:

```python
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The admission lane's store adapter (ADR-017 D7): the slot pool lives in
the agent's own ArangoDB store, claimed by conditional write.

The pool is the ``agentLaneSlots`` collection the deployment's migrate tier
provisions (one doc per slot, keyed ``"0".."N-1"``); the adapter DEMANDS it
at construction and never creates schema. A claim is a conditional UPDATE
(matching a free-to-take doc: mine, or past its freshness window — lazy
reclaim, no reaper) with an INSERT fallback for the never-claimed slot; the
INSERT's unique-constraint failure is the held-slot signal. Renewal is the
same conditional write keyed on the owner token (replica id + claim nonce),
re-run by a heartbeat task every ``heartbeat_ms``; a renewal matching
nothing resolves the lease's ``wait_lost`` and the run aborts through its
own cancellation path — never continuing on a stolen slot. Release removes
the doc by owner only, so a reclaimed slot's stale release removes nothing.

The store being down already disables the agent (the assembly demands the
collection at build); a transient renewal error retries on the next tick —
nobody can steal a slot while the store cannot answer either side.
"""

import asyncio
import logging
import socket
import time
import uuid
from collections.abc import Callable
from contextlib import asynccontextmanager

from agent.lane import LaneBusyError, LaneConfigError

logger = logging.getLogger(__name__)

_COLLECTION = "agentLaneSlots"

# The claim/renew conditional write, ONE query for both: a doc this
# process owns, or a doc past its freshness window (lazy reclaim), or a
# never-inserted slot (the INSERT fallback). Answers the matched count —
# 0 means every live slot is someone else's.
_CLAIM_RENEW_AQL = (
    "FOR d IN {collection} "
    "FILTER d._key == @key AND (d.owner == @owner OR d.expires_at <= @now) "
    "UPDATE d WITH {{ owner: @owner, expires_at: @expires, claimed_at: @now }} "
    "IN {collection}"
)


def _unique_constraint(exc: Exception) -> bool:
    """The INSERT hit an existing slot: ArangoDB's 1210 unique-constraint
    violation, carried by the driver's AQL/insert errors as ``error_code``."""
    return getattr(exc, "error_code", None) == 1210


class ArangoAdmissionLane:
    """The N-slot admission pool in the agent's store; implements the
    ``Lane`` port. One instance per process; every replica points at the
    same collection, so the bound is global."""

    def __init__(
        self,
        db,
        *,
        slots: int,
        heartbeat_ms: int,
        lease_fresh_ms: int,
        replica_id: str | None = None,
        now: Callable[[], float] = time.time,
    ) -> None:
        if slots < 1:
            raise ValueError("the lane needs at least one slot")
        if lease_fresh_ms <= heartbeat_ms:
            raise ValueError(
                "AGENT_LANE_LEASE_FRESH_MS must exceed AGENT_LANE_HEARTBEAT_MS: "
                f"fresh={lease_fresh_ms}, heartbeat={heartbeat_ms}"
            )
        self._db = db
        self._slots = slots
        self._heartbeat_s = heartbeat_ms / 1000.0
        self._fresh_s = lease_fresh_ms / 1000.0
        self._replica = replica_id or socket.gethostname() or "agent-replica"
        self._now = now
        self._held: set[str] = set()  # claim doc keys this process holds

    def require_provisioned(self) -> None:
        """Demand the lane's collection (the migrate tier creates it); a
        misprovisioned store is the honest 503, never a silent no-op pool."""
        try:
            exists = self._db.has_collection(_COLLECTION)
        except Exception as failure:  # noqa: BLE001 - any driver failure is the store's absence
            raise ValueError(
                f"the agent run store is not usable ({type(failure).__name__}: {failure}): "
                "the deployment's migrate tier provisions it (ADR-017 D2) - "
                "run the migrations for this deployment before starting the agent"
            ) from failure
        if not exists:
            raise ValueError(
                f"the agent run store has no {_COLLECTION!r} collection: "
                "the deployment's migrate tier provisions it (ADR-017 D2) - "
                "run the migrations for this deployment before starting the agent"
            )

    def _owner_token(self) -> str:
        return f"{self._replica}:{uuid.uuid4().hex}"

    async def _claim_renew(self, key: str, owner: str) -> int:
        """The conditional write: renew mine, or take an expired one.
        Answers the matched-document count."""
        now = self._now()
        cursor = await asyncio.to_thread(
            self._db.collection(_COLLECTION).aql.execute,  # shape set in tests
            _CLAIM_RENEW_AQL.format(collection=_COLLECTION),
            bind_vars={"key": key, "owner": owner, "now": now, "expires": now + self._fresh_s},
        )
        rows = await asyncio.to_thread(lambda: list(cursor or []))
        return len(rows) if isinstance(rows, list) else int(rows or 0)

    async def _insert_claim(self, key: str, owner: str) -> bool:
        """The never-claimed slot's INSERT; False = the slot is held (the
        unique-constraint answer), any other failure is the store's."""
        now = self._now()
        doc = {"_key": key, "owner": owner, "expires_at": now + self._fresh_s, "claimed_at": now}
        try:
            await asyncio.to_thread(self._db.collection(_COLLECTION).insert, doc)
            return True
        except Exception as exc:  # noqa: BLE001
            if _unique_constraint(exc):
                return False
            raise LaneConfigError(
                f"the admission lane store write failed: {type(exc).__name__}: {exc}",
                None,
                f"{type(exc).__name__}",
            ) from exc

    async def _release(self, key: str, owner: str) -> None:
        """Remove the claim doc BY OWNER — a slot another replica reclaimed
        keeps its new owner's doc."""
        from agent.lane import _RELEASE_AQL  # defined at module scope below

        await asyncio.to_thread(
            self._db.collection(_COLLECTION).aql.execute,
            _RELEASE_AQL.format(collection=_COLLECTION),
            bind_vars={"key": key, "owner": owner},
        )

    async def _scan(self, owner: str) -> str:
        """One non-blocking pass over the slots; the claimed key, or raise
        LaneBusyError."""
        for index in range(self._slots):
            key = str(index)
            if await self._claim_renew(key, owner):
                return key
            if await self._insert_claim(key, owner):
                return key
        raise LaneBusyError(
            f"the admission lane is saturated: all {self._slots} slots are held; the run is refused"
        )

    @asynccontextmanager
    async def acquire(self):
        owner = self._owner_token()
        key = await self._scan(owner)
        self._held.add(key)
        lost = asyncio.Event()
        renew_task = asyncio.ensure_future(self._heartbeat(key, owner, lost))
        try:
            yield _StoreLease(lost)
        finally:
            renew_task.cancel()
            try:
                await renew_task
            except asyncio.CancelledError:
                pass
            except Exception:  # noqa: BLE001 - the heartbeat's own death never masks the run
                logger.exception("the admission lane heartbeat task failed")
            self._held.discard(key)
            try:
                await self._release(key, owner)
            except Exception:  # noqa: BLE001 - release is best-effort; lazy reclaim covers it
                logger.warning("the admission lane release failed for slot %s; lazy reclaim covers it", key)

    async def _heartbeat(self, key: str, owner: str, lost: asyncio.Event) -> None:
        """Renew every heartbeat; a renewal matching NOTHING is the lost
        lease (stolen or expired-past-claim) — the run aborts. A store
        ERROR retries on the next tick: nobody can steal while the store
        cannot answer either side."""
        while True:
            await asyncio.sleep(self._heartbeat_s)
            try:
                matched = await self._claim_renew(key, owner)
            except Exception:  # noqa: BLE001 - transient outage: retry, don't abort
                logger.warning("the admission lane renewal could not reach the store; retrying")
                continue
            if matched == 0:
                logger.error(
                    "the admission lease on slot %s was lost (stolen or expired); the run aborts",
                    key,
                )
                lost.set()
                return

    async def release_all(self) -> None:
        """Best-effort release of every claim the process still holds —
        the SIGTERM drain's belt (ADR-018): a run that ended between the
        signal and the shutdown releases here; a run still in flight
        releases through its own context exit, and a process killed past
        its grace leaves the doc to lazy reclaim."""
        for key in list(self._held):
            self._held.discard(key)
            try:
                await self._release(key, f"{self._replica}:")  # prefix match, see _RELEASE_AQL
            except Exception:  # noqa: BLE001
                logger.warning("the shutdown release failed for slot %s", key)


class _StoreLease:
    """The claim handle: resolves ``wait_lost`` when the heartbeat loses."""

    def __init__(self, lost: asyncio.Event) -> None:
        self._lost = lost

    async def wait_lost(self) -> None:
        await self._lost.wait()
```

Plus at module scope of the SAME adapter file (imported by `_release` — fix the import in the sketch to a plain module constant, no function-level import):

```python
_RELEASE_AQL = (
    "REMOVE d IN {collection} FILTER d._key == @key AND d.owner == @owner"
)
```

Design notes for the implementer:
- `release_all`'s per-owner release needs the OWNER TOKEN of each held claim, not a prefix — keep a `dict[str, str]` (`key -> owner`) instead of a set; `_release(key, owner)` uses the exact token. The prefix idea above is WRONG (AQL `==` is not a prefix match); the dict is the honest shape.
- The aql cursor: python-arango's `aql.execute` is synchronous — every call wraps in `asyncio.to_thread` (the memory adapter's discipline). Verify the fake's `execute` is `async` OR make the adapter call it consistently — pick ONE: make the ADAPTER always treat `aql.execute` as sync (to_thread) and make the fake SYNC. The memory adapter calls `asyncio.to_thread(self._db.aql.execute, ...)` — follow that exactly (sync fake).
- `insert` failure detection: verify on the INSTALLED python-arango what an AQL/insert unique-violation error carries (`error_code` attribute on `DocumentInsertError` / `AQLQueryExecuteError`). If the attribute differs, adjust `_unique_constraint` — the fake's 1210 stub mirrors whatever the real surface is.

- [ ] **Step 6: Write the `LocalLane` test double** — `tests/fixtures/__init__.py` (empty) and `tests/fixtures/local_lane.py`:

```python
# tests/fixtures/local_lane.py
"""The in-process lane the suites wire into the orchestrator (the test
double for the store adapter): the port's shape, a counting acquire, a
never-lost lease."""
import asyncio
from contextlib import asynccontextmanager


class _LocalLease:
    async def wait_lost(self) -> None:
        await asyncio.Event().wait()


class LocalLane:
    """One slot per acquisition, bounded by ``slots``; releases on exit."""

    def __init__(self, slots: int) -> None:
        self._sem = asyncio.Semaphore(slots)

    @asynccontextmanager
    async def acquire(self):
        await self._sem.acquire()
        try:
            yield _LocalLease()
        finally:
            self._sem.release()
```

Then sweep the test files that import the flock lane (`grep -rln "from lane import AdmissionLane" tests/`): replace `AdmissionLane(n, path)` with `LocalLane(n)` and the import with `from fixtures.local_lane import LocalLane`. Known sites: `test_agent_memory.py:36,62`, `test_app_runs.py:52` + ~8 call sites, `test_agent_orchestrator.py:76` + ~10 call sites, plus any file `grep` finds (`test_version_record.py`, `test_agent_sources.py`, `test_errand_pipeline.py`, `test_pipeline_steps.py`, `test_event_stream_gate.py`, `test_measurement_noagent_pipeline.py`). The one intentional exception: `test_app_runs.py:186`'s broken-lock-path test — DELETED here, rewritten in Task 2 Step 4 against the store's demand failure.

- [ ] **Step 7: Run the lane tests**

Run: `cd components/agent-service && python -m pytest tests/test_lane.py -q`
Expected: PASS (claim/release round trip; both-replicas global bound; lazy reclaim of an expired foreign claim; release-after-reclaim removes nothing; missing collection demand; fresh>heartbeat guard). Add these four tests explicitly before running:

```python
@pytest.mark.anyio
async def test_global_bound_across_two_replicas():
    db = FakeStoreDb(collection_exists=True)
    a = _lane(slots=2, db=db, replica_id="replica-a")
    b = _lane(slots=2, db=db, replica_id="replica-b")
    ctx_a = a.acquire()
    await ctx_a.__aenter__()
    ctx_b = b.acquire()
    await ctx_b.__aenter__()
    with pytest.raises(LaneBusyError):
        async with b.acquire():
            pass
    await ctx_a.__aexit__(None, None, None)
    await ctx_b.__aexit__(None, None, None)


@pytest.mark.anyio
async def test_lazy_reclaim_of_expired_foreign_claim():
    db = FakeStoreDb(collection_exists=True)
    db.docs["0"] = {"_key": "0", "owner": "stale:dead", "expires_at": 1.0, "claimed_at": 0.0}
    lane = _lane(slots=1, db=db)  # now() is real time >> 1.0
    async with lane.acquire():
        assert db.docs["0"]["owner"].startswith("replica-a:")


@pytest.mark.anyio
async def test_release_after_reclaim_removes_nothing():
    db = FakeStoreDb(collection_exists=True)
    a = _lane(slots=1, db=db, replica_id="replica-a")
    ctx_a = a.acquire()
    await ctx_a.__aenter__()
    db.docs["0"]["expires_at"] = 1.0  # expires while held
    b = _lane(slots=1, db=db, replica_id="replica-b")
    ctx_b = b.acquire()
    await ctx_b.__aenter__()  # steals the expired slot
    await ctx_a.__aexit__(None, None, None)  # stale release
    assert db.docs["0"]["owner"].startswith("replica-b:")  # B keeps it


@pytest.mark.anyio
async def test_missing_collection_demand_names_the_tier():
    db = FakeStoreDb(collection_exists=False)
    lane = _lane(slots=1, db=db)
    with pytest.raises(ValueError, match="migrate tier"):
        lane.require_provisioned()
```

- [ ] **Step 8: Delete the flock lane** — `git rm components/agent-service/lane.py`; update `tests/test_architecture.py`: remove `"lane"` from the HOST tuples (lines ~83 and ~1080) and the synthetic `lane.py` fixture at ~1090; add the new adapter module to the LEAF adapter classification if the test enumerates adapter modules explicitly. The architecture test is the ratchet — run it red-first to see exactly which set rejects, then fix the sets.

Run: `cd components/agent-service && python -m pytest tests/test_architecture.py tests/test_lane.py -q`
Expected: PASS.

- [ ] **Step 9: Commit**

```bash
git add -A components/agent-service
git commit -m "feat(agent): the admission lane moves to the agent store (ADR-017 D7)"
```

### Task 2: Orchestrator + surface wiring — lease flows, loss aborts, assembly builds the store lane

**Files:**
- Modify: `components/agent-service/agent/orchestrator.py` (`admit()` yields the lease; `run()` takes it, watches it)
- Modify: `components/agent-service/app.py` (lane build, lease pass-through, lifespan release)
- Modify: `components/agent-service/assembly.py` (`build_admission_lane`)
- Modify: `components/agent-service/agent/config.py` (knob surface: drop `lane_lock_path`, add heartbeat/fresh)
- Modify: `components/agent-service/tests/test_app_runs.py`, `tests/test_agent_orchestrator.py`

**Interfaces:**
- Consumes: `ArangoAdmissionLane` (Task 1), `LocalLane` (Task 1, tests).
- Produces: `RequestOrchestrator.run(request, sink=None, lease=None)`; `RequestOrchestrator.admit()` yields the lease; `build_admission_lane(env=None) -> ArangoAdmissionLane`; `NoAgentConfig` fields `lane_heartbeat_ms: int`, `lane_lease_fresh_ms: int` (no `lane_lock_path`).

- [ ] **Step 1: Write the failing loss-abort test** (`tests/test_agent_orchestrator.py` — a lost lease must abort the run through the cancellation path):

```python
@pytest.mark.anyio
async def test_lost_lease_aborts_the_run(tmp_path):
    """A renewal that matches nothing resolves the lease; the orchestrator
    answers with the run's cancellation path — no terminal event, the
    partial record logged, never a continued run on a stolen slot."""
    import asyncio

    class _LostLease:
        def __init__(self):
            self._evt = asyncio.Event()

        def lose(self):
            self._evt.set()

        async def wait_lost(self):
            await self._evt.wait()

    harness = governance_harness()  # the file's existing minimal-run harness builder
    lease = _LostLease()
    run_task = asyncio.ensure_future(harness.orchestrator.run(harness.request, sink=harness.sink, lease=lease))
    await asyncio.sleep(0)  # let the run start
    lease.lose()
    record = await run_task
    assert record.outcome == "cancelled" or record is None  # per the file's harness shape
```

Adapt to the file's existing harness/fake idioms — read `test_agent_orchestrator.py`'s helpers first; the ASSERTION is the contract: the run ends cancelled (or its CancelledError propagates per the harness), never completes normally after the lease fired.

- [ ] **Step 2: Run it red**

Run: `cd components/agent-service && python -m pytest tests/test_agent_orchestrator.py::test_lost_lease_aborts_the_run -q`
Expected: FAIL — `run() got an unexpected keyword argument 'lease'`.

- [ ] **Step 3: Wire the orchestrator** — in `agent/orchestrator.py`:

`admit()` becomes:

```python
@asynccontextmanager
async def admit(self) -> AsyncIterator["LaneLease"]:
    """Hold one admission-lane slot for the duration of the block,
    yielding the claim handle (ADR-017 D7): the run watches it — a lost
    lease aborts the run (never continue on a stolen slot). The claim
    wraps the WHOLE run (every stage inside it), so the slot releases on
    every exit path: return, error and cancellation alike. Saturation
    raises the typed :class:`AdmissionRefused` before the block is
    entered."""
    try:
        async with self._lane.acquire() as lease:
            yield lease
    except LaneBusyError as busy:
        raise AdmissionRefused(str(busy)) from busy
```

`run()` signature `async def run(self, request, sink=None, lease=None) -> RunUsageRecord`; inside, after `token = CancellationToken()`:

```python
# The lease watcher (ADR-017 D7): the claim's heartbeat resolves
# wait_lost when the slot was stolen or expired-past-claim; the run
# aborts through its own cancellation path — the token reaches the
# in-flight model call, the run unwinds as cancelled, never continuing
# on a slot another replica owns.
loss_watcher = None
if lease is not None:

    async def _abort_on_lease_loss() -> None:
        await lease.wait_lost()
        logger.error("agent run %s: the admission lease was lost; the run aborts", run_id)
        token.cancel()

    loss_watcher = asyncio.ensure_future(_abort_on_lease_loss())
```

and in the run's `finally` (the same place the memory persists set is drained — read the existing finally and add):

```python
if loss_watcher is not None:
    await cancel_and_join(loss_watcher)
```

(`cancel_and_join` from `agent.cancellation` — already imported by the module.)

- [ ] **Step 4: Wire the surface** — in `app.py`:
  1. Remove `from lane import AdmissionLane`; import the assembly builder: add `build_admission_lane` to the existing `from assembly import ...` line.
  2. `_build_orchestrator`: replace `lane = AdmissionLane.from_config(noagent)` with:

```python
lane = build_admission_lane(env)
```

  3. `runs()`: capture the lease from the admission context and pass it into the stream:

```python
admit_ctx = runtime.admit()
try:
    lease = await admit_ctx.__aenter__()
except AdmissionRefused as refused:
    ...  # unchanged 429
except LaneConfigError as broken:
    ...  # unchanged 503
```

  and every later `admit_ctx.__aexit__(...)` path stays as-is; `_run_stream(runtime, request, admit_ctx, lease)` — its `orchestrator.run(request, sink=events.put_nowait, lease=lease)`.

  4. Lifespan shutdown (after `drain_memory_persists()`): release any claim the process still holds:

```python
# The SIGTERM belt (ADR-018): the lane's leases release at run end; a
# claim the process still holds at shutdown (a run whose release write
# failed transiently) releases here, best-effort. A pod killed past its
# grace leaves its docs to lazy reclaim.
lane = getattr(runtime, "lane", None)
if lane is not None and hasattr(lane, "release_all"):
    try:
        await lane.release_all()
    except Exception:  # noqa: BLE001 - best-effort; the drain never masks the stop
        logger.warning("the shutdown lane release failed; lazy reclaim covers it")
```

  (Expose the lane on `RequestOrchestrator` as a read-only property `lane` — one line, `return self._lane` — so the surface reaches it without a second build.)

- [ ] **Step 5: Write the assembly builder** — in `assembly.py`, beside `build_memory_store`:

```python
def build_admission_lane(env=None):
    """The admission lane over the agent's own store (ADR-017 D7): the
    slot pool is the ``agentLaneSlots`` collection the migrate tier
    provisions, one bound shared by every replica. Built once per process
    at assembly; the collection is DEMANDED here (fail-closed 503 naming
    the migrations tier — the agent never creates schema). The store
    handle is the same factory the memory store uses (the agent's OWN
    database, the ``ARANGO_REQUEST_TIMEOUT_S`` client), so a store outage
    is the failure mode the agent already has."""
    from capabilities.adapters.lane import ArangoAdmissionLane
    from agent.config import NoAgentConfig

    source = os.environ if env is None else env
    config = NoAgentConfig.load(source)
    arango_config = ArangoConfig.load(source)
    store_factory = _arango_db_factory(arango_config, request_timeout=ARANGO_REQUEST_TIMEOUT_S)
    lane = ArangoAdmissionLane(
        store_factory(),
        slots=config.lane_slots,
        heartbeat_ms=config.lane_heartbeat_ms,
        lease_fresh_ms=config.lane_lease_fresh_ms,
    )
    lane.require_provisioned()
    return lane
```

(Module-top import of `ArangoAdmissionLane` is fine — the adapter imports no driver; keep the driver out of the adapter module. If the architecture test's LEAF classification needs the module listed, update the set — red-first.)

- [ ] **Step 6: Update the config surface** — `agent/config.py`: remove `lane_lock_path` field and its load line; add:

```python
# --- admission lane ---
lane_slots: int
lane_heartbeat_ms: int
lane_lease_fresh_ms: int
```

with load lines:

```python
slots = _env_int(source, "AGENT_LANE_SLOTS", 1)
heartbeat_ms = _env_int(source, "AGENT_LANE_HEARTBEAT_MS", 10_000)
fresh_ms = _env_int(source, "AGENT_LANE_LEASE_FRESH_MS", 60_000)
```

validation (`fresh > heartbeat`) lives in the adapter's constructor (Task 1) — the config surface stays a dumb reader; a bad pair refuses at assembly with the knobs named.

- [ ] **Step 7: Rewrite the broken-lane test** (`test_app_runs.py:186` region) — the flock's `LaneConfigError`-from-a-bad-path test becomes the store's demand failure: build the app's orchestrator with a lane whose `require_provisioned` raises `ValueError("the agent run store has no 'agentLaneSlots' collection: ...")` → the run surface answers `503 run_surface_unconfigured`. Use the file's existing app-build helpers; assert the 503 body names the migrations tier.

- [ ] **Step 8: Run the suite**

Run: `cd components/agent-service && python -m pytest tests/ -q`
Expected: PASS (the pre-existing suites over the swapped `LocalLane` included; `test_measurement_noagent_pipeline` unchanged — its `async with self._lane.acquire():` ignores the yield).

- [ ] **Step 9: Commit**

```bash
git add -A components/agent-service
git commit -m "feat(agent): the run surface carries the admission lease; a lost lease aborts the run"
```

### Task 3: Provisioning — the lane collection in the migrate tier

**Files:**
- Modify: `components/gov-chat-backend/scripts/run-store/manifest.json`
- Modify: `components/gov-chat-backend/scripts/run-store/000-provision-agent-store.js`
- Modify: `components/gov-chat-backend/__tests__/scripts/run-store-migration.test.js`

**Interfaces:**
- Produces: manifest schema `agentCollections` stays the GRANT list (now `["agentMemories", "agentLaneSlots"]`); new key `memoryCollections: ["agentMemories"]` names the collections that carry the memory-store's two indexes. The provisioning script applies the TTL+persistent indexes ONLY to `memoryCollections`; every `agentCollections` entry gets the collection + the rw grant.

- [ ] **Step 1: Write the failing test** — in `run-store-migration.test.js`, extend the manifest-shape assertions: `agentLaneSlots` is created and granted rw; the memory indexes (ttl `expires_at`, persistent `scope.user_id,created_at`) are NOT created on it. Read the existing test's mock shape first and extend it — the two loops at lines 175/232 iterate `agentCollections`; add the negative assertion for `agentLaneSlots` and the positive for `agentMemories`.

- [ ] **Step 2: Run red**

Run: `cd components/gov-chat-backend && npx jest __tests__/scripts/run-store-migration.test.js`
Expected: FAIL (the manifest lacks the lane entry / the script indexes everything).

- [ ] **Step 3: Implement** — manifest:

```json
{
  "_comment": "The agent run store's provisioning manifest (ADR-017 D2). Read by 000-provision-agent-store.js (the db-migrations hook Job / the compose one-shot). The agent-service does not read it at runtime: it DEMANDS the schema by name at assembly and refuses a misprovisioned store (components/agent-service/capabilities/adapters/memory.py, capabilities/adapters/lane.py) - so a drift between this file and the agent's demand fails the boot loudly instead of half-working.",
  "database": "genie-agent",
  "user": "agent-service",
  "passwordEnv": "AGENT_ARANGO_PASSWORD",
  "agentCollections": ["agentMemories", "agentLaneSlots"],
  "memoryCollections": ["agentMemories"]
}
```

Script: `ensureStoreSchema(systemDb, database, collections, memoryCollections)` — create every collection; apply the two memory indexes only for names in `memoryCollections`; `agentLaneSlots` carries NO index (claims are `_key` lookups; a TTL index would delete expired claim docs behind the TTL monitor's timing — the lazy reclaim is the claim's own conditional write instead, deterministic). Update the `up()` call site and the function's docstring.

- [ ] **Step 4: Run green** — `cd components/gov-chat-backend && npx jest __tests__/scripts/run-store-migration.test.js` → PASS.

- [ ] **Step 5: Commit**

```bash
git add components/gov-chat-backend/scripts/run-store components/gov-chat-backend/__tests__
git commit -m "feat(deploy): the run store provisions the admission lane's slot collection"
```

### Task 4: Chart — replicas 2 + PDB + stop grace + env rows + version bump

**Files:**
- Modify: `charts/genieai-umbrella/templates/services/agent-service.yaml` (floor, env rows, termination grace)
- Create: `charts/genieai-umbrella/templates/agent/pod-disruption-budget.yaml`
- Modify: `charts/genieai-umbrella/values.yaml` (agent.server.replicas 2 + sizing; laneSlots comment)
- Modify: `charts/genieai-umbrella/values.schema.json` (replicas minimum 2 + description)
- Modify: `charts/genieai-umbrella/Chart.yaml` (version 0.2.242 → 0.2.243, appVersion mirror)

- [ ] **Step 1: The template floor** — replace the single-replica fail (lines ~74-80) with:

```yaml
{{- /* The tier's HA posture (ADR-018 R1): the lane is a store-backed
  global bound (ADR-017 D7), so the single-replica pin is gone — the
  deployment serves TWO replicas with a PodDisruptionBudget
  (templates/agent/pod-disruption-budget.yaml), and every replica can
  carry the whole agent.laneSlots bound alone (the bound is global, not
  per-pod). HPA is deferred. */ -}}
{{- $replicas := int ($agentServer.replicas | default 2) -}}
{{- if lt $replicas 2 -}}
{{- fail "agent.server.replicas must be at least 2: the admission lane is a store-backed global bound (ADR-017 D7) and the posture is two replicas with a PodDisruptionBudget (ADR-018 R1)" -}}
{{- end -}}
```

(Use the computed `$replicas` at the deployment's `replicas:` field — read the template's deployment block and wire it, keeping the `| default 2` semantics in one place.)

- [ ] **Step 2: Env rows** — replace the two lane rows (lines ~380-381):

```yaml
(dict "name" "AGENT_LANE_SLOTS" "value" ($agent.laneSlots | default 1 | toString))
(dict "name" "AGENT_LANE_HEARTBEAT_MS" "value" ($agent.laneHeartbeatMs | default 10000 | toString))
(dict "name" "AGENT_LANE_LEASE_FRESH_MS" "value" ($agent.laneLeaseFreshMs | default 60000 | toString))
```

(`AGENT_LANE_LOCK_PATH` row DELETED — the knob is gone.)

- [ ] **Step 3: Termination grace** — the Deployment pod spec gains:

```yaml
# The stop grace covers ONE TURN (ADR-018): a French turn held its slot
# 47 s against Kubernetes's 30 s default, so a rollout would SIGKILL a
# mid-turn pod and strand its callers. 90 s covers the measured hold with
# margin; the run's own deadline bounds the worst case.
terminationGracePeriodSeconds: 90
```

- [ ] **Step 4: The PDB** — `templates/agent/pod-disruption-budget.yaml`:

```yaml
{{- /* The agent tier's PodDisruptionBudget (ADR-018 R1): the gate reads
  the ARITHMETIC, not presence — minAvailable is the resolved replica
  count minus one, so a voluntary eviction never takes the tier below one
  serving replica. The generator (templates/_lib/_pdb-generator.tpl)
  covers only services.* — the agent tier carries its own. */ -}}
{{- $agent := .Values.agent | default dict -}}
{{- if eq true (index $agent "enabled") -}}
{{- $agentServer := $agent.server | default dict -}}
{{- $replicas := int ($agentServer.replicas | default 2) -}}
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: {{ include "genieai-common.fullname" . }}-agent-service-pdb
  namespace: {{ .Release.Namespace }}
  labels:
    {{- include "genieai-common.labels" (dict "Chart" .Chart "Release" .Release "Values" .Values "component" "agent-service") | nindent 4 }}
spec:
  minAvailable: {{ sub $replicas 1 }}
  selector:
    matchLabels:
      genieai.io/component: agent-service
{{- end -}}
```

(Match the deployment's actual selector labels — read them from agent-service.yaml's pod template; `genieai.io/component: agent-service` appears at line 583 of the current template. If the selector uses `genieai-common.serviceSelector`, use that helper verbatim.)

- [ ] **Step 5: values.yaml** — `agent.server.replicas: 2` with the comment:

```yaml
    # The tier's HA posture (ADR-018 R1): TWO replicas with a
    # PodDisruptionBudget (minAvailable = replicas - 1). The admission
    # lane is a store-backed GLOBAL bound (ADR-017 D7) — the concurrency
    # cap does NOT multiply with replicas: N replicas share the
    # agent.laneSlots slots, so per-replica fairness is laneSlots /
    # replicas. Every replica can carry the whole bound alone. HPA is
    # deferred.
    replicas: 2
```

and `agent.laneSlots`'s comment gains the global-bound sentence (replacing the one-replica phrasing); add the two new values:

```yaml
  # The lane's lease heartbeat pair (ADR-017 D7, the topic-link pattern):
  # AGENT_LANE_HEARTBEAT_MS — how often a run renews its claim;
  # AGENT_LANE_LEASE_FRESH_MS — how long an unrenewed claim stays
  # unstealable (must exceed the heartbeat).
  laneHeartbeatMs: 10000
  laneLeaseFreshMs: 60000
```

(schema: add both under `agent.properties` as integers with minimum 1 — read the existing `agent` schema block's shape and extend it, keeping `additionalProperties: false` satisfied.)

- [ ] **Step 6: values.schema.json** — `agent.server.replicas`: `"minimum": 2`, description:

```json
"Pod count for the agent service. The floor is TWO (ADR-018 R1): the admission lane is a store-backed global bound (ADR-017 D7), so replicas do not multiply the bound, and the posture is two replicas behind a PodDisruptionBudget."
```

- [ ] **Step 7: Chart.yaml** — `version: 0.2.243`, `appVersion: 0.2.243`.

- [ ] **Step 8: Render gates** (K8s-WORKFLOW):

```bash
helm dependency update charts/genieai-umbrella
helm lint --strict charts/genieai-umbrella/
rtk proxy helm template genieai charts/genieai-umbrella/ -n genieai \
  --api-versions opentelemetry.io/v1beta1/OpenTelemetryCollector \
  --set data.keycloak.failOnPlaceholderSecrets=false \
  --set data.keycloak.adminEmail=ci-render@example.org \
  --set data.keycloak.smtp.from=no-reply@ci.invalid \
  --set data.keycloak.smtp.host=smtp.invalid \
  --set data.keycloak.smtp.port=587 \
  --set data.keycloak.smtp.starttls=true \
  --set ingress.host=ci-render.local \
  --set agent.enabled=true --set agent.server.runtimeId=deep-agents \
  > /tmp/rendered-agent.yaml
```

(Adjust the runtime pair to the values the chart requires — the render refuses a missing runtime by design; use the pair `values.yaml` documents. If the render needs the okf/gpu pairs too, follow the render-base-flags file `charts/ci/render-base-flags`.) Assertions on the render: the agent Deployment has `replicas: 2` + `terminationGracePeriodSeconds: 90`; the PDB exists with `minAvailable: 1`; the env carries `AGENT_LANE_HEARTBEAT_MS`/`AGENT_LANE_LEASE_FRESH_MS` and NOT `AGENT_LANE_LOCK_PATH`; `grep -c "agentLaneSlots"` absent (no schema in the chart — the migrate Job renders with the manifest from the backend image).

Also render with `--set agent.server.replicas=1` → expect the fail message; `--set agent.server.replicas=3` → PDB `minAvailable: 2`.

- [ ] **Step 9: Commit**

```bash
git add charts/genieai-umbrella
git commit -m "feat(charts): the agent tier serves two replicas with a PDB over the store-backed lane (0.2.243)"
```

### Task 5: Compose + Ansible + env template forwarding

**Files:**
- Modify: `docker-compose.yaml` (agent-service env rows ~1664-1670; `stop_grace_period`)
- Modify: `deploy/ansible/templates/env.j2` (rows ~600-610)
- Modify: `env` (template rows ~1555-1562)

- [ ] **Step 1: compose env rows** — replace the two lane rows:

```yaml
      - AGENT_LANE_SLOTS=${AGENT_LANE_SLOTS:-1}
      # The lease heartbeat pair (ADR-017 D7): how often a run renews its
      # store claim, and how long an unrenewed claim stays unstealable
      # (must exceed the heartbeat).
      - AGENT_LANE_HEARTBEAT_MS=${AGENT_LANE_HEARTBEAT_MS:-10000}
      - AGENT_LANE_LEASE_FRESH_MS=${AGENT_LANE_LEASE_FRESH_MS:-60000}
```

and the block comment: the pool is the GLOBAL bound in the agent's store (ADR-017 D7) — replicas share it.

- [ ] **Step 2: compose stop grace** — the agent-service service block gains ( beside `cap_drop`/`security_opt`, the compose-mode key):

```yaml
    # The stop grace covers ONE TURN (ADR-018): a French turn held its
    # slot 47 s against docker's 10 s default stop timeout, so a stack
    # redeploy would kill a mid-turn run. The chart's
    # terminationGracePeriodSeconds carries the same number.
    stop_grace_period: 90s
```

(`deploy.replicas: ${AGENT_ENABLED:-0}` stays the compose activation gate — 0/1, unchanged; the multi-replica posture is the chart's.)

- [ ] **Step 3: ansible env.j2** — mirror the same three rows (drop `agent_lane_lock_path`, add `agent_lane_heartbeat_ms`/`agent_lane_lease_fresh_ms` with the same defaults), comment updated.

- [ ] **Step 4: root `env` template** — replace the `AGENT_LANE_LOCK_PATH` row with the two new commented rows (same defaults).

- [ ] **Step 5: Gates** — `cd tests/config-validator && npm test` (the D18 gates: if the validator pins the agent knob set, add the two rows there — red-first); `bash -n` compose embedded blocks ride CI; locally run the config-validator suite.

- [ ] **Step 6: Commit**

```bash
git add docker-compose.yaml deploy/ansible/templates/env.j2 env tests/config-validator
git commit -m "feat(deploy): compose and ansible carry the lane's lease heartbeat knobs and the stop grace"
```

### Task 6: Docs + CHANGELOG

**Files:**
- Modify: `CHANGELOG.md` (one `Unreleased/Added` entry)
- Modify: `docs/agent-budget-deadline-pairs.md` (the lane row + the flock paragraph)
- Modify: `site/content/en/docs/operate/scaling.md` (the agent row, if it names the single-replica contract)
- Modify: `components/agent-service/CLAUDE.md`, `components/agent-service/agent/CLAUDE.md` (the flock/single-replica contract lines — `lane.py` module row, the "Single-replica contract" paragraph, the admission bullet)

- [ ] **Step 1: CHANGELOG entry** (user/deployer perspective; `#2406` in `Fixed`-style attribution is an `Added` feature — one entry):

```markdown
- **The agent's admission lane moves into the agent's own database, and the tier serves two replicas (#2406, ADR-017 D7+D8, ADR-018 R1).** The flock-over-/tmp slot pool was a PER-POD bound: a second replica would silently double the global concurrency cap, so the chart forbade scaling past one pod. The pool now lives in the agent's ArangoDB store (`agentLaneSlots`, provisioned by the store migrations — run them before starting the new agent image): a run claims a slot by conditional write, renews it on a heartbeat, and a run whose lease was lost aborts instead of continuing on a stolen slot; an expired claim is reclaimed lazily at claim time (no reaper). The 429 semantics become honest across replicas. The chart floors `agent.server.replicas` at 2 with a PodDisruptionBudget (`minAvailable = replicas - 1`), carries a 90-second stop grace so a rollout lets the current turn finish (compose: `stop_grace_period`; the same number on both), and the sizing guidance is `agent.laneSlots` = the GLOBAL bound (`per-replica fairness = laneSlots / replicas`). New knobs `AGENT_LANE_HEARTBEAT_MS` (10000) / `AGENT_LANE_LEASE_FRESH_MS` (60000); `AGENT_LANE_LOCK_PATH` is GONE — remove it from your env. Accepted residual, named: a store-credential-holding attacker can claim every slot (subsumed by owning the data).
```

- [ ] **Step 2: budget/deadline doc** — `docs/agent-budget-deadline-pairs.md` line 56's row becomes `AGENT_LANE_SLOTS, AGENT_LANE_HEARTBEAT_MS, AGENT_LANE_LEASE_FRESH_MS`; the flock paragraph (~144-165) rewritten: the store pool, the global bound, lazy reclaim, the sizing guidance (per-replica fairness).

- [ ] **Step 3: scaling doc + service CLAUDE.md files** — replace the flock/single-replica contract sentences with the store-backed/global-bound/two-replica posture. Keep it to the lines that would otherwise LIE; no reorganization.

- [ ] **Step 4: Commit**

```bash
git add CHANGELOG.md docs/agent-budget-deadline-pairs.md site/content/en/docs/operate/scaling.md components/agent-service/CLAUDE.md components/agent-service/agent/CLAUDE.md
git commit -m "docs: the admission lane is store-backed; the tier serves two replicas"
```

### Task 7: Local validation + gates

- [ ] **Step 1: Full agent-service suite** — `cd components/agent-service && python -m pytest tests/ -q` (CI parity command). PASS required.

- [ ] **Step 2: Backend provisioning suite** — `cd components/gov-chat-backend && npx jest __tests__/scripts/run-store-migration.test.js`. PASS.

- [ ] **Step 3: Config validator** — `cd tests/config-validator && npm test`. PASS (or extended, if the gates pin the knob set).

- [ ] **Step 4: Helm gates** — `helm lint --strict` + the Task 4 render assertions re-run on the final tree.

- [ ] **Step 5: Live posture check (conditional)** — the ADR-018 measured row ("a pod killed under load, no refusal beyond the bound") needs a running cluster with the new images. The seat runs on the forge pod: the SHARED k3s stack exists; per the global rules ONE stack, no private deployment, node budget checked first (`kubectl top nodes`). IF a window exists (no concurrent run, budget fits): build/push the two dev images to the registry `tmp/` namespace (tags `mr-2406-<sha>`), repoint ONLY the agent workload on the shared stack, run the kill-under-load row, RESTORE the declared baseline, delete everything created, VERIFY gone. If NO window exists: report the gap explicitly, file the follow-up note in the MR description (the row belongs to the merge-gate E2E, #2461), do NOT improvise a private deployment.

- [ ] **Step 6: Final commit** (if any fixup), then the review protocol takes over (global `/code-review` per Addition 8).

## Self-Review

- Spec coverage: claim-by-conditional-write (Task 1), heartbeat renewal + owner-token conditionality (Task 1 `_heartbeat`), lost-lease abort (Tasks 1–2), lazy reclaim / no reaper / no TTL index (Tasks 1, 3), release at run end (Task 1), SIGTERM release + stop grace (Tasks 2, 4, 5), 429 global (Task 1 fake test), chart floor lift + replicas 2 + PDB arithmetic (Task 4), schema floor (Task 4), sizing guidance (Tasks 4, 6), measured row (Task 7 Step 5, conditional), knob forwarding everywhere (Tasks 4, 5), CHANGELOG (Task 6). Client-side waiting message = explicitly OUT (separate frontend slice, per the issue comment).
- Placeholder scan: none — every code block is the real shape; two implementer-verification notes are marked (fake/AQL binding-name sync; python-arango `error_code` attribute) with the contract stated either way.
- Type consistency: `LocalLane`/`ArangoAdmissionLane` implement the same port; `run(..., lease=None)` matches the test in Task 2; manifest keys match between Task 3's test and JSON.
