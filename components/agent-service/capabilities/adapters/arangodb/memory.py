# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The memory store's adapter (ADR agentic-011 §3): the deployment's
database carries the agent's memory.

The adapter owns the platform's rules: the AQL, the stored doc shape, the
TTL stamp and the per-user cap eviction. The TTL and the cap are ITS
configuration (read once at build from the deployment's knobs); the
per-call budget bounds each call's deadline — the same vocabulary every
tool runs under (ADR §6).

The COLLECTION and its indexes are NOT the adapter's: the deployment's
migrate tier provisions them (ADR-017 D2), and the adapter demands what it
needs at construction, failing fast with the missing piece named. The
agent never creates schema in a store it does not own at runtime: a
lazy ensure hides a misprovisioned deployment behind a root-privileged
write that only succeeds by accident of privilege.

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

    def require_provisioned(self) -> None:
        """Demand the store's schema, fail fast with the gap named.

        The deployment's migrate tier creates the collection and its two
        indexes (ADR-017 D2); a deployment missing them is MISPROVISIONED,
        and a run against it must say so by name instead of degrading to a
        silent no-op store. Called by the assembly at build time (the boot
        of the run surface), never per request: the schema is static for
        the process life.
        """

        def unusable(failure: Exception) -> ValueError:
            # The database itself missing, an auth refusal, an unreachable
            # server: all are "the store this credential names is not
            # there", and the boot must say so by name rather than leak a
            # driver exception. The next request retries (the runtime is
            # not cached on a failed build), so a transient outage heals.
            return ValueError(
                f"the agent run store is not usable ({type(failure).__name__}: {failure}): "
                "the deployment's migrate tier provisions the store (ADR-017 D2) - "
                "run the migrations for this deployment before starting the agent"
            )

        try:
            exists = self._db.has_collection(self._collection)
        except Exception as failure:  # noqa: BLE001 - any driver failure is the store's absence
            raise unusable(failure) from failure
        if not exists:
            raise ValueError(
                f"the agent run store has no {self._collection!r} collection: "
                "the deployment's migrate tier provisions it (ADR-017 D2) - "
                "run the migrations for this deployment before starting the agent"
            )
        try:
            indexes = self._db.collection(self._collection).indexes()
        except Exception as failure:  # noqa: BLE001 - same rule as the read above
            # A connection loss or an auth refusal between the two reads is
            # the same "store not usable" the collection read converts; a
            # driver exception escaping here would reach the run surface as
            # an unmapped 500 instead of the named 503.
            raise unusable(failure) from failure
        missing = [
            name
            for name, wanted in (
                ("ttl", lambda index: index.get("type") == "ttl" and index.get("fields") == [_TTL_FIELD]),
                (
                    "persistent",
                    lambda index: (
                        index.get("type") == "persistent" and index.get("fields") == ["scope.user_id", "created_at"]
                    ),
                ),
            )
            if not any(wanted(index) for index in indexes)
        ]
        if missing:
            raise ValueError(
                f"the agent run store's {self._collection!r} collection is missing its "
                f"{', '.join(missing)} index(es): the deployment's migrate tier creates them "
                "(ADR-017 D2) - run the migrations for this deployment before starting the agent"
            )

    async def recall(self, user_id: str, limit: int, budget: OperationBudget) -> tuple[MemoryItem, ...]:
        """The user's unexpired items, newest first, never more than
        ``limit`` — the LIMIT the caller asked for IS the bound (the
        budget bounds the deadline, not the volume)."""
        query = (
            f"FOR d IN {self._collection} "
            "FILTER d.scope.user_id == @user_id AND d.expires_at > @now "
            "SORT d.created_at DESC "
            "LIMIT @limit "
            "RETURN d"
        )
        rows = await run_within_deadline(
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
        # A driver that answers no cursor at all is an EMPTY answer, never a
        # TypeError (the old `rows or []` tolerated None, but its truthiness
        # read the cursor's __len__).
        if rows is None:
            rows = ()
        # Iteration, never list(): its length hint reads the cursor's __len__.
        materialized = await asyncio.to_thread(lambda: [row for row in rows])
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
            await run_within_deadline(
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
            await run_within_deadline(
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
