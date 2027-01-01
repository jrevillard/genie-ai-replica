# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Death-attribution shim tests (#1728).

The stock uvicorn supervisor logs `Child process [N] died` for ANY child exit,
so a kernel OOM kill and the supervisor's own pong-timeout SIGKILL are
indistinguishable in one read — the gap that left the historical post-scan
worker deaths "individually unattributed" (#1060). supervisor.py wraps
`Multiprocess.keep_subprocess_alive` to report exit code / signal, the cgroup
`oom_kill` counter delta around the death window, and the elapsed time since
the slot first held a process. These tests pin that attribution contract:

  1. classify_exit maps every exitcode class to a human cause.
  2. The cgroup readers: v2 primary, v1 fallback, unlimited/absent => no
     limit / zero counter (never a guessed number).
  3. The wrapper reports each dead child with its exit status, the OOM delta
     and elapsed time, and stamps fresh start times for respawned slots —
     while the stock method still runs unchanged (respawn behaviour is
     uvicorn's, not ours).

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
    # 32 is not a signal in Python's Linux signal set (SIGRTMIN-1), so the
    # number has no name — the unnamed branch, not a real-time signal name.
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
    # v1 encodes unlimited as the ~9.2e18 sentinel.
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

    def is_alive(self):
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
    """read_oom_kill_count returning queued values (before-read, after-read)."""

    def _queue(values):
        queue = list(values)
        monkeypatch.setattr(supervisor, "read_oom_kill_count", lambda *a, **k: queue.pop(0))

    return _queue


def test_wrapper_reports_dead_child_exit_status(caplog, patch_original, oom_counter):
    def respawn_dead_slot(mp):
        # What the stock method does: replace the dead slot with a new process.
        mp.processes[0] = FakeSupervisorProcess(12, alive=True)

    calls = patch_original(respawn_dead_slot)
    oom_counter([3, 3])  # OOM counter did not move across the death window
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
    assert "pii child death: pid=10 exitcode=-9 cause=SIGKILL (signal 9) oom_delta=0" in caplog.text
    assert "elapsed_s=" in caplog.text
    # The dead slot's start stamp is dropped; the respawned slots are stamped fresh.
    assert 10 not in mp._pii_start_times
    assert 11 in mp._pii_start_times
    assert 12 in mp._pii_start_times


def test_wrapper_flags_kernel_oom_when_counter_moves(caplog, patch_original, oom_counter):
    patch_original(lambda mp: None)
    oom_counter([3, 5])  # +2 kernel oom_kill events across the death window
    mp = FakeMultiprocess([FakeSupervisorProcess(20, alive=False, exitcode=-9)])
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        supervisor.instrumented_keep_subprocess_alive(mp)

    assert "oom_delta=+2" in caplog.text
    assert "cause=SIGKILL (signal 9)" in caplog.text


def test_wrapper_reports_app_crash_exit_code(caplog, patch_original, oom_counter):
    patch_original(lambda mp: None)
    oom_counter([0, 0])
    mp = FakeMultiprocess([FakeSupervisorProcess(30, alive=False, exitcode=1)])
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        supervisor.instrumented_keep_subprocess_alive(mp)

    assert "pii child death: pid=30 exitcode=1 cause=exited with code 1" in caplog.text


def test_wrapper_silent_when_nothing_died(caplog, patch_original, oom_counter):
    patch_original(lambda mp: None)
    mp = FakeMultiprocess([FakeSupervisorProcess(40, alive=True)])
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        supervisor.instrumented_keep_subprocess_alive(mp)

    assert "pii child death" not in caplog.text
    assert 40 in mp._pii_start_times  # the live child is stamped for later


def test_wrapper_without_start_stamp_reports_unknown_elapsed(caplog, patch_original, oom_counter):
    patch_original(lambda mp: None)
    oom_counter([0, 0])
    mp = FakeMultiprocess([FakeSupervisorProcess(50, alive=False, exitcode=-9)])
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        supervisor.instrumented_keep_subprocess_alive(mp)

    assert "elapsed_s=unknown" in caplog.text


def test_wrapper_lazy_initializes_start_times(caplog, patch_original, oom_counter):
    # The stock Multiprocess instance never carries _pii_start_times — the
    # wrapper must attach it on first use (caught by the live smoke run).
    def respawn_dead_slot(mp):
        mp.processes[0] = FakeSupervisorProcess(61, alive=True)

    patch_original(respawn_dead_slot)
    oom_counter([0, 0])
    mp = FakeMultiprocess([FakeSupervisorProcess(60, alive=False, exitcode=-9)])
    del mp._pii_start_times
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        supervisor.instrumented_keep_subprocess_alive(mp)

    assert "pii child death" in caplog.text
    # Created on first use; the dead slot stays popped and the respawn is
    # stamped from its own (new) start.
    assert set(mp._pii_start_times) == {61}


def test_wrapper_requires_install():
    mp = FakeMultiprocess([])
    saved = supervisor._original_keep_subprocess_alive
    supervisor._original_keep_subprocess_alive = None
    try:
        with pytest.raises(RuntimeError, match="install"):
            supervisor.instrumented_keep_subprocess_alive(mp)
    finally:
        supervisor._original_keep_subprocess_alive = saved
