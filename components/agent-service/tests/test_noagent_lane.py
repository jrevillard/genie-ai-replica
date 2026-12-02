# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The admission lane: the flock slot-pool port.

Mutation-sensitive pins: every claim opens its OWN slot file (slot 0 keeps
the base name, slot i lives at ``<base>.i`` — the dataprep idiom), busy is
a typed refusal BEFORE any stage runs, the slot releases on every exit
path, and a cancellation never becomes a busy error.
"""

import asyncio
import errno
import os

import pytest

from lane import AdmissionLane
from noagent.lane import LaneBusyError, LaneConfigError


@pytest.fixture()
def lane_dir(tmp_path):
    """A per-test lock directory: slot files never leak across tests."""
    return str(tmp_path / "lane.lock")


def _slot_files(lane_dir):
    """The slot files the lane created for its base path, sorted."""
    base = os.path.basename(lane_dir)
    parent = os.path.dirname(lane_dir)
    return sorted(name for name in os.listdir(parent) if name.startswith(base))


def test_single_slot_admits_one_run_and_refuses_the_next(lane_dir):
    lane = AdmissionLane(1, lane_dir)

    async def scenario():
        async with lane.acquire():
            with pytest.raises(LaneBusyError):
                async with lane.acquire():
                    pass  # never reached

    asyncio.run(scenario())
    assert _slot_files(lane_dir) == ["lane.lock"]  # slot 0 keeps the base name


def test_two_concurrent_claims_take_distinct_slots(lane_dir):
    """Both claims are inside their blocks AT THE SAME TIME — no slot
    collision, no queueing — and the second slot file is the ``.1`` twin
    the dataprep idiom names."""
    lane = AdmissionLane(2, lane_dir)
    inside = 0
    peak = 0

    async def hold():
        nonlocal inside, peak
        async with lane.acquire():
            inside += 1
            peak = max(peak, inside)
            await asyncio.sleep(0.01)
            inside -= 1

    async def scenario():
        await asyncio.gather(hold(), hold())

    asyncio.run(scenario())
    assert peak == 2
    assert sorted(_slot_files(lane_dir)) == ["lane.lock", "lane.lock.1"]


def test_saturation_refuses_with_the_typed_error_before_any_stage(lane_dir):
    """All three slots held → the fourth claim is refused, not queued. The
    refusal carries the slot count so the operator sees the saturation."""
    lane = AdmissionLane(3, lane_dir)

    async def scenario():
        contexts = [lane.acquire() for _ in range(3)]
        for context in contexts:
            await context.__aenter__()
        with pytest.raises(LaneBusyError, match="all 3 slots"):
            async with lane.acquire():
                pass
        for context in reversed(contexts):
            await context.__aexit__(None, None, None)

    asyncio.run(scenario())


def test_slot_releases_on_exception(lane_dir):
    lane = AdmissionLane(1, lane_dir)

    async def scenario():
        with pytest.raises(RuntimeError, match="stage failed"):
            async with lane.acquire():
                raise RuntimeError("stage failed")
        # The SAME slot admits the next run.
        async with lane.acquire():
            pass

    asyncio.run(scenario())


def test_slot_releases_on_cancellation(lane_dir):
    """A cancelled run releases its slot during unwinding: the next run is
    admitted, and the cancellation was never mapped to a busy error."""
    lane = AdmissionLane(1, lane_dir)
    cancelled = False

    async def victim():
        nonlocal cancelled
        async with lane.acquire():
            try:
                await asyncio.sleep(10)
            except asyncio.CancelledError:
                cancelled = True
                raise

    async def scenario():
        task = asyncio.ensure_future(victim())
        await asyncio.sleep(0.05)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert cancelled is True
        # The released slot admits the successor immediately.
        async with lane.acquire():
            pass

    asyncio.run(scenario())


def test_a_released_handle_is_re_lockable_single_slot(lane_dir):
    """Five sequential single-slot runs all succeed: the close in the
    finally-block is the release — a leaked handle would keep the flock and
    every run after the first would be refused."""
    lane = AdmissionLane(1, lane_dir)

    async def scenario():
        for _ in range(5):
            async with lane.acquire():
                pass

    asyncio.run(scenario())
    assert _slot_files(lane_dir) == ["lane.lock"]


def test_lock_files_are_private(lane_dir):
    """The dataprep hardening, kept: the slot file carries 0600."""
    lane = AdmissionLane(1, lane_dir)

    async def scenario():
        async with lane.acquire():
            assert os.stat(lane_dir).st_mode & 0o777 == 0o600

    asyncio.run(scenario())


def test_a_planted_symlink_at_a_slot_path_is_never_followed(lane_dir):
    """O_NOFOLLOW on open (the dataprep hardening): a symlink pre-planted at
    a slot path is refused by the OS — the scan never follows it, and the
    refusal is the typed config error naming the planted path (#2278),
    never a saturation answer and never a silent lock of the target."""
    os.symlink("/etc/passwd", lane_dir + ".2")
    holder = AdmissionLane(2, lane_dir)

    async def fill():
        contexts = [holder.acquire() for _ in range(2)]
        for context in contexts:
            await context.__aenter__()
        lane_three = AdmissionLane(3, lane_dir)
        with pytest.raises(LaneConfigError) as excinfo:
            async with lane_three.acquire():
                pass
        assert excinfo.value.__cause__.errno == errno.ELOOP
        assert lane_dir + ".2" in str(excinfo.value)
        for context in reversed(contexts):
            await context.__aexit__(None, None, None)

    asyncio.run(fill())


def test_a_missing_parent_directory_is_a_config_error_naming_the_path(lane_dir):
    """A lock base under a directory that does not exist is a CONFIG defect:
    the typed LaneConfigError names the path and carries the errno — the
    operator is never told the lane is saturated for a bad
    AGENT_LANE_LOCK_PATH (#2278)."""
    lane = AdmissionLane(1, lane_dir + "/no-such-dir/lane.lock")

    async def scenario():
        with pytest.raises(LaneConfigError) as excinfo:
            async with lane.acquire():
                pass  # never reached
        assert "no-such-dir/lane.lock" in str(excinfo.value)
        assert excinfo.value.__cause__.errno == errno.ENOENT

    asyncio.run(scenario())


def test_an_empty_lock_path_is_a_config_error():
    """An empty lock path is the OS refusing the setup, not a held lane."""
    lane = AdmissionLane(1, "")

    async def scenario():
        with pytest.raises(LaneConfigError):
            async with lane.acquire():
                pass  # never reached

    asyncio.run(scenario())


def test_a_planted_directory_at_a_slot_path_is_a_config_error(lane_dir):
    """A directory planted at the slot path cannot be opened O_WRONLY —
    EISDIR is the OS refusing the setup, never the lane being busy."""
    os.mkdir(lane_dir)
    lane = AdmissionLane(1, lane_dir)

    async def scenario():
        with pytest.raises(LaneConfigError) as excinfo:
            async with lane.acquire():
                pass  # never reached
        assert excinfo.value.__cause__.errno == errno.EISDIR

    asyncio.run(scenario())


def test_a_flock_refusal_that_is_not_contention_is_a_config_error(lane_dir, monkeypatch):
    """A flock failure whose errno is not EWOULDBLOCK/EAGAIN is a host
    defect, not load: it surfaces as the typed config error instead of
    being answered as saturation (#2278)."""
    import fcntl

    def refuse(fd, flags):
        raise OSError(errno.ENOLCK, "No record locks available")

    monkeypatch.setattr(fcntl, "flock", refuse)
    lane = AdmissionLane(1, lane_dir)

    async def scenario():
        with pytest.raises(LaneConfigError) as excinfo:
            async with lane.acquire():
                pass  # never reached
        assert excinfo.value.__cause__.errno == errno.ENOLCK

    asyncio.run(scenario())


def test_a_flock_interrupt_is_a_busy_answer_not_a_config_error(lane_dir, monkeypatch):
    """EINTR is a transient signal-delivery artifact, not a path defect
    (#2278 review): the interrupted attempt answers the busy signal — the
    refused run retries after Retry-After and self-corrects — never the
    configuration error."""
    import fcntl

    def interrupted(fd, flags):
        raise OSError(errno.EINTR, "Interrupted system call")

    monkeypatch.setattr(fcntl, "flock", interrupted)
    lane = AdmissionLane(1, lane_dir)

    async def scenario():
        with pytest.raises(LaneBusyError):
            async with lane.acquire():
                pass  # never reached

    asyncio.run(scenario())


def test_a_config_error_message_never_carries_a_none_reason(lane_dir, monkeypatch):
    """An OSError whose strerror the C library did not map (None) must not
    put a literal “None” in the operator-facing message (#2278 review): the
    fallback names the errno through os.strerror instead."""
    import fcntl

    def refuse(fd, flags):
        raise OSError(errno.ENOLCK, None)

    monkeypatch.setattr(fcntl, "flock", refuse)
    lane = AdmissionLane(1, lane_dir)

    async def scenario():
        with pytest.raises(LaneConfigError) as excinfo:
            async with lane.acquire():
                pass  # never reached
        assert "None" not in str(excinfo.value)
        assert os.strerror(errno.ENOLCK) in str(excinfo.value)

    asyncio.run(scenario())


def test_an_os_error_without_an_errno_still_raises_the_typed_error(lane_dir, monkeypatch):
    """An OSError carrying neither errno nor strerror must still surface as
    the typed config error — never as the TypeError a bare os.strerror(None)
    would raise through the fallback (#2278 review, second flag)."""
    import fcntl

    def refuse(fd, flags):
        raise OSError()

    monkeypatch.setattr(fcntl, "flock", refuse)
    lane = AdmissionLane(1, lane_dir)

    async def scenario():
        with pytest.raises(LaneConfigError) as excinfo:
            async with lane.acquire():
                pass  # never reached
        assert "None" not in str(excinfo.value)
        assert "no error detail" in str(excinfo.value)

    asyncio.run(scenario())


def test_lane_rejects_a_zero_slot_configuration():
    with pytest.raises(ValueError):
        AdmissionLane(0, "/tmp/whatever")


def test_from_config_wires_the_env_values(lane_dir):
    """BEHAVIOR, not privates: a 4-slot config admits 4 concurrent claims
    and refuses the fifth, at the configured base path."""
    import asyncio

    from noagent.config import NoAgentConfig

    config = NoAgentConfig.load(env={"AGENT_LANE_SLOTS": "4", "AGENT_LANE_LOCK_PATH": lane_dir})
    lane = AdmissionLane.from_config(config)

    async def scenario():
        contexts = [lane.acquire() for _ in range(4)]
        for context in contexts:
            await context.__aenter__()
        with pytest.raises(LaneBusyError):
            async with lane.acquire():
                pass
        for context in reversed(contexts):
            await context.__aexit__(None, None, None)

    asyncio.run(scenario())
    assert _slot_files(lane_dir) == [
        "lane.lock",
        "lane.lock.1",
        "lane.lock.2",
        "lane.lock.3",
    ]


def test_separate_instances_over_one_config_share_one_pool(lane_dir):
    """The pool is the slot FILES, not the instance: the run surface's lane
    and the no-agent pipeline's lane are separate shells over the same
    config, and one holding every slot saturates the other (
    the same-lane contract is satisfied by the shared files, with the
    pipeline's acquire untouched)."""
    from noagent.config import NoAgentConfig

    config = NoAgentConfig.load(env={"AGENT_LANE_SLOTS": "2", "AGENT_LANE_LOCK_PATH": lane_dir})
    surface_lane = AdmissionLane.from_config(config)
    pipeline_lane = AdmissionLane.from_config(config)

    async def scenario():
        async with surface_lane.acquire(), surface_lane.acquire():
            # Every slot is held through the FIRST instance's claims;
            # the SECOND instance is refused, not queued.
            with pytest.raises(LaneBusyError):
                async with pipeline_lane.acquire():
                    pass

    asyncio.run(scenario())
    assert sorted(_slot_files(lane_dir)) == ["lane.lock", "lane.lock.1"]


def test_a_cancellation_during_the_claim_releases_the_slot(lane_dir):
    """A cancellation delivered WHILE the claiming thread works releases the
    slot it claimed: the successor is admitted once the claim's own thread
    has finished, so the cancellation can never wedge the lane closed. The
    scan is slowed by monkeypatching the claim so the cancellation lands
    inside the await, not before it."""
    import threading
    import time

    lane = AdmissionLane(1, lane_dir)
    slow = threading.Event()
    original = lane._try_claim

    def slow_claim(index):
        handle = original(index)
        if handle is not None:
            slow.set()
            time.sleep(0.2)  # the cancellation lands while the thread holds the slot
        return handle

    lane._try_claim = slow_claim

    async def scenario():
        task = asyncio.ensure_future(lane.acquire().__aenter__())
        await asyncio.get_running_loop().run_in_executor(None, slow.wait, 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        # The claimed slot is released once the claim's thread finishes
        # its in-flight work: the successor is admitted, and never queued.
        lane._try_claim = original
        deadline = time.monotonic() + 2.0
        while True:
            try:
                async with lane.acquire():
                    return
            except LaneBusyError:
                if time.monotonic() > deadline:
                    raise
                await asyncio.sleep(0.05)

    asyncio.run(scenario())


def test_an_fdopen_failure_after_the_open_closes_the_descriptor(lane_dir, monkeypatch):
    """#2292: the descriptor os.open returns is closed when the wrapping
    os.fdopen fails — the leak path an except branch owns, invisible on a
    long-lived process otherwise."""
    import lane as lane_module

    opened: dict = {}
    real_open = os.open

    def spy_open(path, flags, mode=0o600):
        fd = real_open(path, flags, mode)
        opened["fd"] = fd
        return fd

    closed: list = []
    real_close = os.close

    def spy_close(fd):
        closed.append(fd)
        real_close(fd)

    def broken_fdopen(fd, *args, **kwargs):
        raise OSError("the wrapping open failed")

    monkeypatch.setattr(lane_module.os, "open", spy_open)
    monkeypatch.setattr(lane_module.os, "close", spy_close)
    monkeypatch.setattr(lane_module.os, "fdopen", broken_fdopen)

    lane = AdmissionLane(1, lane_dir)
    with pytest.raises(OSError):
        lane._try_claim(0)
    assert closed == [opened["fd"]]


def test_a_pending_cancellation_beats_the_saturation_answer(lane_dir, monkeypatch):
    """#2291: a cancellation that lands while the lane is being acquired is
    answered as a cancellation, never as the saturation refusal — the
    waiter's own cancellation wins the narrow race where the scan has
    already answered "no free slot" but the cancellation is still pending.

    The choreography is deterministic: the scan is stubbed to answer None
    without ever yielding (so the raise would be the acquire's very next
    step), and the cancellation is requested after exactly one loop tick —
    which, after the fix, finds the waiter suspended at the checkpoint the
    acquire takes before raising LaneBusyError. Without it the waiter
    answers saturated in the same synchronous step and the cancellation is
    delivered too late."""
    import lane as lane_module

    async def _instant_none_scan(self, claim):
        return None

    async def _inline_run_sync(func, *args, **kwargs):
        return await func(*args, **kwargs)  # awaits the scan, never the loop: the answer is already in hand

    monkeypatch.setattr(lane_module.AdmissionLane, "_scan_for_free_slot", _instant_none_scan)
    monkeypatch.setattr(lane_module.anyio.to_thread, "run_sync", _inline_run_sync)

    lane = AdmissionLane(1, lane_dir)
    saturated: list = []

    async def waiter():
        try:
            async with lane.acquire():
                pass
        except LaneBusyError:
            saturated.append(True)
        # a cancellation propagates untouched

    async def scenario():
        task = asyncio.ensure_future(waiter())
        # One tick: the waiter runs acquire synchronously to its first
        # yield point — after the fix, the checkpoint before the saturation
        # answer; before it, straight to LaneBusyError, done in this step.
        await asyncio.sleep(0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())
    assert saturated == []  # the cancellation won — no saturation answer
