# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Death-attribution shim tests (#1728).

The stock uvicorn supervisor logs `Child process [N] died` for ANY child exit,
so a kernel OOM kill and the supervisor's own pong-timeout SIGKILL are
indistinguishable in one read — the gap that left the historical post-scan
worker deaths "individually unattributed" (#1060). supervisor.py wraps
`Multiprocess.keep_subprocess_alive` to report exit code / signal, the cgroup
`oom_kill` counter delta over the window that ended with the death, and the
elapsed time since the slot first held a process. These tests pin that
attribution contract:

  1. classify_exit maps every exitcode class to a human cause.
  2. The cgroup readers: v2 primary, v1 fallback, unlimited/absent => no
     limit / zero counter (never a guessed number).
  3. The wrapper reports each dead child with its exit status, the OOM delta
     and elapsed time, and stamps fresh start times for respawned slots —
     while the stock method still runs unchanged (respawn behaviour is
     uvicorn's, not ours).
  4. The OOM baseline PREDATES the kill: the counter already includes a
     genuine OOM by the time the death is visible, so the delta is taken
     against the previous tick's snapshot — a baseline read after the death
     would report 0 for every real OOM (the misattribution #1728 exists to
     end).

The uvicorn Process object is faked: the wrapper reads only `is_alive()`,
`pid` and `process.exitcode`.
"""

import logging
import time

import pytest

import supervisor

# --------------------------------------------------------------------------- #
# classify_exit
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    ("exitcode", "expected"),
    [
        (None, "exit status unknown"),
        (0, "exited cleanly"),
        (1, "exited with code 1"),
        (-9, "SIGKILL (signal 9)"),
        (-15, "SIGTERM (signal 15)"),
        (-11, "SIGSEGV (signal 11)"),
    ],
)
def test_classify_exit(exitcode, expected):
    assert expected in supervisor.classify_exit(exitcode)


def test_classify_exit_unknown_signal():
    # 32 is glibc's internal SIGCANCEL — real in the kernel, but not in
    # Python's public signal.Signals — so the number has no name here.
    assert "unnamed" in supervisor.classify_exit(-32)


# --------------------------------------------------------------------------- #
# cgroup readers
# --------------------------------------------------------------------------- #


def test_memory_limit_v2(tmp_path):
    v2 = tmp_path / "memory.max"
    v2.write_text("2147483648\n")
    assert supervisor.read_cgroup_memory_limit(str(v2), "/nonexistent") == 2147483648


def test_memory_limit_v2_unlimited_is_none(tmp_path):
    v2 = tmp_path / "memory.max"
    v2.write_text("max\n")
    assert supervisor.read_cgroup_memory_limit(str(v2), "/nonexistent") is None


def test_memory_limit_v1_fallback(tmp_path):
    v1 = tmp_path / "limit_in_bytes"
    v1.write_text("3221225472\n")
    assert supervisor.read_cgroup_memory_limit("/nonexistent", str(v1)) == 3221225472


def test_memory_limit_v1_unlimited_is_none(tmp_path):
    # v1 encodes unlimited as the page-aligned sentinel just under 2**63 —
    # the exact value a real unlimited host reports (9223372036854771712).
    v1 = tmp_path / "limit_in_bytes"
    v1.write_text(f"{2**63 - 4096}\n")
    assert supervisor.read_cgroup_memory_limit("/nonexistent", str(v1)) is None


def test_memory_limit_v1_sentinel_boundary_is_none(tmp_path):
    # Anything at or beyond 2**62 is the sentinel, never a real limit.
    v1 = tmp_path / "limit_in_bytes"
    v1.write_text(f"{2**62}\n")
    assert supervisor.read_cgroup_memory_limit("/nonexistent", str(v1)) is None


def test_memory_limit_absent_is_none(tmp_path):
    assert supervisor.read_cgroup_memory_limit("/nonexistent", "/also-missing") is None


def test_memory_limit_garbage_is_none(tmp_path):
    bad = tmp_path / "memory.max"
    bad.write_text("not-a-number\n")
    assert supervisor.read_cgroup_memory_limit(str(bad), "/nonexistent") is None


def test_oom_kill_count_v2(tmp_path):
    events = tmp_path / "memory.events"
    events.write_text("pgfault 1000\noom_kill 7\npgmajfault 2\n")
    assert supervisor.read_oom_kill_count(str(events), "/nonexistent") == 7


def test_oom_kill_count_v1_fallback(tmp_path):
    events = tmp_path / "memory.events"
    events.write_text("oom_kill 3\n")
    assert supervisor.read_oom_kill_count("/nonexistent", str(events)) == 3


def test_oom_kill_count_absent_is_zero(tmp_path):
    assert supervisor.read_oom_kill_count("/nonexistent", "/also-missing") == 0


def test_oom_kill_count_zero_when_no_line(tmp_path):
    events = tmp_path / "memory.events"
    events.write_text("pgfault 1000\n")
    assert supervisor.read_oom_kill_count(str(events), "/nonexistent") == 0


# --------------------------------------------------------------------------- #
# the keep_subprocess_alive wrapper
# --------------------------------------------------------------------------- #


class FakeRawProcess:
    def __init__(self, exitcode):
        self.exitcode = exitcode


class FakeSupervisorProcess:
    """The shape of the wrapper's contract with uvicorn's Process wrapper."""

    def __init__(self, pid, alive, exitcode=None):
        self.pid = pid
        self._alive = alive
        self.process = FakeRawProcess(exitcode)

    def is_alive(self, timeout=5.0):
        return self._alive


class FakeMultiprocess:
    def __init__(self, processes, start_times=None):
        self.processes = processes
        self._pii_start_times = start_times if start_times is not None else {}
        self.original_called = False


@pytest.fixture()
def patch_original(monkeypatch):
    def _install(behaviour):
        calls = []

        def fake_original(mp):
            calls.append(mp)
            behaviour(mp)

        monkeypatch.setattr(supervisor, "_original_keep_subprocess_alive", fake_original)
        return calls

    return _install


@pytest.fixture()
def oom_counter(monkeypatch):
    """read_oom_kill_count returning queued values, one per read.

    A tick with a reaped death reads twice (the death's current reading,
    then the end-of-tick snapshot); a quiet tick — or one whose only
    "deaths" turned out to be false positives the stock method kept alive —
    reads once (the snapshot only).
    """

    def _queue(values):
        queue = list(values)
        monkeypatch.setattr(supervisor, "read_oom_kill_count", lambda *a, **k: queue.pop(0))

    return _queue


@pytest.fixture()
def install_baseline(monkeypatch):
    """Pin the module-level install-time OOM baseline (the no-snapshot fallback)."""

    def _set(value):
        monkeypatch.setattr(supervisor, "_oom_baseline", value)

    return _set


def test_wrapper_reports_dead_child_exit_status(caplog, patch_original, oom_counter, install_baseline):
    def respawn_dead_slot(mp):
        # What the stock method does: replace the dead slot with a new process.
        mp.processes[0] = FakeSupervisorProcess(12, alive=True)

    calls = patch_original(respawn_dead_slot)
    install_baseline(3)
    oom_counter([3, 3])  # death reading, end-of-tick snapshot: counter did not move
    started = time.monotonic() - 100
    mp = FakeMultiprocess(
        [
            FakeSupervisorProcess(10, alive=False, exitcode=-9),
            FakeSupervisorProcess(11, alive=True),
        ],
        start_times={10: started},
    )
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        supervisor.instrumented_keep_subprocess_alive(mp)

    assert calls == [mp]  # the stock method still ran
    assert "Child" not in caplog.text  # the stock line is uvicorn's, not ours
    assert "pii child death: pid=10 exitcode=-9 cause=SIGKILL (signal 9) oom_delta(window)=0" in caplog.text
    assert "elapsed_s=" in caplog.text
    # The dead slot's start stamp is dropped; the respawned slots are stamped fresh.
    assert 10 not in mp._pii_start_times
    assert 11 in mp._pii_start_times
    assert 12 in mp._pii_start_times


def test_wrapper_flags_kernel_oom_against_previous_tick_snapshot(caplog, patch_original, oom_counter):
    patch_original(lambda mp: None)
    # Previous tick's snapshot: 3. This tick's readings: the kill already
    # counted (5). Delta +2 against the baseline that PREDATES the kill.
    mp = FakeMultiprocess([FakeSupervisorProcess(20, alive=False, exitcode=-9)])
    mp._pii_oom_snapshot = 3
    oom_counter([5, 5])
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        supervisor.instrumented_keep_subprocess_alive(mp)

    assert "oom_delta(window)=+2" in caplog.text
    assert "cause=SIGKILL (signal 9)" in caplog.text


def test_wrapper_reports_genuine_oom_that_the_current_reading_already_counts(caplog, patch_original, oom_counter):
    """The #1728 regression pin: a baseline read AT death time would see the
    kill already counted and report 0 — hiding every genuine OOM behind the
    supervisor's own SIGKILL signature."""
    patch_original(lambda mp: None)
    mp = FakeMultiprocess([FakeSupervisorProcess(21, alive=False, exitcode=-9)])
    mp._pii_oom_snapshot = 6  # stored before the kernel killed the worker
    oom_counter([7, 7])  # the current reading already includes the kill
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        supervisor.instrumented_keep_subprocess_alive(mp)

    assert "oom_delta(window)=+1" in caplog.text


def test_wrapper_uses_install_baseline_before_any_snapshot(caplog, patch_original, oom_counter, install_baseline):
    patch_original(lambda mp: None)
    install_baseline(10)
    oom_counter([13, 13])
    mp = FakeMultiprocess([FakeSupervisorProcess(22, alive=False, exitcode=-9)])
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        supervisor.instrumented_keep_subprocess_alive(mp)

    assert "oom_delta(window)=+3" in caplog.text
    assert mp._pii_oom_snapshot == 13  # the tick-end snapshot took over


def test_wrapper_snapshots_counter_on_a_quiet_tick(patch_original, oom_counter):
    patch_original(lambda mp: None)
    oom_counter([7])
    mp = FakeMultiprocess([FakeSupervisorProcess(40, alive=True)])
    supervisor.instrumented_keep_subprocess_alive(mp)

    assert mp._pii_oom_snapshot == 7  # unconditional end-of-tick snapshot


def test_wrapper_reports_app_crash_exit_code(caplog, patch_original, oom_counter, install_baseline):
    patch_original(lambda mp: None)
    install_baseline(0)
    oom_counter([0, 0])
    mp = FakeMultiprocess([FakeSupervisorProcess(30, alive=False, exitcode=1)])
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        supervisor.instrumented_keep_subprocess_alive(mp)

    assert "pii child death: pid=30 exitcode=1 cause=exited with code 1" in caplog.text


def test_wrapper_silent_when_nothing_died(caplog, patch_original, oom_counter):
    patch_original(lambda mp: None)
    oom_counter([9])
    mp = FakeMultiprocess([FakeSupervisorProcess(40, alive=True)])
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        supervisor.instrumented_keep_subprocess_alive(mp)

    assert "pii child death" not in caplog.text
    assert 40 in mp._pii_start_times  # the live child is stamped for later


def test_wrapper_without_start_stamp_reports_unknown_elapsed(caplog, patch_original, oom_counter, install_baseline):
    patch_original(lambda mp: None)
    install_baseline(0)
    oom_counter([0, 0])
    mp = FakeMultiprocess([FakeSupervisorProcess(50, alive=False, exitcode=-9)])
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        supervisor.instrumented_keep_subprocess_alive(mp)

    assert "elapsed_s=unknown" in caplog.text


def test_wrapper_lazy_initializes_start_times(caplog, patch_original, oom_counter, install_baseline):
    # The stock Multiprocess instance never carries _pii_start_times — the
    # wrapper must attach it on first use (caught by the live smoke run).
    def respawn_dead_slot(mp):
        mp.processes[0] = FakeSupervisorProcess(61, alive=True)

    patch_original(respawn_dead_slot)
    install_baseline(0)
    oom_counter([0, 0])
    mp = FakeMultiprocess([FakeSupervisorProcess(60, alive=False, exitcode=-9)])
    del mp._pii_start_times
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        supervisor.instrumented_keep_subprocess_alive(mp)

    assert "pii child death" in caplog.text
    # Created on first use; the dead slot stays popped and the respawn is
    # stamped from its own (new) start.
    assert set(mp._pii_start_times) == {61}


def test_wrapper_skips_false_positive_when_stock_keeps_the_worker_alive(
    caplog, patch_original, oom_counter, install_baseline
):
    """Our 0.1 s ping can time out on a busy-but-alive worker the stock
    method's 5 s ping then finds alive (never reaped: exitcode stays None).
    No death line may be fabricated and the slot's elapsed clock must NOT
    reset — the false positive fires exactly under the load the shim
    watches."""
    patch_original(lambda mp: None)  # the stock method keeps the worker
    install_baseline(4)
    oom_counter([4])  # snapshot read only: no death => no current reading
    started = time.monotonic() - 55
    mp = FakeMultiprocess([FakeSupervisorProcess(70, alive=False, exitcode=None)], start_times={70: started})
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        supervisor.instrumented_keep_subprocess_alive(mp)

    assert "pii child death" not in caplog.text
    assert mp._pii_start_times[70] == started  # the elapsed clock survived


def test_wrapper_shared_window_two_deaths_one_tick(caplog, patch_original, oom_counter, install_baseline):
    """Two workers reaped in the same tick share one window (and one delta)
    — documented contract, pinned so a per-death split cannot creep in
    silently."""

    def respawn_both(mp):
        mp.processes[0] = FakeSupervisorProcess(13, alive=True)
        mp.processes[1] = FakeSupervisorProcess(14, alive=True)

    patch_original(respawn_both)
    install_baseline(2)
    oom_counter([5, 5])  # current 5, snapshot 5: +3 over the window
    mp = FakeMultiprocess(
        [
            FakeSupervisorProcess(10, alive=False, exitcode=-9),
            FakeSupervisorProcess(11, alive=False, exitcode=-9),
        ]
    )
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        supervisor.instrumented_keep_subprocess_alive(mp)

    deaths = [line for line in caplog.text.splitlines() if "pii child death" in line]
    assert len(deaths) == 2
    assert all("pid=10" in line or "pid=11" in line for line in deaths)
    assert all("oom_delta(window)=+3" in line for line in deaths)


def test_wrapper_requires_install():
    mp = FakeMultiprocess([])
    saved = supervisor._original_keep_subprocess_alive
    supervisor._original_keep_subprocess_alive = None
    try:
        with pytest.raises(RuntimeError, match="install"):
            supervisor.instrumented_keep_subprocess_alive(mp)
    finally:
        supervisor._original_keep_subprocess_alive = saved
