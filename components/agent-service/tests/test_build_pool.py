# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The build pool's own contract (``agent.runtime.run_build_off_loop``).

Three pins, one per guard the helper introduces:

- the pool is a PROCESS SINGLETON — a per-call pool would grow a thread
  per build and leak them past the run (bounded pool, one instance);
- a build's exception is LOGGED once and RE-RAISED — the live run still
  gets the honest terminal, and an abandoned build (its result never
  read) leaves a log line, not silence;
- the bounded poll helper fails at its deadline instead of hanging.
"""

import asyncio
import logging

import pytest
from conftest import wait_for_record

from agent.runtime import build_executor, run_build_off_loop


def test_the_build_pool_is_one_instance():
    assert build_executor() is build_executor()


def test_a_build_failure_is_logged_and_reraised(caplog):
    boom = RuntimeError("the build exploded")

    def _failing():
        raise boom

    async def scenario():
        with caplog.at_level(logging.WARNING, logger="agent.build"), pytest.raises(RuntimeError) as intercepted:
            await run_build_off_loop(_failing)
        return intercepted

    intercepted = asyncio.run(scenario())
    assert intercepted.value is boom  # re-raised, not wrapped
    build_logs = [r for r in caplog.records if r.name == "agent.build"]
    assert len(build_logs) == 1
    assert "_failing" in build_logs[0].getMessage()
    assert build_logs[0].exc_info is not None


def test_a_build_result_is_delivered_unchanged():
    async def scenario():
        return await run_build_off_loop(dict)

    assert asyncio.run(scenario()) == {}


def test_the_record_poll_fails_at_its_deadline():
    recorder: dict = {}

    async def scenario():
        started = asyncio.get_running_loop().time()
        with pytest.raises(pytest.fail.Exception) as intercepted:
            await wait_for_record(recorder, "never_lands", timeout=0.05)
        return intercepted, asyncio.get_running_loop().time() - started

    intercepted, waited = asyncio.run(scenario())
    assert "never_lands" in intercepted.value.args[0]
    assert waited < 2.0  # the deadline fired, not a hang
