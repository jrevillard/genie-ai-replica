# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The TEI reranking adapter: the recorded TEI call, the five selection
strategies, the failure-mode mapping, the confidence calibration."""

import asyncio
import json

import httpx
import pytest

from retrieval_service.adapters.tei_reranking import RerankerInputTooLongError, TeiRerankingAdapter
from retrieval_service.config import AdaptiveConfig, RerankingConfig


def _adapter(handler, strategy="slice", top_n=3, threshold=0.75):
    config = RerankingConfig.load(
        {
            "RERANKING_STRATEGY": strategy,
            "RERANKER_TOP_N": str(top_n),
            "RERANKING_THRESHOLD": str(threshold),
        }
    )
    return TeiRerankingAdapter(
        "http://tei-reranker.test",
        config=config,
        adaptive_config=AdaptiveConfig.load({}),
        transport=httpx.MockTransport(handler),
    )


def _tei_response(scores):
    return httpx.Response(200, json=[{"index": i, "score": s} for i, s in enumerate(scores)])


def _run(adapter, texts, **kwargs):
    return asyncio.run(adapter.rerank("q", texts, **kwargs))


def test_tei_request_body_carries_truncate_false():
    captured = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured["body"] = json.loads(request.content)
        return _tei_response([0.9, 0.5, 0.1])

    _run(_adapter(handler), ["a", "b", "c"])
    assert captured["body"] == {"query": "q", "texts": ["a", "b", "c"], "truncate": False}


def test_slice_keeps_top_n_in_tei_order():
    def handler(request: httpx.Request) -> httpx.Response:
        return _tei_response([0.9, 0.5, 0.1])

    out = _run(_adapter(handler, top_n=2), ["a", "b", "c"])
    assert [(c.text, c.score, c.position) for c in out] == [("a", 0.9, 0), ("b", 0.5, 1)]


def test_threshold_keeps_at_or_above():
    def handler(request: httpx.Request) -> httpx.Response:
        return _tei_response([0.9, 0.75, 0.5])

    out = _run(_adapter(handler, strategy="threshold", threshold=0.75), ["a", "b", "c"])
    assert [c.text for c in out] == ["a", "b"]


def test_slice_threshold_stops_at_the_first_below_threshold():
    def handler(request: httpx.Request) -> httpx.Response:
        return _tei_response([0.9, 0.8, 0.5, 0.95])

    out = _run(_adapter(handler, strategy="slice_threshold", top_n=3, threshold=0.75), ["a", "b", "c", "d"])
    # Pre-sorted descending: stop at the first below-threshold row — 0.5 cuts
    # the list even though a later row (0.95, out of TEI's order) is high.
    assert [c.text for c in out] == ["a", "b"]


def test_knee_threshold_cuts_at_the_knee():
    def handler(request: httpx.Request) -> httpx.Response:
        # Convex decreasing scores whose knee KneeLocator finds at index 4
        # (verified against the pinned kneed): the cut keeps knee + 1 rows.
        return _tei_response([0.95, 0.85, 0.6, 0.25, 0.1, 0.05, 0.02, 0.01])

    out = _run(_adapter(handler, strategy="knee_threshold"), ["a", "b", "c", "d", "e", "f", "g", "h"])
    assert [c.text for c in out] == ["a", "b", "c", "d", "e"]


def test_out_of_range_tei_index_skips_the_document():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=[{"index": 0, "score": 0.9}, {"index": 9, "score": 0.8}])

    out = _run(_adapter(handler, top_n=2), ["a"])
    assert [c.text for c in out] == ["a"]


def test_input_too_long_maps_to_the_dedicated_error():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            422,
            json={"error": "Input size (9000) exceeds maximum allowed (8192)", "error_type": "Validation"},
        )

    with pytest.raises(RerankerInputTooLongError, match="Input size"):
        _run(_adapter(handler), ["a"])


def test_other_failure_maps_to_runtime_error_with_status():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(502, text="bad gateway")

    with pytest.raises(RuntimeError, match="HTTP 502"):
        _run(_adapter(handler), ["a"])


def test_non_list_200_body_maps_to_runtime_error():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"scores": []})

    with pytest.raises(RuntimeError, match="not the scored-list contract"):
        _run(_adapter(handler), ["a"])


def test_adaptive_hard_fails_without_aligned_embeddings():
    def handler(request: httpx.Request) -> httpx.Response:
        return _tei_response([0.9, 0.5])

    with pytest.raises(RuntimeError, match="embeddings missing"):
        _run(_adapter(handler, strategy="adaptive"), ["a", "b"], chunk_embeddings=None, query_embedding=None)


def test_adaptive_selects_by_utility():
    def handler(request: httpx.Request) -> httpx.Response:
        return _tei_response([0.95, 0.6])

    query_vec = [1.0, 0.0]
    chunk_vecs = [[1.0, 0.0], [0.0, 1.0]]
    out = _run(
        _adapter(handler, strategy="adaptive"),
        ["a", "b"],
        chunk_embeddings=chunk_vecs,
        query_embedding=query_vec,
    )
    assert [c.text for c in out] == ["a"]


def test_calibrate_none_returns_raw_and_sigmoid_maps():
    adapter = _adapter(lambda request: _tei_response([]), strategy="slice")
    assert adapter.calibrate(0.42) == pytest.approx(0.42)
    sigmoid = TeiRerankingAdapter(
        "http://tei-reranker.test",
        config=RerankingConfig.load({"RERANKER_SCORE_CALIBRATION": "sigmoid"}),
        transport=httpx.MockTransport(lambda request: _tei_response([])),
    )
    assert sigmoid.calibrate(0.0) == pytest.approx(0.5)
    assert sigmoid.calibrate(10_000.0) == 1.0  # overflow saturates high
    assert sigmoid.calibrate(-10_000.0) == 0.0
    assert sigmoid.calibrate("junk") == 0.0
