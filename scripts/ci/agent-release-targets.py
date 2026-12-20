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
       agent-release-targets.py prev-tag CURRENT_TAG   (the version-sorted
remote tags on stdin; prints the tag immediately preceding CURRENT_TAG,
or nothing when it is the first)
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
# the test tools, the test tree and the uv workspace lock are copied by no
# Dockerfile stage — their bytes ride no registry tag, so their churn
# moves no target (checked BEFORE the shared-prefix match).
NO_TARGET_PATHS = {
    "components/agent-service/requirements-test.txt",
    "components/agent-service/requirements-test.in",
    "components/agent-service/requirements-integration.txt",
    "components/agent-service/uv.lock",
}
NO_TARGET_PREFIXES = ("components/agent-service/tests/",)

TARGETS = ("base", "pydantic-ai", "deep-agents")


def targets_for(paths) -> set:
    """The affected target set for the release diff's changed paths."""
    affected: set = set()
    for path in paths:
        if path in NO_TARGET_PATHS or path.startswith(NO_TARGET_PREFIXES):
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


def prev_tag(sorted_tags, current) -> str:
    """The tag immediately preceding `current` in the given (already
    version-sorted) order — the previous tag of the release line, NOT the
    global version maximum. A patch release on an older minor must not
    diff against a newer line's tag: the diff would span the other line's
    changes and every promote lane would fail open, re-publishing tags
    whose inputs did not move.

    The caller pipes `git ls-remote --tags --refs` through `sort -V` —
    version ordering stays the shell's contract, this side only picks
    positionally. Exits 2 when `current` is absent from the listing: a
    tag pipeline whose tag the remote cannot see is an API problem, and
    a silent "no previous tag" would publish every tag unscoped.
    """
    previous = ""
    for tag in sorted_tags:
        tag = tag.strip()
        if not tag:
            continue
        if tag == current:
            return previous
        previous = tag
    raise SystemExit(
        f"agent-release-targets.py: current tag {current!r} is not in the remote "
        "tag listing — refusing to derive a previous tag (fail loud)"
    )


def main(argv=None) -> int:
    args = [arg for arg in (argv[1:] if argv is not None else sys.argv[1:]) if arg]
    if args and args[0] == "prev-tag":
        print(prev_tag(sys.stdin.read().splitlines(), args[1]))
        return 0
    affected = targets_for(args)
    for target in sorted(affected):
        print(target)
    return 0


if __name__ == "__main__":
    sys.exit(main())
