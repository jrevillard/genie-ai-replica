# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The anti-vacuous CI guard for a pytest JUnit report — the Python twin of
the shared test:integration job's guard.

The suites self-skip without their service URL, which keeps a bare local run
green - but in CI a skipped (pending) test means a service container, a URL
variable or a provisioning dependency is missing. The shared job refuses any
pending test for that reason; this guard refuses the same conditions for the
agent-service's report: an empty report, a report with no passing test, or
any skipped test fails the run.
"""

import sys
import xml.etree.ElementTree as ET


def main(path: str) -> int:
    try:
        root = ET.parse(path).getroot()
    except (OSError, ET.ParseError) as failure:
        print(
            f"the integration report {path} is missing or unreadable: {type(failure).__name__}: {failure}",
            file=sys.stderr,
        )
        return 1
    suites = [root] if root.tag == "testsuite" else root.findall("testsuite")
    tests = sum(int(suite.get("tests", 0)) for suite in suites)
    skipped = sum(int(suite.get("skipped", 0)) for suite in suites)
    failures = sum(int(suite.get("failures", 0)) for suite in suites)
    errors = sum(int(suite.get("errors", 0)) for suite in suites)
    passed = tests - skipped - failures - errors
    if tests == 0 or passed <= 0:
        print(
            f"no integration test passed: {path} ran {tests}, skipped {skipped}, failed {failures}, errors {errors}",
            file=sys.stderr,
        )
        return 1
    if failures or errors:
        print(
            f"integration run failed: {failures} failed, {errors} errors in {path}",
            file=sys.stderr,
        )
        return 1
    if skipped:
        print(
            f"integration run incomplete: {skipped} of {tests} tests skipped (pending) - "
            "the CI service or its URL variable is missing",
            file=sys.stderr,
        )
        return 1
    print(f"integration run: {passed} passed, {failures} failed, {errors} errors, 0 skipped")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
