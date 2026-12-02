# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Unit tests for eval/anchor_report.py — the anchor report's counter shape.

The writer states both counters; the readers refuse a report that states
none/some. The defensive branches here are the part a mutation gate on the
readers cannot see: a bool ``True`` is an int subclass, and the whole point
of the home is that it is NOT a counter of one.
"""

import pytest

from eval.anchor_report import (
    stated_anchor_counters,
    unstated_anchor_counters,
)


def test_a_report_stating_both_counters_reads_as_a_tuple():
    report = {"n_missed_traces": 2, "n_unmapped_chunk_keys": 0}
    assert stated_anchor_counters(report) == (2, 0)


def test_a_missing_counter_is_unstated_never_a_zero():
    assert unstated_anchor_counters({"n_missed_traces": 0}) == ["n_unmapped_chunk_keys"]
    assert unstated_anchor_counters({}) == ["n_missed_traces", "n_unmapped_chunk_keys"]


def test_a_bool_is_not_a_count():
    # True is an int subclass — a malformed report, not a counter of one.
    assert unstated_anchor_counters(
        {"n_missed_traces": True, "n_unmapped_chunk_keys": 0}
    ) == ["n_missed_traces"]


def test_a_non_dict_report_states_nothing():
    assert unstated_anchor_counters(None) == ["n_missed_traces", "n_unmapped_chunk_keys"]
    assert unstated_anchor_counters("nope") == ["n_missed_traces", "n_unmapped_chunk_keys"]


def test_the_stated_reader_refuses_naming_the_unstated_counters():
    with pytest.raises(RuntimeError, match="n_unmapped_chunk_keys"):
        stated_anchor_counters({"n_missed_traces": 0})
    with pytest.raises(RuntimeError, match="n_missed_traces"):
        stated_anchor_counters("not a report")
