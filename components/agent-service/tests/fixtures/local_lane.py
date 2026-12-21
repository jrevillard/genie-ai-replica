# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The in-process lane the suites wire into the orchestrator: the test
double for the store adapter (the port's shape, a counting acquire, a
never-lost lease). Lives in the test tree — production wires the
ArangoDB-backed adapter; nothing here imports it.
"""

import asyncio
from contextlib import asynccontextmanager

from agent.lane import LaneBusyError


class _LocalLease:
    """A lease that is never lost (a local hold cannot be stolen)."""

    async def wait_lost(self) -> None:
        await asyncio.Event().wait()


class LocalLane:
    """One slot per acquisition, bounded by ``slots``; releases on exit —
    the same contract the store adapter serves, without the store. A full
    lane REFUSES with the typed saturation error — never queues (the
    admission contract is refusal, the same answer every mode serves)."""

    def __init__(self, slots: int) -> None:
        self._slots = slots
        self._sem = asyncio.Semaphore(slots)

    @asynccontextmanager
    async def acquire(self):
        if self._sem.locked():
            raise LaneBusyError(
                f"the admission lane is saturated: all {self._slots} slots are held; the run is refused"
            )
        await self._sem.acquire()
        try:
            yield _LocalLease()
        finally:
            self._sem.release()

    async def release_all(self) -> None:
        """Nothing to release: a local hold cannot outlive its context
        exit (the port's shutdown-belt shape, implemented for the port)."""
        return None
