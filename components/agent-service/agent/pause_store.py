# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pause store's port (ADR agentic-017 D3): the paused segment's
continuation lives in the agent's own run store, keyed by pause_id.

The CORE decides through this port and never reaches a store client; the
leaf adapter (``capabilities/adapters/arangodb/pause.py``) implements it.
The record's ``blob`` is opaque to the port — the serialized continuation
the core handed over, whatever at-rest form the adapter keeps. Single-use
is ``consume``'s conditional flip keyed by the mint nonce: the caller that
loses the race reads ``False``. ``expires_at`` is the record's lifecycle
bound — the pause lifetime plus :data:`PAUSE_RECORD_GRACE_S` — and the
erasure of the records past it is the store's own TTL mechanism (ADR-018
T9: consumed or not, no record outlives it; the copy that does is the
tool-call audit's, slice 9).
"""

from dataclasses import dataclass
from typing import Protocol, runtime_checkable

PAUSE_RECORD_GRACE_S = 3600
"""The bounded margin the stored pause outlives its own lifetime by
(ADR-018 T9: the record's TTL is the pause lifetime plus a bounded grace).
Past ``minted_at + lifetime_s + grace`` (the record's ``expires_at``, stored
verbatim at mint) the store's TTL index erases it; before it, a resume is
judged on the record's ``minted_at``/``lifetime_s`` alone — the grace only
decides erasure, never validity."""


@dataclass(frozen=True)
class PauseRecord:
    """One stored pause: the envelope of the continuation at rest.

    ``user_binding`` is minted from the validated bearer's ``iss#sub``
    composite (ADR-017 D3) — never a body assertion. ``nonce`` is the mint
    nonce the continuation's idempotency keys derive from; the consume is
    keyed by it. ``blob`` is the serialized continuation in the form the
    adapter stores (the at-rest transformation is the adapter's).
    """

    pause_id: str
    blob: str
    nonce: str
    user_binding: str
    minted_at: float
    lifetime_s: int
    expires_at: float
    consumed: bool = False
    # The record's consume timestamp is AUDIT DATA AT REST only (the AQL
    # flips write it; the port carries no reader — the gate judges
    # ``consumed`` alone), so it is deliberately not a field here.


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
    resume, consume once. ``unconsume`` is the cancellation re-arm — the
    one way a consumed pause becomes decidable again, keyed by the same
    mint nonce (a caller that never held the nonce cannot re-arm)."""

    def require_provisioned(self) -> None: ...

    async def save(self, record: PauseRecord) -> None: ...

    async def load(self, pause_id: str) -> PauseRecord | None: ...

    async def consume(self, pause_id: str, nonce: str) -> bool: ...

    async def unconsume(self, pause_id: str, nonce: str) -> bool: ...


__all__ = [
    "PAUSE_RECORD_GRACE_S",
    "PauseCorrupt",
    "PauseRecord",
    "PauseUnavailable",
    "PauseStore",
]
