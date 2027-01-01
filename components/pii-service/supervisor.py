# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Supervisor shim for the PII sidecar: death attribution next to the stock log line.

The stock `uvicorn app:app --workers N` entrypoint logs `Child process [N] died`
(uvicorn/supervisors/multiprocess.py, `Multiprocess.keep_subprocess_alive`) for
ANY child exit — a kernel OOM kill, the supervisor's own SIGKILL of a child that
missed its 5 s liveness pong, or a plain worker crash all produce the same line.
That is why the historical post-scan worker deaths stayed "individually
unattributed" (#1060 closing note) and why #1728 asks for instrumentation.

This shim runs the SAME uvicorn CLI with `Multiprocess.keep_subprocess_alive`
wrapped, so each death line is followed by one structured line:

    pii child death: pid=10 exitcode=-9 cause=SIGKILL (signal 9) oom_delta(window)=+1 elapsed_s=1823.4

  - exitcode — the multiprocessing exit code (negative = killed by -signal),
    read off the dead child before the supervisor respawns the slot.
  - cause — exit-code / signal name for the exitcode.
  - oom_delta(window) — the change in the cgroup's cumulative `oom_kill`
    counter (cgroup v2 `memory.events`, v1 fallback) over the window that
    ended with this death: the counter snapshot the PREVIOUS tick stored,
    against the one this tick takes. The baseline must predate the kill —
    reading it after the death is already visible would count the kill under
    review and report 0 for a genuine OOM. exitcode -9 with a positive delta
    is a kernel OOM kill; exitcode -9 with a zero delta is the supervisor's
    own pong-timeout kill (or a manual kill) — the discrimination the stock
    line cannot make. On the compose/Ansible path no memory limit exists, so
    a positive delta there would mean an unrelated cgroup event. Several
    deaths in one 0.5 s tick share one window (and one delta).
  - elapsed_s — seconds since the supervisor first saw a process in that slot
    (a death right after a scan lands in the post-scan window this issue
    reserves; a small elapsed number after a respawn chain is the signal).

