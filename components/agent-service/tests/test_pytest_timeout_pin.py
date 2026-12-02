# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The suite fails a wedged defect RED instead of hanging the CI job.

The awaited-persist defect class wedges ``asyncio.run`` — a gate that
never opens and a suite that never ends. ``pytest-timeout`` is the
dependency that turns that wedge into one failed test; the pin proves
BOTH halves:

- the shipped configuration declares the timeout (and the signal method —
  SIGALRM interrupts the awaited call in the main thread and lets the
  suite continue; the thread method would end the process after its
  stack dump, losing every test after the wedge), and
- the mechanism actually fires: a never-opened gate awaited under
  ``asyncio.run`` comes back as a failed test whose timeout reason names
  the wedged await.

The mechanism half runs the wedge in a SUBPROCESS so the pin itself
cannot wedge the suite. The subprocess's outer timeout (50 s) sits UNDER
the suite's own 60 s bound on purpose: if the plugin is installed but
its mechanism silently stops firing, the pin's own AssertionError naming
that diagnosis prints BEFORE the suite timeout could mask it with a
bare ``Failed: Timeout``.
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
    must exceed the subprocess bound. The observed slowest test is ~1.2 s
    (the mock-scheduler subprocess boots), so 60 s is ~50x headroom for
    CI variance — and a wedge still costs one clean red minute."""
    timeout, method = _shipped_settings()
    assert timeout > OUTER_BOUND
    assert method == "signal"


def test_a_wedged_await_fails_red_naming_the_wait_not_hanging(tmp_path):
    """The mechanism, live: the wedged subprocess fails (its timeout
    reason names the wedged await), and it fails WITHIN the pin's own
    outer bound — 50 s, under the suite's 60 s timeout so this pin's
    named diagnosis prints before the suite bound could mask it. A hang
    here means pytest-timeout did not fire, which is exactly the defect
    this pin exists to keep red."""
    timeout, method = _shipped_settings()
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
                f"timeout={min(timeout, 2)}",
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
