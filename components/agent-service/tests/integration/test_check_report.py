# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The anti-vacuous CI guard (tests/integration-helpers/check_report.py) pins
the shared integration job's contract: an empty report, a report with no
passing test, or any skipped (pending) test fails the run.

The suites self-skip without their service, so the guard is the only thing
between a missing service and a green job that ran nothing. Its own mutation
gate: each case is the exact report shape it must judge.
"""

import importlib.util
import subprocess
import sys
from pathlib import Path

import pytest

from repo_layout import discover_repo_root

REPO_ROOT = discover_repo_root(Path(__file__).resolve().parents[2])
CHECK_REPORT = REPO_ROOT / "tests" / "integration-helpers" / "check_report.py" if REPO_ROOT is not None else None
if CHECK_REPORT is None or not CHECK_REPORT.is_file():
    pytest.skip("the shared integration-helpers guard is absent from this checkout", allow_module_level=True)

_spec = importlib.util.spec_from_file_location("integration_helpers_check_report", CHECK_REPORT)
_guard = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_guard)
main = _guard.main

JUNIT = """<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="pytest" tests="{tests}" failures="{failures}" errors="{errors}" skipped="{skipped}">
{cases}
  </testsuite>
</testsuites>
"""

SKIPPED_CASE = '    <testcase classname="suite" name="{name}"><skipped message="no service" /></testcase>'
PASSED_CASE = '    <testcase classname="suite" name="{name}" />'
FAILED_CASE = '    <testcase classname="suite" name="{name}"><failure message="boom" /></testcase>'
ERROR_CASE = '    <testcase classname="suite" name="{name}"><error message="boom" /></testcase>'


def _report(tmp_path, *, passed, skipped, failed=0, errors=0, name="report.xml"):
    cases = [PASSED_CASE.format(name=f"p{index}") for index in range(passed)]
    cases += [SKIPPED_CASE.format(name=f"s{index}") for index in range(skipped)]
    cases += [FAILED_CASE.format(name=f"f{index}") for index in range(failed)]
    cases += [ERROR_CASE.format(name=f"e{index}") for index in range(errors)]
    path = tmp_path / name
    path.write_text(
        JUNIT.format(
            tests=passed + skipped + failed + errors,
            failures=failed,
            errors=errors,
            skipped=skipped,
            cases="\n".join(cases),
        )
    )
    return str(path)


def test_a_run_with_a_real_test_passes(tmp_path):
    assert main(_report(tmp_path, passed=1, skipped=0)) == 0


def test_any_skipped_test_is_refused(tmp_path, capsys):
    """The shared integration job's contract: a pending test fails the run,
    even when the rest of the suite passed."""
    assert main(_report(tmp_path, passed=2, skipped=1)) == 1
    assert "skipped (pending)" in capsys.readouterr().err


def test_an_all_skipped_run_is_refused(tmp_path, capsys):
    assert main(_report(tmp_path, passed=0, skipped=1)) == 1
    assert "no integration test passed" in capsys.readouterr().err


def test_an_empty_run_is_refused(tmp_path):
    assert main(_report(tmp_path, passed=0, skipped=0)) == 1


def test_a_run_with_a_failure_is_refused(tmp_path, capsys):
    assert main(_report(tmp_path, passed=1, skipped=0, failed=1)) == 1
    assert "integration run failed" in capsys.readouterr().err


def test_a_failure_only_run_is_refused(tmp_path, capsys):
    assert main(_report(tmp_path, passed=0, skipped=0, failed=1)) == 1
    assert "integration run failed" in capsys.readouterr().err


def test_a_run_with_an_error_is_refused(tmp_path, capsys):
    assert main(_report(tmp_path, passed=1, skipped=0, errors=1)) == 1
    assert "integration run failed" in capsys.readouterr().err


def test_an_error_only_run_is_refused(tmp_path, capsys):
    assert main(_report(tmp_path, passed=0, skipped=0, errors=1)) == 1
    assert "integration run failed" in capsys.readouterr().err


def test_a_missing_report_is_refused_with_a_named_answer(tmp_path, capsys):
    assert main(str(tmp_path / "absent.xml")) == 1
    assert "missing or unreadable" in capsys.readouterr().err


def test_a_malformed_report_is_refused(tmp_path):
    path = tmp_path / "broken.xml"
    path.write_text("not xml at all")
    assert main(str(path)) == 1


def test_the_command_line_entrypoint_exits_with_the_guard_status(tmp_path):
    passing = _report(tmp_path, passed=1, skipped=0, name="passing.xml")
    failing = _report(tmp_path, passed=2, skipped=1, name="failing.xml")
    ok = subprocess.run([sys.executable, str(CHECK_REPORT), passing], capture_output=True, text=True)
    bad = subprocess.run([sys.executable, str(CHECK_REPORT), failing], capture_output=True, text=True)
    assert (ok.returncode, "skipped (pending)" in bad.stderr) == (0, True)
    assert bad.returncode == 1
