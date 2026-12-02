# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The admission lane — the flock slot-pool idiom.

Host infrastructure: the pool takes file locks on the host filesystem, so
the implementation lives beside the composition root. The core names the port
(:class:`noagent.lane.Lane`) and the refusal
(:class:`noagent.lane.LaneBusyError`), never this class.

Ported from the dataprep ingest-lane
(``genieai_dataprep_microservice.py:118-147``): N slot files derived from one
base path (slot 0 keeps the base name; slot i lives at ``<base>.i``), each
opened ``O_WRONLY | O_CREAT`` with ``O_NOFOLLOW`` and mode 0600, locked
non-blocking exclusive. A run claims any FREE slot; when every slot is held
the run is REFUSED with the typed :class:`LaneBusyError` BEFORE any stage
runs — refusal, never queueing.

The lock file handle is the slot: it travels with the acquisition and its
close releases the kernel lock on every exit path — return, exception and
cancellation alike (the handle is closed in ``finally``, and a cancellation
delivered while the slot is being claimed releases it too).

The deployment contract runs agent-service at exactly one
replica (flag-gated 0/1), so this intra-container pool IS the global bound;
scaling beyond one replica requires an explicitly shared coordination
mechanism (deferred). ``fcntl`` is POSIX-only: on a checkout
without it (Windows dev) the pool degrades to uncounted slots — the dev
host runs no serving traffic.
"""

import errno
import logging
import os
import threading
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import anyio

from noagent.config import NoAgentConfig
from noagent.lane import LaneBusyError, LaneConfigError

logger = logging.getLogger(__name__)


def _lane_config_error(path: str, exc: OSError, knob: str | None) -> LaneConfigError:
    """The typed config error for one failed lane claim: names the path and
    the errno, chains the OS error as the cause, and carries the knob the
    caller names (``None`` for a host-side failure no knob can fix). The
    reason falls back to ``os.strerror`` when the OS error carries none,
    and an OS error with no errno at all degrades to a detail line instead
    of raising — the operator-facing text never reads “None” where the
    cause should be. The full message (path included) is the server log's
    diagnosis; ``reason`` is the errno-class detail the HTTP body carries,
    without the path."""
    if exc.errno is None:
        reason = exc.strerror or "the OS reported no error detail"
        label = reason
    else:
        reason = exc.strerror or os.strerror(exc.errno)
        label = f"[Errno {exc.errno}] {reason}"
    message = f"the admission lane lock path is unusable: {path}: {label}"
    return LaneConfigError(message, knob, label)


class _SlotClaim:
    """The slot handle a claiming thread hands over to its acquisition.

    The handle is the slot: whoever holds it holds the kernel lock, and the
    lock is released only when the handle is closed. A cancellation can
    arrive while the claiming thread is still working, so the ownership
    moves in one step — the thread registers the handle it claimed, and the
    acquisition closes it. A handle registered after the acquisition gave
    up is closed by the thread itself: a cancelled acquisition never leaves
    a slot locked.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._handle = None
        self._given_up = False

    def register(self, handle) -> bool:
        """Take ownership of a claimed handle; False when the acquisition
        already gave up (the caller closes the handle itself then)."""
        with self._lock:
            if self._given_up:
                return False
            self._handle = handle
            return True

    def release(self) -> None:
        """Close the claimed handle and refuse any later registration."""
        with self._lock:
            self._given_up = True
            handle, self._handle = self._handle, None
        if handle is not None:
            handle.close()


