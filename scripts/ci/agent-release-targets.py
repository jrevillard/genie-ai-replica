#!/usr/bin/env python3
# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The agent-service release-target derivation — which image tags a
release moves.

The rule (the operator's, on #2324): a dep-only bump moves the VARIANT's
tag alone; a driver-code change moves the whole family (the driver rides
the shared COPY layer into every image); anything outside the agent
service moves nothing. The promote lanes ask this per release tag and
skip the targets whose bytes did not move — a tag that re-points to the
digest it already pointed at is noise the release surface does not need.

Usage: agent-release-targets.py PATH [PATH ...]   (the release diff paths;
prints the affected target set, one per line)
"""

import sys

# The shared layer: anything under the service that EVERY image copies.
# The variant locks are the exception — each carries only its own
# runtime's dependency on top of the base tree.
SHARED_PREFIX = "components/agent-service/"
# The per-variant dependency files: a change here moves THAT variant's
# tag alone (the base tree's pins — requirements.txt — are SHARED: both
# variant locks include it with -r).
VARIANT_DEPS = {
    "components/agent-service/requirements-pydantic.txt": "pydantic-ai",
    "components/agent-service/requirements-pydantic.in": "pydantic-ai",
    "components/agent-service/requirements-deep-agents.txt": "deep-agents",
    "components/agent-service/requirements-deep-agents.in": "deep-agents",
}
# Paths that feed NO image: the test lock composes the variant locks and
# the test tools — its bytes ride no registry tag, so its churn moves no
# target (checked BEFORE the shared-prefix match).
NO_TARGET_PATHS = {
    "components/agent-service/requirements-test.txt",
    "components/agent-service/requirements-test.in",
}

TARGETS = ("base", "pydantic-ai", "deep-agents")


def targets_for(paths) -> set:
    """The affected target set for the release diff's changed paths."""
    affected: set = set()
    for path in paths:
        if path in NO_TARGET_PATHS:
            continue
        if path in VARIANT_DEPS:
            # A variant lock's change: that variant alone. The lock is
            # the base tree PLUS the runtime — the base pins it carries
            # are checked identical by the lock gate, so the base image's
            # bytes cannot move through this file.
            affected.add(VARIANT_DEPS[path])
        elif path.startswith(SHARED_PREFIX):
            # The shared layer — the base image AND both variant stages
            # inherit it whole (FROM runtime): every target's bytes move.
            affected.update(TARGETS)
    return affected


def main(argv=None) -> int:
    paths = [arg for arg in (argv[1:] if argv is not None else sys.argv[1:]) if arg]
    affected = targets_for(paths)
    for target in sorted(affected):
        print(target)
    return 0


if __name__ == "__main__":
    sys.exit(main())
