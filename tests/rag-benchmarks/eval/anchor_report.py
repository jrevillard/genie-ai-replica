# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The anchor report's shape — the counters it states.

ONE home for the fact: the anchor's writer (``eval/run_eval.py``) emits
both counters, and every reader that must refuse a partial measurement asks
here. A counter the report does not state is **not** a measured zero: the
writer always states both, so an absent one means the report says nothing
about what it measured — and a reference or a baseline recorded from it would
be a partial measurement in disguise (the silent-zero family, #2153).

Stdlib-only, like every module of the eval toolchain.
"""

from __future__ import annotations

from typing import Any

# The counters the anchor report states.
ANCHOR_COUNTERS = ("n_missed_traces", "n_unmapped_chunk_keys")


def unstated_anchor_counters(report: Any) -> list[str]:
    """The counters the report does not state as a plain integer count.

    A bool is an int subclass but not a count: ``True`` is a malformed
    report, not a counter of one.
    """
    if not isinstance(report, dict):
        return list(ANCHOR_COUNTERS)
    return [
        key
        for key in ANCHOR_COUNTERS
        if not isinstance(report.get(key), int) or isinstance(report.get(key), bool)
    ]


def stated_anchor_counters(report: Any) -> tuple[int, int]:
    """The two counters, read only where the report STATES them.

    Raises RuntimeError naming the unstated counters — the refusing readers
    (the config A reference, the parity baseline) wrap it into their own
    refusal vocabulary. A reader that must not refuse an older artifact
    (E01's M-1 surface over a pre-contract capture) asks
    :func:`unstated_anchor_counters` first and records the absence
    explicitly instead of fabricating zeros.
    """
    unstated = unstated_anchor_counters(report)
    if unstated:
        raise RuntimeError(
            f"the anchor report does not state {', '.join(unstated)} — a counter the report "
            "does not state is not a measured zero"
        )
    return int(report["n_missed_traces"]), int(report["n_unmapped_chunk_keys"])
