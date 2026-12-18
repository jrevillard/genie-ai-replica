# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The anti-vacuous CI guard: an all-skipped integration run must be refused.

The suites self-skip without their service, so the guard is the only thing
between a missing service and a green job that ran nothing. Its own
mutation gate: each case is the exact report shape it must judge.
"""

from check_report import main

JUNIT = """<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="pytest" tests="{tests}" failures="0" errors="0" skipped="{skipped}">
{cases}
  </testsuite>
</testsuites>
"""

SKIPPED_CASE = '    <testcase classname="suite" name="{name}"><skipped message="no service" /></testcase>'
PASSED_CASE = '    <testcase classname="suite" name="{name}" />'


def _report(tmp_path, *, passed, skipped):
    cases = [PASSED_CASE.format(name=f"p{index}") for index in range(passed)]
    cases += [SKIPPED_CASE.format(name=f"s{index}") for index in range(skipped)]
    path = tmp_path / "report.xml"
    path.write_text(JUNIT.format(tests=passed + skipped, skipped=skipped, cases="\n".join(cases)))
    return str(path)


def test_a_run_with_a_real_test_passes(tmp_path):
    assert main(_report(tmp_path, passed=1, skipped=0)) == 0


def test_a_mixed_run_passes(tmp_path):
    assert main(_report(tmp_path, passed=2, skipped=3)) == 0


def test_an_all_skipped_run_is_refused(tmp_path):
    assert main(_report(tmp_path, passed=0, skipped=1)) == 1


def test_an_empty_run_is_refused(tmp_path):
    assert main(_report(tmp_path, passed=0, skipped=0)) == 1


def test_a_missing_report_is_refused_with_a_named_answer(tmp_path, capsys):
    assert main(str(tmp_path / "absent.xml")) == 1
    assert "missing or unreadable" in capsys.readouterr().err


def test_a_malformed_report_is_refused(tmp_path):
    path = tmp_path / "broken.xml"
    path.write_text("not xml at all")
    assert main(str(path)) == 1
