# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The suite fails a wedged defect RED instead of hanging the CI job.

The awaited-persist defect class wedges ``asyncio.run`` — a gate that
never opens and a suite that never ends. ``pytest-timeout`` is the
dependency that turns that wedge into one failed test; the pin proves
BOTH halves:

- the shipped configuration declares a generous timeout and the signal
  method (the sizing and the signal-vs-thread rationale live in
  ``pyproject.toml``), and
- the mechanism actually fires: a never-opened gate awaited under
  ``asyncio.run`` comes back as a failed test whose timeout reason names
  the wedged await.

The mechanism half runs the wedge in a SUBPROCESS so the pin itself
cannot wedge the suite; the subprocess's outer bound and its ordering
under the suite's timeout are pinned by ``OUTER_BOUND`` and the
settings test below.
"""

import subprocess
import sys
import tomllib
from pathlib import Path

COMPONENT_DIR = Path(__file__).resolve().parents[1]

# The subprocess bound sits UNDER the shipped suite timeout on purpose
# (the pin's named diagnosis must stay reachable when the mechanism
# breaks) — the settings pin below enforces the ordering.
OUTER_BOUND = 50

# The wedge, as the awaited-persist defect shapes it: a gate that never
# opens, awaited under asyncio.run — the run never returns. The file
# imports nothing from the component (the subprocess runs hermetic, with
# the tmp path as its cwd, so no component ini or conftest applies).
WEDGE_TEST = """\
import asyncio

GATE = None


async def the_wedged_await():
    await GATE.wait()


def test_the_wedge_never_returns():
    global GATE
    GATE = asyncio.Event()
    asyncio.run(the_wedged_await())
"""


def _shipped_settings() -> tuple[int, str]:
    """The timeout and method the shipped pyproject declares."""
    config = tomllib.loads((COMPONENT_DIR / "pyproject.toml").read_text(encoding="utf-8"))
    options = config["tool"]["pytest"]["ini_options"]
    return int(options["timeout"]), options["timeout_method"]


def test_the_shipped_config_declares_a_generous_per_test_timeout():
    """The ini carries the timeout AND the method, and the ordering that
    keeps the mechanism pin's own diagnosis reachable: the suite timeout
    must exceed ``OUTER_BOUND``. The sizing rationale (observed suite
    max, headroom) lives in ``pyproject.toml``."""
    timeout, method = _shipped_settings()
    assert timeout > OUTER_BOUND
    assert method == "signal"


def test_a_wedged_await_fails_red_naming_the_wait_not_hanging(tmp_path):
    """The mechanism, live: the wedged subprocess fails (its timeout
    reason names the wedged await), and it fails WITHIN the pin's own
    outer bound — the named diagnosis prints before the suite bound
    could mask it (see ``OUTER_BOUND``). A hang here means pytest-timeout
    did not fire, which is exactly the defect this pin exists to keep
    red."""
    method = _shipped_settings()[1]
    wedge = tmp_path / "test_wedged_await.py"
    wedge.write_text(WEDGE_TEST, encoding="utf-8")
    try:
        result = subprocess.run(
            [
                sys.executable,
                "-m",
                "pytest",
                str(wedge),
                "-p",
                "no:cacheprovider",
                "-o",
                "timeout=2",
                "-o",
                f"timeout_method={method}",
            ],
            capture_output=True,
            text=True,
            timeout=OUTER_BOUND,
            cwd=str(tmp_path),
        )
    except subprocess.TimeoutExpired as expired:
        raise AssertionError(
            "the wedged subprocess hit the pin's own outer bound: "
            "pytest-timeout did not fire (the suite would hang this way)"
        ) from expired
    output = result.stdout + result.stderr
    assert result.returncode != 0
    assert "Failed: Timeout (" in output
    assert "test_the_wedge_never_returns" in output
    assert "the_wedged_await" in output
