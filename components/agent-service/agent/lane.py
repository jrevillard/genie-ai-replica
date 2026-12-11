# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The admission lane's port: the slot the run holds, the claim handle a
lost lease is observable through, and the refusal.

The pool lives in the agent's own store (ADR-017 D7: the slot pool is a
conditional-write collection the deployment's migrate tier provisions), so
its implementation is a leaf adapter
(``capabilities/adapters/lane.py``). What the core needs is the shape it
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
    """The lane's lock path cannot be opened or locked: a configuration or
    OS defect, never saturation.

    Raised for every lock-path failure that is NOT a busy answer (the flock
    contention pair ``EWOULDBLOCK``/``EAGAIN``, and the transient ``EINTR``
    interruption, both stay the busy signal): a missing parent directory,
    an unusable or pre-planted path (``ENOENT``, ``EISDIR``, ``ELOOP``,
    ``EACCES``), a ``flock`` error of any other class. The run surface maps
    it to the defined configuration answer (the 503 naming the knob and the
    errno class — the path stays in the server log) — an operator chasing a
    bad ``AGENT_LANE_LOCK_PATH`` must never
    be told the lane is saturated, and a genuinely held lane must never
    report one (#2278).

    ``knob`` names the configuration surface the defect lives under, when
    one exists (the lock-path knob for an ``os.open`` failure). A host-side
    lock failure of another class carries none — the surface must not send
    the operator to a knob that cannot fix it. ``reason`` is the errno-class
    detail the HTTP body carries INSTEAD of the full message: the message
    names the absolute lock path (the server log's diagnosis), the body
    must not leak it to the caller.
    """

    def __init__(self, message: str, knob: str | None = None, reason: str = "") -> None:
        super().__init__(message)
        self.knob = knob
        self.reason = reason


class Lane(Protocol):
    """One slot for the duration of the block; a refusal when none is free."""

    def acquire(self) -> AbstractAsyncContextManager[LaneLease]: ...
