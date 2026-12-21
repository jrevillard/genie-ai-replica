# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pure policy: RRF fusion arithmetic, per-channel dedup, unkeyed-chunk
isolation, tie order, the ceiling, the label filter — the legacy retriever's
semantics, pinned."""

import pytest

from retrieval_service.core.policy import (
    apply_ceiling,
    chunk_passes_label_filter,
    merge_per_graph_results,
    normalize_chunk_id,
    rrf_fuse,
)
from retrieval_service.ports import RetrievedChunk


def _chunk(key, score=0.0, repo_id=None, graph="GRAPH"):
    return RetrievedChunk(key=key, text=f"t-{key}", score=score, graph_name=graph, repo_id=repo_id)


def _item(key, score):
    return {"chunk": _chunk(key, score), "score": score}


def test_normalize_chunk_id_strips_collection_prefix():
    assert normalize_chunk_id("GRAPH_SOURCE/abc") == "abc"
    assert normalize_chunk_id("abc") == "abc"
    assert normalize_chunk_id(None) is None


def test_rrf_arithmetic_both_channels_rank_one():
    fused = rrf_fuse([_item("a", 0.9)], [_item("a", 5.0)], k=60, dense_weight=1.0, lexical_weight=1.0)
    assert len(fused) == 1
    assert fused[0]["score"] == pytest.approx(1.0 / 61 + 1.0 / 61)


def test_rrf_single_channel_gets_single_contribution():
    fused = rrf_fuse([_item("a", 0.9)], [], k=60)
    assert fused[0]["score"] == pytest.approx(1.0 / 61)


def test_rrf_weights_scale_their_channel():
    fused = rrf_fuse([_item("a", 0.9)], [], k=60, dense_weight=2.0)
    assert fused[0]["score"] == pytest.approx(2.0 / 61)


def test_rrf_per_channel_dedup_keeps_best_rank():
    dense = [_item("a", 0.9), _item("a", 0.8)]
    fused = rrf_fuse(dense, [], k=60)
    assert len(fused) == 1
    assert fused[0]["score"] == pytest.approx(1.0 / 61)  # rank 1 kept, rank 2 dropped


def test_rrf_unkeyed_chunks_stay_distinct():
    dense = [_item(None, 0.9), _item(None, 0.8)]
    fused = rrf_fuse(dense, [], k=60)
    assert len(fused) == 2  # never merged onto one identity


def test_rrf_tie_order_favors_dense_insertion():
    # Same fused score: dense channel inserted first, stable sort keeps it ahead.
    dense = [_item("a", 0.9)]
    bm25 = [_item("b", 5.0)]
    fused = rrf_fuse(dense, bm25, k=60, dense_weight=1.0, lexical_weight=1.0)
    assert [entry["chunk"].key for entry in fused] == ["a", "b"]


def test_rrf_orders_by_fused_rank_desc():
    # RRF consumes the input ORDER as the ranking: rank 1 earns 1/(k+1),
    # rank 2 earns 1/(k+2) — the input scores play no part in the fusion.
    dense = [_item("first", 0.1), _item("second", 0.9)]
    fused = rrf_fuse(dense, [], k=60)
    assert [entry["chunk"].key for entry in fused] == ["first", "second"]
    assert fused[0]["score"] == pytest.approx(1.0 / 61)
    assert fused[1]["score"] == pytest.approx(1.0 / 62)


def test_merge_per_graph_rekeys_by_graph_and_chunk():
    per_graph = [("g1", [_item("a", 0.9), _item("b", 0.8)]), ("g2", [_item("a", 0.7)])]
    fused = merge_per_graph_results(per_graph, k=10, rrf_k=60)
    # The same chunk key in two graphs is TWO entries — the (graph, chunk)
    # pair is the canonical citation handle, so no entry accumulates across
    # graphs and each graph's rank sequence is its own.
    a_entries = [entry for entry in fused if entry["chunk"].key == "a"]
    assert len(a_entries) == 2
    for entry in a_entries:
        assert entry["score"] == pytest.approx(1.0 / 61)  # each is its graph's rank 1
    # Ties keep the first graph's insertion order.
    assert fused[0]["chunk"].key == "a"
    assert len(fused) == 3


def test_merge_per_graph_truncates_to_k():
    per_graph = [("g1", [_item(f"c{i}", 1.0 - i / 100) for i in range(5)])]
    assert len(merge_per_graph_results(per_graph, k=3, rrf_k=60)) == 3


def test_ceiling_drops_out_of_set_repo_row():
    chunks = [_chunk("in", repo_id="repo-1"), _chunk("out", repo_id="repo-2")]
    kept = apply_ceiling(chunks, ["repo-1"])
    assert [c.key for c in kept] == ["in"]


def test_ceiling_keeps_repo_less_row():
    # No resolved repository = nothing to narrow against; the deployment
    # credential's own serving-set scope governs it.
    chunks = [_chunk("legacy")]
    assert [c.key for c in apply_ceiling(chunks, ["repo-1"])] == ["legacy"]


def test_ceiling_none_is_identity():
    # None names NO fence: the deployment credential's serving set governs.
    chunks = [_chunk("a", repo_id="r1"), _chunk("b")]
    assert apply_ceiling(chunks, None) == chunks


def test_ceiling_empty_set_drops_every_attributed_row():
    # [] authorizes no repository: every ATTRIBUTED chunk narrows away. The
    # fence may narrow, never widen — serving all on an empty fence was the
    # #2837 conflation. An unattributable row still passes (nothing to
    # narrow against; /v1/read serves it under the same fence).
    chunks = [_chunk("a", repo_id="r1"), _chunk("b")]
    assert [c.key for c in apply_ceiling(chunks, [])] == ["b"]


def test_label_filter_semantics():
    assert chunk_passes_label_filter(["a", "b"], [], "AND") is True  # no filter = pass
    assert chunk_passes_label_filter([], ["a"], "OR") is False  # filter + no labels = drop
    assert chunk_passes_label_filter(["a"], ["a", "b"], "OR") is True
    assert chunk_passes_label_filter(["a"], ["a", "b"], "AND") is False
    assert chunk_passes_label_filter(["a", "b"], ["a", "b"], "AND") is True
