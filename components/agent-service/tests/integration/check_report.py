# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Refuse a CI integration run where everything skipped.

The suites self-skip without their service URL, which keeps a bare local run
green - but in CI a skipped suite means the service container (or its URL
variable) is missing, and a green job that ran nothing is the failure this
check exists to prevent.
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
    if tests == 0:
        print(f"no integration test ran: {path} carries no test case", file=sys.stderr)
        return 1
    if skipped == tests:
        print(
            f"every integration test skipped ({skipped}/{tests}): the CI service or its URL variable is missing",
            file=sys.stderr,
        )
        return 1
    print(f"integration run: {tests - skipped} ran, {skipped} skipped")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
