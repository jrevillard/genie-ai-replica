# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The admission lane's port: the slot the run holds, and the refusal.

The pool itself takes file locks on the host filesystem, so its
implementation is host infrastructure (``lane.py`` at the service root). What
the core needs is the shape it exchanges — one slot for the duration of the
run — and the typed refusal it answers.
"""

from contextlib import AbstractAsyncContextManager
from typing import Protocol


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
    path) — an operator chasing a bad ``AGENT_LANE_LOCK_PATH`` must never
    be told the lane is saturated, and a genuinely held lane must never
    report one (#2278).
    """


class Lane(Protocol):
    """One slot for the duration of the block; a refusal when none is free."""

    def acquire(self) -> AbstractAsyncContextManager[None]: ...
