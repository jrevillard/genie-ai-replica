# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The memory store's adapter (ADR agentic-011 §3): the deployment's
database carries the agent's memory.

The adapter owns the platform's rules: the collection and its indexes
(ensured once, idempotently, at the first call), the AQL, the stored doc
shape, the TTL stamp and the per-user cap eviction. The TTL and the cap
are ITS configuration (read once at build from the deployment's knobs);
the per-call budget bounds each call's deadline — the same vocabulary
every tool runs under (ADR §6).

One stored doc is one memory item's durable shape: the item's own fields
(``kind``, ``text``, ``provenance``, ``scope``) plus the two storage
stamps (``created_at``, ``expires_at``). A stored doc that no longer
validates as an item is skipped, not served — a drifted doc is the store's
defect, and the recall lives.

The expiry is enforced on BOTH axes: the recall filter never serves an
expired doc, and the TTL index lets the platform retire expired docs of
users who never write again — a scope cannot grow without bound (ADR §5)
even for the user who churned. A write is TWO statements regardless of the
item count — one batched INSERT, one prune per writer — so the leg's
deadline window count never scales with the batch.
"""

import asyncio
import time
from collections.abc import Callable

from capabilities.contract import OperationBudget, run_within_deadline
from capabilities.memory import MemoryItem

_COLLECTION = "agentMemories"
_TTL_FIELD = "expires_at"


class ArangoMemoryStore:
    """Implements the memory port over one database handle."""

    def __init__(
        self,
        db,
        *,
        ttl_s: int,
        max_per_scope: int,
        now: Callable[[], float] = time.time,
    ) -> None:
        self._db = db
        self.ttl_s = ttl_s
        self.max_per_scope = max_per_scope
        self._collection = _COLLECTION
        self._now = now
        self._ready = False
        # The bootstrap's serialization: two first calls racing (the
        # admission lane allows concurrency > 1) must not both create the
        # collection — the loser would take the driver's collection-exists
        # error and report a phantom store outage for no outage.
        self._ensure_lock = asyncio.Lock()

    async def recall(self, user_id: str, limit: int, budget: OperationBudget) -> tuple[MemoryItem, ...]:
        """The user's unexpired items, newest first, never more than
        ``limit`` — the LIMIT the caller asked for IS the bound (the
        budget bounds the deadline, not the volume)."""
        await self._ensure_ready(budget)
        query = (
            f"FOR d IN {self._collection} "
            "FILTER d.scope.user_id == @user_id AND d.expires_at > @now "
            "SORT d.created_at DESC "
            "LIMIT @limit "
            "RETURN d"
        )
        rows = await self._within_deadline(
            lambda: asyncio.to_thread(
                self._db.aql.execute,
                query,
                bind_vars={"user_id": user_id, "now": self._now(), "limit": limit},
            ),
            budget,
        )
        # The cursor materializes OFF the event loop: past the first page
        # the driver fetches with blocking calls, and those must never run
        # on the loop. (The fetch sits deliberately OUTSIDE the deadline
        # window — the execute call is what the budget bounds, and the
        # volume bounds here keep a cursor to about one page; a stalled
        # page-2 fetch holds the leg, fail-soft, until the driver's own
        # timeouts. Do not "fix" this by looping under the deadline: the
        # deadline is the execute call's, not the materialization's.)
        materialized = await asyncio.to_thread(lambda: list(rows or []))
        items: list[MemoryItem] = []
        for row in materialized:
            try:
                # The stored doc is the item's fields PLUS the two storage
                # stamps; the item validates its OWN fields, and a doc
                # missing one of them skips (the drift case).
                items.append(
                    MemoryItem.model_validate({key: row[key] for key in ("kind", "text", "provenance", "scope")})
                )
            except Exception:  # noqa: BLE001 — one drifted doc skips, recall lives
                continue
        return tuple(items)

    async def write(self, items: tuple[MemoryItem, ...], budget: OperationBudget) -> None:
        """Persist the items — ONE batched INSERT regardless of the count,
        so a batch pays one round trip and one deadline window — then
        prune the writers' compartments in ONE statement per writer: the
        keep list and the REMOVE run under the query's own snapshot, so a
        concurrent insert cannot fall into the window between "read the
        keep list" and "delete the rest"."""
        await self._ensure_ready(budget)
        now = self._now()
        batch = items[: budget.max_results]
        if batch:
            docs = [
                {
                    "kind": item.kind.value,
                    "text": item.text,
                    "provenance": item.provenance.model_dump(mode="json"),
                    "scope": item.scope.model_dump(mode="json"),
                    "created_at": now,
                    "expires_at": now + self.ttl_s,
                }
                for item in batch
            ]
            await self._within_deadline(
                lambda: asyncio.to_thread(
                    self._db.aql.execute,
                    f"FOR d IN @docs INSERT d INTO {self._collection}",
                    bind_vars={"docs": docs},
                ),
                budget,
            )
        # Every WRITER's compartment is pruned, not only the batch's —
        # a writer whose items were sliced off still gets its expired
        # docs swept and its cap enforced.
        for user_id in sorted({item.scope.user_id for item in items}):
            await self._within_deadline(
                lambda user_id=user_id: asyncio.to_thread(
                    self._db.aql.execute,
                    f"LET keep = (FOR x IN {self._collection} FILTER x.scope.user_id == @user_id "
                    "SORT x.created_at DESC LIMIT @cap RETURN x._id) "
                    f"FOR d IN {self._collection} FILTER d.scope.user_id == @user_id "
                    f"AND (d.expires_at <= @now OR d._id NOT IN keep) REMOVE d IN {self._collection}",
                    bind_vars={"user_id": user_id, "cap": self.max_per_scope, "now": now},
                ),
                budget,
            )

    async def _ensure_ready(self, budget: OperationBudget) -> None:
        """The collection and its indexes, ensured once (idempotent): the
        store creates what it needs at the first call — a deployment that
        flips the feature on never serves a silent no-op store. The TTL
        index retires expired docs; the compound index serves the recall's
        filter-and-sort and the prune's filter (both stay bounded to ONE
        user's compartment instead of scanning every user's). A failed
        ensure keeps the retry flag down: the next call tries again, and
        this call's failure propagates to the fail-soft wrapper. Concurrent
        first calls take the ensure lock — one bootstrap, not a race."""
        if self._ready:
            return
        async with self._ensure_lock:
            if self._ready:
                return

            def _ensure() -> None:
                if not self._db.has_collection(self._collection):
                    self._db.create_collection(self._collection)
                collection = self._db.collection(self._collection)
                existing = collection.indexes()
                if not any(index.get("type") == "ttl" and index.get("fields") == [_TTL_FIELD] for index in existing):
                    collection.add_ttl_index(fields=[_TTL_FIELD], expiry_time=0)
                if not any(
                    index.get("type") == "persistent" and index.get("fields") == ["scope.user_id", "created_at"]
                    for index in existing
                ):
                    collection.add_persistent_index(fields=["scope.user_id", "created_at"])

            await self._within_deadline(lambda: asyncio.to_thread(_ensure), budget)
            self._ready = True

    async def _within_deadline(self, make_work, budget: OperationBudget):
        """The store's call under the budget's deadline.

        The DEADLINE is the contract's (``run_within_deadline``); the
        CARRIER is this adapter's: a breach travels as a plain
        ``TimeoutError``, NOT as a transient failure — the memory leg
        fails soft one level up, in ``agent/memory.py``, where the recall
        degrades to no memory and the write is logged, never raised.
        """
        return await run_within_deadline(make_work, budget)
