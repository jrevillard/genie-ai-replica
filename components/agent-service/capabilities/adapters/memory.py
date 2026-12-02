# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The memory store's adapter (ADR agentic-011 §3): the deployment's
database carries the agent's memory.

The adapter owns the platform's rules: the collection, the AQL, the
stored doc shape, the TTL stamp and the per-user cap eviction. The TTL and
the cap are ITS configuration (read once at build from the deployment's
knobs); the per-call budget bounds each call's deadline and result volume
— the same vocabulary every tool runs under (ADR §6).

One stored doc is one memory item's durable shape: the item's own fields
(``kind``, ``text``, ``provenance``, ``scope``) plus the two storage
stamps (``created_at``, ``expires_at``). A stored doc that no longer
validates as an item is skipped, not served — a drifted doc is the store's
defect, and the recall lives.
"""

import asyncio
import time
from collections.abc import Callable

from capabilities.contract import OperationBudget
from capabilities.memory import MemoryItem


class ArangoMemoryStore:
    """Implements the memory port over one database handle."""

    def __init__(
        self,
        db,
        *,
        ttl_s: int,
        max_per_scope: int,
        collection: str = "agentMemories",
        now: Callable[[], float] = time.time,
    ) -> None:
        self._db = db
        self.ttl_s = ttl_s
        self.max_per_scope = max_per_scope
        self._collection = collection
        self._now = now

    async def recall(self, user_id: str, limit: int, budget: OperationBudget) -> tuple[MemoryItem, ...]:
        """The user's unexpired items, newest first, never more than the
        smaller of ``limit`` and the budget's result count."""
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
                bind_vars={"user_id": user_id, "now": self._now(), "limit": min(limit, budget.max_results)},
            ),
            budget,
        )
        items: list[MemoryItem] = []
        for row in rows or []:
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

    async def write(self, items: tuple[MemoryItem, ...], budget: OperationBudget) -> int:
        """Persist the items, then prune the writer's compartments: the
        expired entries go, and the user's timeline keeps its newest
        ``max_per_scope``. The count reports what was INSERTed."""
        inserted = 0
        now = self._now()
        for item in items[: budget.max_results]:
            doc = {
                "kind": item.kind.value,
                "text": item.text,
                "provenance": item.provenance.model_dump(mode="json"),
                "scope": item.scope.model_dump(mode="json"),
                "created_at": now,
                "expires_at": now + self.ttl_s,
            }
            await self._within_deadline(
                lambda doc=doc: asyncio.to_thread(
                    self._db.aql.execute,
                    f"INSERT @doc INTO {self._collection}",
                    bind_vars={"doc": doc},
                ),
                budget,
            )
            inserted += 1
        for user_id in sorted({item.scope.user_id for item in items}):
            keep = await self._within_deadline(
                lambda user_id=user_id: asyncio.to_thread(
                    self._db.aql.execute,
                    f"FOR x IN {self._collection} FILTER x.scope.user_id == @user_id "
                    "SORT x.created_at DESC LIMIT @cap RETURN x._id",
                    bind_vars={"user_id": user_id, "cap": self.max_per_scope},
                ),
                budget,
            )
            await self._within_deadline(
                lambda user_id=user_id, keep=keep: asyncio.to_thread(
                    self._db.aql.execute,
                    f"FOR d IN {self._collection} FILTER d.scope.user_id == @user_id "
                    f"AND (d.expires_at <= @now OR d._id NOT IN @keep) REMOVE d IN {self._collection}",
                    bind_vars={"user_id": user_id, "now": now, "keep": list(keep or [])},
                ),
                budget,
            )
        return inserted

    async def _within_deadline(self, make_work, budget: OperationBudget):
        async with asyncio.timeout(budget.timeout_ms / 1000):
            return await make_work()
