# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The admission lane's port: the slot the run holds, the claim handle a
lost lease is observable through, and the refusal.

The pool lives in the agent's own store (ADR-017 D7: the slot pool is a
conditional-write collection the deployment's migrate tier provisions), so
its implementation is a leaf adapter
(``capabilities/adapters/arangodb/lane.py``). What the core needs is the shape it
exchanges — one slot for the duration of the run, a claim handle whose
loss the run can observe, and the typed refusal it answers.
"""

from contextlib import AbstractAsyncContextManager
from typing import Protocol


class LaneLease(Protocol):
    """The claim a run holds; observable loss (ADR-017 D7).

    A lease whose renewal stopped matching — the slot was stolen or
    expired past its claim window — resolves ``wait_lost``: the run
    aborts through its own cancellation path, never continuing on a slot
    another replica owns."""

    async def wait_lost(self) -> None:
        """Resolve when the lease was lost; never resolves while held."""
        ...


class LaneBusyError(RuntimeError):
    """Every lane slot is held; the run is refused before any stage runs.

    A typed refusal, not an exception-shaped retry hint: the caller answers
    saturation (deployed shape: the 429 the dataprep lane answers), never
    queues. ``asyncio.CancelledError`` never becomes one — it is a
    ``BaseException`` and the acquisition does not catch it.
    """


class LaneConfigError(RuntimeError):
    """The lane could not write its claim to the store: a configuration or
    store defect, never saturation.

    Raised for every claim-time store failure that is NOT the busy answer
    (the unique-constraint violation stays the held-slot signal; the
    heartbeat's renewals retry instead of raising — an outage mid-run is
    the failure mode the store already owns). The run surface maps it to
    the defined configuration answer (the 503) — an operator whose store
    is unreachable must never be told the lane is saturated, and a
    genuinely held lane must never report one (#2278).

    ``knob`` names the configuration surface the defect lives under, when
    one exists — today always ``None``: a store outage is no knob's defect,
    and the surface must not send the operator to a knob that cannot fix
    it. ``reason`` is the failure-class detail the HTTP body carries
    INSTEAD of the full message: the message names the store's diagnosis
    (the server log's line), the body carries only the class.
    """

    def __init__(self, message: str, knob: str | None = None, reason: str = "") -> None:
        super().__init__(message)
        self.knob = knob
        self.reason = reason


class Lane(Protocol):
    """One slot for the duration of the block; a refusal when none is free."""

    def acquire(self) -> AbstractAsyncContextManager[LaneLease]: ...

    async def release_all(self) -> None:
        """Best-effort release of every claim this lane still holds — the
        shutdown drain's belt (ADR-018): a claim whose run-end release
        write failed transiently gets a second chance at SIGTERM; a pod
        killed past its grace leaves its docs to lazy reclaim."""
        ...