At startup it also logs whether the container carries a cgroup memory limit at
all: the k8s chart ships one (#1657 tracks its sizing), the compose/Ansible
path ships none — recorded so a future death is attributable in one read
instead of another multi-week investigation.

Everything else is stock uvicorn: the shim installs its patch, then hands the
unmodified CLI arguments to `uvicorn.main.main`.
"""

import logging
import signal
import time

logger = logging.getLogger("uvicorn.error")

# The container's own cgroup (a cgroup namespace makes these the sidecar's
# limits, not the host's). v2 first: modern Docker/Kubernetes mount cgroup2.
V2_MEMORY_MAX = "/sys/fs/cgroup/memory.max"
V2_MEMORY_EVENTS = "/sys/fs/cgroup/memory.events"
V1_MEMORY_LIMIT = "/sys/fs/cgroup/memory/memory.limit_in_bytes"
V1_MEMORY_EVENTS = "/sys/fs/cgroup/memory/memory.events"


def read_cgroup_memory_limit(v2_path: str = V2_MEMORY_MAX, v1_path: str = V1_MEMORY_LIMIT) -> int | None:
    """The container's cgroup memory limit in bytes, or None when unset/unreadable.

    v2 `memory.max` holds "max" for unlimited; v1 `limit_in_bytes` holds a
    page-aligned sentinel just under 2**63 (~9.2e18) for unlimited — anything
    at or beyond 2**62 is the sentinel, not a real limit. None = no limit in
    play (the compose and Ansible paths), so an OOM kill cannot be the cause
    of a death there.
    """
    for path in (v2_path, v1_path):
        try:
            with open(path) as fh:
                value = fh.read().strip()
        except OSError:
            continue
        if not value:
            continue
        if path == v2_path and value == "max":
            return None
        try:
            limit = int(value)
        except ValueError:
            continue
        if limit >= 2**62:
            return None
        return limit
    return None


def read_oom_kill_count(v2_path: str = V2_MEMORY_EVENTS, v1_path: str = V1_MEMORY_EVENTS) -> int:
    """The cgroup's cumulative `oom_kill` counter, 0 when absent/unreadable.

    Read once per supervisor tick (the end-of-tick snapshot) and once more
    when a tick carries a reaped death. Cumulative, so the absolute value
    says nothing — only the delta against the previous snapshot does.
    """
    for path in (v2_path, v1_path):
        try:
            with open(path) as fh:
                for line in fh:
                    name, _, count = line.partition(" ")
                    if name.strip() == "oom_kill":
                        return int(count.strip())
        except (OSError, ValueError):
            continue
    return 0


def classify_exit(exitcode: int | None) -> str:
    """A human cause for a multiprocessing exit code (negative = -signal)."""
    if exitcode is None:
        return "exit status unknown (process was never reaped)"
    if exitcode == 0:
        return "exited cleanly"
    if exitcode > 0:
        return f"exited with code {exitcode}"
    number = -exitcode
    try:
        return f"{signal.Signals(number).name} (signal {number})"
    except ValueError:
        return f"signal {number} (unnamed)"


def _report_child_death(
    process,
    oom_baseline: int,
    oom_current: int,
    start_times: dict[int, float],
    now: float,
) -> None:
    """Emit the structured attribution line for one dead child (see module docstring)."""
    pid = process.pid
    exitcode = process.process.exitcode
    started = start_times.get(pid)
    elapsed = round(now - started, 1) if started is not None else None
    delta = oom_current - oom_baseline
    logger.info(
        "pii child death: pid=%s exitcode=%s cause=%s oom_delta(window)=%s elapsed_s=%s",
        pid,
        exitcode,
        classify_exit(exitcode),
        f"+{delta}" if delta else "0",
        elapsed if elapsed is not None else "unknown",
    )


# The stock method this shim wraps, captured by install() before patching.
_original_keep_subprocess_alive = None
# The oom_kill counter at install time — the fallback baseline for a death
# observed before any tick snapshot exists (per-instance snapshots take over
# from the first tick on).
_oom_baseline = 0
# The wrapper's own liveness-ping timeout (seconds): the stock method pings
# with 5 s, so a hung pong thread would otherwise add up to 5 s per live
# worker BEFORE the stock scan even runs. A live worker pongs in milliseconds;
# a dead one answers is_alive False without a ping at all.
_SCAN_PING_TIMEOUT = 0.1


def instrumented_keep_subprocess_alive(self) -> None:
    """The patched `Multiprocess.keep_subprocess_alive` (uvicorn 0.30.6 signature).

    Runs the stock method unchanged, reporting the children it observed dead
    before it replaced them (the stock method kills, reaps, logs `Child
    process [N] died` and respawns — after it returns the dead child's exit
    status is gone). Deaths between this method's own scan and the stock
    scan are still handled by the stock path; only the attribution line is
    lost for that tick, never the respawn.
    """
    global _oom_baseline
    if _original_keep_subprocess_alive is None:  # pragma: no cover - install() always runs first
        raise RuntimeError("supervisor.install() was never called")

    dying = [process for process in self.processes if not process.is_alive(timeout=_SCAN_PING_TIMEOUT)]
    _original_keep_subprocess_alive(self)
    now = time.monotonic()
    # The OOM baseline predates this tick (the previous tick's end snapshot,
    # or the install-time reading): the kill under review is already counted
    # by the time a dying child is visible here, so reading the counter NOW
    # would zero out every genuine OOM.
    baseline = getattr(self, "_pii_oom_snapshot", _oom_baseline)
    # Lazily attached (the stock Multiprocess never creates it; the first
    # tick stamps every live slot, so "unknown" elapsed is the rare race).
    start_times = getattr(self, "_pii_start_times", None)
    if start_times is None:
        start_times = self._pii_start_times = {}
    # Our 0.1 s ping can time out on a busy-but-alive worker the stock
    # method's own 5 s ping then finds alive (it never reaped it, so its
    # exitcode is still None). Reporting it would fabricate a death line AND
    # reset the slot's elapsed clock — exactly under the load this shim
    # watches. Only a reaped child (exitcode set by the stock kill+join) is
    # a death.
    dead = [process for process in dying if process.process.exitcode is not None]
    if dead:
        current = read_oom_kill_count()
        for process in dead:
            _report_child_death(process, baseline, current, start_times, now)
            # Drop the dead slot's start stamp so a respawned (or pid-reused)
            # process is timed from its own start, not its predecessor's.
            start_times.pop(process.pid, None)
    for process in self.processes:
        start_times.setdefault(process.pid, now)
    # Snapshot for the NEXT tick — unconditional, so any OOM landing before
    # it is attributable to whichever death surfaces next.
    self._pii_oom_snapshot = read_oom_kill_count()


def install() -> None:
    """Patch `Multiprocess.keep_subprocess_alive` in place, idempotently.

    Patching the method ON the class (not the module attribute) is what makes
    the patch survive uvicorn's own lazy `from uvicorn.supervisors import
    Multiprocess` inside its serve path.
    """
    global _original_keep_subprocess_alive, _oom_baseline
    from uvicorn.supervisors.multiprocess import Multiprocess

    if _original_keep_subprocess_alive is not None:
        return  # already installed (a re-import or a double call)
    _original_keep_subprocess_alive = Multiprocess.keep_subprocess_alive
    _oom_baseline = read_oom_kill_count()
    Multiprocess.keep_subprocess_alive = instrumented_keep_subprocess_alive


def main() -> None:
    """The image CMD entrypoint: same CLI surface as `uvicorn`, plus attribution."""
    # A handler on the shim's OWN logger only: basicConfig would turn the root
    # logger to INFO and flood the boot window with third-party library
    # chatter the bare `uvicorn` entrypoint never emitted. Without any handler
    # the INFO line would vanish (lastResort is WARNING+); uvicorn installs
    # its own logging config later and takes the logger over from there.
    handler = logging.StreamHandler()
    handler.setFormatter(logging.Formatter("%(levelname)s:     %(name)s:%(message)s"))
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    limit = read_cgroup_memory_limit()
    logger.info(
        "pii supervisor: container memory limit %s",
        f"{limit / 1024**3:.1f} GiB" if limit is not None else "unset (no cgroup memory limit)",
    )
    install()
    from uvicorn.main import main as uvicorn_cli

    uvicorn_cli()


if __name__ == "__main__":
    main()