class AdmissionLane:
    """The N-slot admission pool every pipeline run passes through.

    The slot files live under the configured ``AGENT_LANE_LOCK_PATH`` base so
    a deployment can move them off the shared ``/tmp``; the tests redirect
    the base to a per-test directory, exactly like the dataprep lane.
    """

    def __init__(self, slots: int, lock_path: str):
        if slots < 1:
            raise ValueError("the lane needs at least one slot")
        self._slots = slots
        self._lock_path = lock_path

    @classmethod
    def from_config(cls, config: NoAgentConfig) -> "AdmissionLane":
        return cls(config.lane_slots, config.lane_lock_path)

    def _slot_path(self, index: int) -> str:
        return self._lock_path if index == 0 else f"{self._lock_path}.{index}"

    def _try_claim(self, index: int):
        """Open and non-blocking-lock one slot file, or None when held.

        ``O_NOFOLLOW`` keeps a pre-planted symlink in the shared lock
        directory from being followed; ``0600`` keeps the file private
        (the dataprep lane's hardening, kept verbatim).

        The failure classes stay apart (#2278): an ``os.open`` failure, and
        a ``flock`` failure of any errno other than the busy pair, raise
        the typed :class:`LaneConfigError` naming the path and the errno —
        a configuration defect is never answered as saturation. Only the
        flock ``EWOULDBLOCK``/``EAGAIN`` contention refusal and the
        transient ``EINTR`` interruption return ``None``, the busy signal
        ``acquire`` answers with :class:`LaneBusyError`. The ``EINTR`` arm
        is belt-and-braces: PEP 475 already auto-retries an interrupted
        syscall when the signal handler returns, and the arm exists so a
        delivered signal can never surface as a configuration diagnosis.
        """
        path = self._slot_path(index)
        flags = os.O_WRONLY | os.O_CREAT
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        try:
            fd = os.open(path, flags, 0o600)
        except OSError as exc:
            # An open failure IS a lock-path defect: the knob names the
            # surface that owns the path.
            raise _lane_config_error(path, exc, "AGENT_LANE_LOCK_PATH") from exc
        try:
            lock_file = os.fdopen(fd, "w")
        except BaseException:
            # The wrapping open failed: the descriptor is still open — close
            # it before the failure travels (a leak a long-lived process
            # would otherwise carry invisibly).
            os.close(fd)
            raise
        try:
            import fcntl

            fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except ImportError:
            # No fcntl on this host (non-POSIX dev checkout): the handle is
            # the slot, single-process — return it uncounted.
            return lock_file
        except OSError as exc:
            lock_file.close()
            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                # EWOULDBLOCK/EAGAIN: the one genuine contention signal — the
                # slot is HELD. EINTR: a signal interrupted the call, a
                # transient artifact, not a path defect — the busy answer
                # makes the refused run retry and self-correct (#2278 review).
                return None
            # Any other flock errno is a host-side lock failure: the path
            # may be perfectly fine, so the error names no knob.
            raise _lane_config_error(path, exc, None) from exc
        except BaseException:
            # Never leak an open handle past a cancellation or any other
            # BaseException raised by the locking call itself.
            lock_file.close()
            raise
        return lock_file

    @asynccontextmanager
    async def acquire(self) -> AsyncIterator[None]:
        """Claim one slot for the duration of the block.

        Busy slots are skipped without blocking; the scan runs on the
        executor's thread pool (one ``os.open`` + ``flock`` per slot) so the
        event loop never stalls on the filesystem. When every slot is held
        the run raises :class:`LaneBusyError` — before any stage of the run
        has started. A lock path the OS refuses raises
        :class:`LaneConfigError` instead — the configuration answer, never
        a saturation report (#2278). ``asyncio.CancelledError`` raised while
        waiting for the thread propagates untouched, and the slot the thread
        claimed on the way out is released with it.
        """
        claim = _SlotClaim()
        try:
            lock_file = await anyio.to_thread.run_sync(self._scan_for_free_slot, claim)
        except BaseException:
            # The acquisition gave up before the scan answered: whatever the
            # thread claimed is released here (or by the thread itself, if
            # it claims after this point) — a cancelled acquisition never
            # leaves a slot locked.
            claim.release()
            raise
        if lock_file is None:
            # The waiter's own cancellation wins the narrow race: a cancel
            # requested while the scan ran but not yet delivered would
            # otherwise be answered with the saturation refusal (the raise
            # below is synchronous, so the delivery waits for the next
            # suspension — past the 429). The checkpoint hands the event
            # loop that delivery chance; a genuinely saturated lane still
            # answers LaneBusyError right after it.
            await anyio.lowlevel.checkpoint()
            raise LaneBusyError(
                f"the admission lane is saturated: all {self._slots} slots are held; the run is refused"
            )
        try:
            yield
        finally:
            # The close releases the flock AND removes our fd — on return,
            # exception and cancellation alike.
            claim.release()

    def _scan_for_free_slot(self, claim: _SlotClaim):
        """One non-blocking pass over the slots; the open handle or None."""
        for index in range(self._slots):
            lock_file = self._try_claim(index)
            if lock_file is not None:
                if not claim.register(lock_file):
                    # The acquisition gave up while the scan ran: the slot
                    # must not stay locked.
                    lock_file.close()
                    return None
                return lock_file
        return None
