# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The dense recall delta's pure helpers (#2459): the per-query overlap, the
nearest-rank percentile and the accept/reject verdict. The live AQL main is
not exercised here - it needs a served corpus, and the measurement is a venue
run."""

import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from measure_dense_recall_delta import (
    percentile_nearest_rank,
    recall_at_k,
    summarize,
    worst_verdict,
)


def test_recall_at_k_counts_the_overlap_of_the_top_k():
    assert recall_at_k(["a", "b", "c"], ["a", "x", "c"], 3) == 2 / 3


def test_recall_at_k_ignores_order_beyond_the_cut():
    # The exact top-1 is a; the approximate scan puts it at rank 2 - lost.
    assert recall_at_k(["a", "b"], ["b", "a"], 1) == 0.0
    assert recall_at_k(["a", "b"], ["b", "a"], 2) == 1.0


def test_recall_at_k_is_vacuous_for_an_empty_exact_set():
    assert recall_at_k(["a"], ["b"], 0) == 1.0
    assert recall_at_k([], ["b"], 5) == 1.0


def test_recall_at_k_denominator_is_the_exact_set_available():
    # A collection smaller than k: every exact neighbour returned -> 1.0,
    # not 2/100.
    assert recall_at_k(["a", "b"], ["a", "b"], 100) == 1.0


def test_percentile_is_nearest_rank():
    values = [0.1, 0.2, 0.3, 0.4, 0.5] * 4  # 20 samples
    assert percentile_nearest_rank(values, 5) == 0.1  # rank ceil(1) = 1
    assert percentile_nearest_rank(values, 50) == 0.3  # rank 10
    assert percentile_nearest_rank([], 5) == 0.0


def test_summarize_accepts_only_when_mean_and_p5_clear_their_lines():
    good = [{"recall": 1.0}] * 20
    assert summarize(good)["verdict"] == "accept"
    # One zero among twenty: mean 0.95 clears, p5 (the worst sample) does not.
    mixed = [{"recall": 1.0}] * 19 + [{"recall": 0.0}]
    summary = summarize(mixed)
    assert summary["mean"] == 0.95
    assert summary["p5"] == 0.0
    assert summary["verdict"] == "reject"
    assert summary["below_threshold"] == 1


def test_summarize_reports_no_data_on_an_empty_set():
    assert summarize([])["verdict"] == "no-data"


def test_worst_verdict_is_the_worst_by_severity_not_alphabetical():
    # min() over the strings would answer 'accept' (a < n < r).
    probes = [{"metrics": {"verdict": "accept"}}, {"metrics": {"verdict": "reject"}}]
    assert worst_verdict(probes, {"nLists": 64}) == ("reject", False)
    probes = [{"metrics": {"verdict": "accept"}}, {"metrics": {"verdict": "no-data"}}]
    assert worst_verdict(probes, {"nLists": 64}) == ("no-data", False)


def test_worst_verdict_demotes_accept_on_a_degenerate_index():
    probes = [{"metrics": {"verdict": "accept"}}]
    assert worst_verdict(probes, {"nLists": 1}) == ("no-data", True)
    # An ABSENT nLists is unknown (the server's default), never degenerate.
    assert worst_verdict(probes, {}) == ("accept", False)
    assert worst_verdict(probes, {"nLists": None}) == ("accept", False)
    # A non-accept verdict is never relabelled by the degeneracy.
    probes = [{"metrics": {"verdict": "reject"}}]
    assert worst_verdict(probes, {"nLists": 1}) == ("reject", False)
