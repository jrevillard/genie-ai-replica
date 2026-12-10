# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The ArangoDB retrieval-stage behaviors, asserted against the recorded contract.

The recorded AQL shapes are asserted verbatim (the fixture's ``aql`` fields),
the RRF fusion semantics, the label clause + post-filter (including the
recorded dense-metadata quirk), the batched enrichment and the tolerated
CAP-1 absence.
"""

import asyncio
import json
import threading
from pathlib import Path

import pytest
from conftest import BASELINES_FIXTURES, peer_missing

from capabilities.adapters.arango_retrieval import (
    ArangoRetrievalAdapter,
    build_aql_filter_clause,
    build_aql_repo_fence_clause,
    chunk_passes_label_filter,
    normalize_chunk_id,
    rrf_fuse,
)
from capabilities.adapters.env_config import ArangoConfig, HybridConfig

FIXTURES = BASELINES_FIXTURES

# The recorded contract IS this suite's subject: a checkout without the
# baselines file skips whole (#2309).
pytestmark = pytest.mark.skipif(
    peer_missing(FIXTURES),
    reason="the baselines fixtures are absent from this checkout (component-only layout)",
)


def fixtures():
    return json.loads(FIXTURES.read_text())


def recorded_knobs():
    """The deployed retriever knobs the fixtures record."""
    return fixtures()["measured"]["deployed_env"]["retriever"]


def make_adapter(rows_per_query=None, views=None, config_env=None, graph_name=None):
    """An adapter over a fake python-arango database handle.

    ``rows_per_query`` maps a marker (a distinctive substring of the AQL) to
    the rows that query returns. Every executed query is captured.
    ``graph_name`` selects the leg's graph (default: the env's legacy graph).
    ``views`` names the ArangoSearch views the fake database carries; left
    unset it is DERIVED from the graph (``<graph>_BM25_VIEW``), so the leg's
    graph and its view stay one fact — a test that names only ``graph_name``
    still sees its own view, never the legacy one.
    """
    executed: list[tuple[str, dict]] = []
    row_map = rows_per_query or {}
    env = config_env if config_env is not None else {}
    arango_config = ArangoConfig.load({**recorded_knobs_env(), **env})
    hybrid = HybridConfig.load({**recorded_knobs_env(), **env})
    leg = graph_name or arango_config.graph_name
    view_names = views if views is not None else (f"{leg}_BM25_VIEW",)

    class FakeCursor:
        def __init__(self, rows, query=""):
            self._rows = rows
            self._query = query

        def __iter__(self):
            # Records the query and the thread that drains the cursor: the
            # retrieval legs must materialize it inside their worker thread —
            # a drain on the event-loop thread is the recorded defect.
            iterated_on.append((self._query, threading.current_thread()))
            return iter(self._rows)

    class FakeAql:
        def execute(self, query, count=False, batch_size=None, ttl=None, bind_vars=None, **_):
            executed.append((query, bind_vars))
            for marker, rows in row_map.items():
                if marker in query:
                    return FakeCursor(rows, query)
            return FakeCursor([], query)

    class FakeDb:
        aql = FakeAql()

        def views(self):
            return [{"name": v} for v in view_names]

        def create_arangosearch_view(self, name, properties):
            created.append((name, properties))

    created: list = []
    iterated_on: list = []
    db = FakeDb()
    adapter = ArangoRetrievalAdapter(db, arango_config, hybrid, graph_name=graph_name)
    adapter.executed = executed
    adapter.created = created
    adapter.iterated_on = iterated_on
    return adapter


def recorded_knobs_env():
    """The deployed knob values, as the venue's env carries them."""
    env = {}
    for key, value in recorded_knobs().items():
        if key.startswith("RETRIEVER_") or key.startswith("ARANGO_"):
            env[key] = value
    # The measured env block carries the URL; keep it for the config load.
    return env


def run(coroutine):
    return asyncio.run(coroutine)


# ---------------------------------------------------------------------
# Dense leg
# ---------------------------------------------------------------------


def test_dense_search_runs_the_recorded_bruteforce_cosine_aql():
    adapter = make_adapter({"COSINE_SIMILARITY": [{"key": "c1", "text": "a", "score": 0.9}]})
    run(adapter.dense_search([0.1] * 4, [], "OR"))
    aql, bind_vars = adapter.executed[0]
    assert "@@collection" in aql
    assert "COSINE_SIMILARITY(doc.embedding, @embedding)" in aql
    assert "SORT score DESC" in aql
    assert "LIMIT @k" in aql
    assert bind_vars["k"] == 20  # the deployed RETRIEVER_ARANGO_K
    assert bind_vars["@collection"] == "GRAPH_SOURCE"  # search_start=chunk, graph GRAPH


def test_dense_threshold_applies_after_the_top_k_cut_not_inside_the_aql():
    """The recorded wrapper filters the top-k AFTER the cut: the AQL must NOT
    carry a threshold, and rows below it are dropped in Python."""
    rows = [
        {"key": "c1", "text": "a", "score": 0.5},
        {"key": "c2", "text": "b", "score": 0.3},
        {"key": "c3", "text": "c", "score": 0.1},  # below the 0.2 threshold
    ]
    adapter = make_adapter({"COSINE_SIMILARITY": rows})
    results = run(adapter.dense_search([0.1] * 4, [], "OR"))
    aql, _bind = adapter.executed[0]
    assert "score_threshold" not in aql and "FILTER score >=" not in aql
    assert [r["doc"].key for r in results] == ["c1", "c2"]


def test_dense_rows_carry_no_chunk_labels_so_a_label_filter_drops_them_all():
    """The recorded quirk: dense results have empty metadata, so the
    defense-in-depth filter drops EVERY dense result when labels are active."""
    rows = [{"key": "c1", "text": "a", "score": 0.9}]
    adapter = make_adapter({"COSINE_SIMILARITY": rows})
    results = run(adapter.dense_search([0.1] * 4, ["L1"], "OR"))
    assert results == []


def test_dense_leg_failure_returns_empty_and_never_raises():
    class FakeAql:
        @staticmethod
        def execute(query, count=False, batch_size=None, ttl=None, bind_vars=None, **_):
            raise RuntimeError("db down")

    class FakeDb:
        aql = FakeAql()

    config = ArangoConfig.load(recorded_knobs_env())
    adapter = ArangoRetrievalAdapter(FakeDb(), config, HybridConfig.load(recorded_knobs_env()))
    assert run(adapter.dense_search([0.1], [], "OR")) == []


def test_dense_row_with_null_score_is_skipped_not_raised():
    """A partially indexed collection carries chunks without an embedding:
    COSINE_SIMILARITY returns null for them, and a null score reaching the
    float() coercion raises OUTSIDE the execute try — the whole run fails
    where the dense leg must degrade to the remaining scored rows."""
    rows = [
        {"key": "c1", "text": "a", "score": None},
        {"key": "c2", "text": "b", "score": 0.9},
    ]
    adapter = make_adapter({"COSINE_SIMILARITY": rows})
    results = run(adapter.dense_search([0.1] * 4, [], "OR"))
    assert [r["doc"].key for r in results] == ["c2"]
    assert [r["doc"].score for r in results] == [0.9]


# ---------------------------------------------------------------------
# BM25 leg
# ---------------------------------------------------------------------


def test_bm25_search_runs_the_recorded_view_aql_on_the_raw_query():
    rows = [{"key": "c9", "text": "x", "chunk_labels": ["L1"], "score": 5.0}]
    adapter = make_adapter({"BM25_VIEW": rows})
    results = run(adapter.bm25_search("raw query", "GRAPH", ["L1"], "OR"))  # noqa: F841 — rows are not the subject
    aql, bind_vars = adapter.executed[0]
    assert "FOR doc IN `GRAPH_BM25_VIEW`" in aql
    assert "SEARCH ANALYZER(doc.text IN TOKENS(@query, @analyzer), @analyzer)" in aql
    assert "BM25(doc)" in aql
    assert "SORT _bm25_score DESC" in aql
    assert bind_vars["query"] == "raw query"  # the RAW text, never the prefixed one
    assert bind_vars["analyzer"] == "text_en"
    assert bind_vars["n"] == 50  # max(k=20, BM25_CANDIDATES=50)


def test_bm25_label_postfilter_drops_rows_that_fail_the_strategy():
    rows = [
        {"key": "c1", "text": "x", "chunk_labels": ["L1"], "score": 5.0},
        {"key": "c2", "text": "y", "chunk_labels": ["L2"], "score": 4.0},  # fails AND
        {"key": "c3", "text": "z", "chunk_labels": None, "score": 3.0},  # no labels
    ]
    adapter = make_adapter({"BM25_VIEW": rows})
    results = run(adapter.bm25_search("q", "GRAPH", ["L1"], "AND"))
    assert [r["doc"].key for r in results] == ["c1"]


def test_bm25_leg_failure_returns_empty_and_flags_the_degradation():
    class FakeAql:
        @staticmethod
        def execute(query, count=False, batch_size=None, ttl=None, bind_vars=None, **_):
            if "BM25_VIEW" in query:
                raise RuntimeError("view broken")

            class C:
                def __iter__(self):
                    return iter([])

            return C()

    class FakeDb:
        aql = FakeAql()

        def views(self):
            return [{"name": "GRAPH_BM25_VIEW"}]

    config = ArangoConfig.load(recorded_knobs_env())
    adapter = ArangoRetrievalAdapter(FakeDb(), config, HybridConfig.load(recorded_knobs_env()))
    assert run(adapter.bm25_search("q", "GRAPH", [], "OR")) == []
    assert adapter.bm25_degraded is True


def test_bm25_view_is_never_created_and_a_present_view_is_cached(caplog):
    """The view has ONE creator - dataprep, at ingest (ADR-017 D13): the
    agent's least-privilege credential holds no schema rights, so the
    adapter checks and never creates."""
    adapter = make_adapter(views=["GRAPH_BM25_VIEW"])
    run(adapter.bm25_search("q", "GRAPH", [], "OR"))
    run(adapter.bm25_search("q", "GRAPH", [], "OR"))
    assert adapter.created == []
    # Cached on success: the second call does not re-list the views.
    assert "GRAPH" in adapter._bm25_views_ensured
    assert adapter._bm25_views_warned == set()


def test_bm25_view_absence_warns_once_and_is_rechecked_every_request(caplog):
    adapter = make_adapter(views=[])
    with caplog.at_level("WARNING"):
        assert run(adapter.bm25_search("q", "GRAPH", [], "OR")) == []
        assert run(adapter.bm25_search("q", "GRAPH", [], "OR")) == []
    # Never created, never cached as present.
    assert adapter.created == []
    assert adapter._bm25_views_ensured == set()
    # The warning is once per graph; the check itself re-runs (no negative
    # caching), so a view dataprep creates later is picked up without a
    # restart. The AQL is never sent to a non-existent view.
    warnings = [r for r in caplog.records if "does not exist yet" in r.getMessage()]
    assert len(warnings) == 1
    assert all("_BM25_VIEW" not in query for query, _ in adapter.executed)


def test_bm25_view_check_failure_logs_once_and_never_caches():
    class FakeDb:
        def views(self):
            raise RuntimeError("connection refused")

    config = ArangoConfig.load(recorded_knobs_env())
    adapter = ArangoRetrievalAdapter(FakeDb(), config, HybridConfig.load(recorded_knobs_env()))
    assert run(adapter.bm25_search("q", "GRAPH", [], "OR")) == []
    assert run(adapter.bm25_search("q", "GRAPH", [], "OR")) == []
    # Retried on the next request: the cache keeps failures out.
    assert adapter._bm25_views_ensured == set()


# ---------------------------------------------------------------------
# Fusion
# ---------------------------------------------------------------------


def _ns(key):
    from types import SimpleNamespace

    return SimpleNamespace(key=key)


def test_rrf_fuse_weights_by_rank_over_newly_seen_ids():
    dense = [{"doc": _ns("a"), "score": 0.9}, {"doc": _ns("b"), "score": 0.8}]
    bm25 = [{"doc": _ns("b"), "score": 5.0}, {"doc": _ns("c"), "score": 4.0}]
    fused = rrf_fuse(dense, bm25, k=60, dense_weight=1.0, lexical_weight=1.0)
    scores = {entry["doc"].key: entry["score"] for entry in fused}
    # a: dense rank 1 → 1/61. b: dense rank 2 (1/62) + bm25 rank 1 (1/61). c: bm25 rank 2 (1/62).
    assert scores["a"] == pytest.approx(1 / 61)
    assert scores["b"] == pytest.approx(1 / 62 + 1 / 61)
    assert scores["c"] == pytest.approx(1 / 62)
    # b tops the fused order; ties keep insertion order (dense first).
    assert [entry["doc"].key for entry in fused] == ["b", "a", "c"]


def test_rrf_fuse_strips_collection_prefix_and_keeps_unkeyed_standalone():
    dense = [{"doc": _ns("GRAPH/x"), "score": 0.9}]
    bm25 = [{"doc": _ns("x"), "score": 5.0}, {"doc": _ns(None), "score": 1.0}]
    fused = rrf_fuse(dense, bm25)
    assert len(fused) == 2
    # GRAPH/x and x are ONE identity: the fused entry carries BOTH rank
    # contributions (dense rank 1 + bm25 rank 1), whichever doc object it kept.
    fused_entry = next(entry for entry in fused if entry["doc"].key in ("x", "GRAPH/x"))
    assert fused_entry["score"] == pytest.approx(1 / 61 + 1 / 61)
    # The unkeyed doc is kept standalone (its own entry).
    standalone = [entry for entry in fused if entry["doc"].key is None]
    assert len(standalone) == 1


def test_rrf_ties_keep_insertion_order_favouring_the_dense_channel():
    dense = [{"doc": _ns("a"), "score": 0.5}]
    bm25 = [{"doc": _ns("b"), "score": 5.0}]
    fused = rrf_fuse(dense, bm25, k=60)
    # Same rank-1 contribution both sides → tie → dense (inserted first) wins.
    assert fused[0]["doc"].key == "a"


def test_fusion_failure_falls_back_to_dense_only(monkeypatch):
    rows = [{"key": "c1", "text": "a", "score": 0.9}]
    adapter = make_adapter({"COSINE_SIMILARITY": rows})
    run(adapter.bm25_search("q", "GRAPH", [], "OR"))  # ensure the view exists

    import capabilities.adapters.arango_retrieval as module

    def broken_fuse(*args, **kwargs):
        raise RuntimeError("boom")

    monkeypatch.setattr(module, "rrf_fuse", broken_fuse)
    results = run(adapter.fused_candidates([0.1], "q", []))
    assert [r["doc"].key for r in results] == ["c1"]


def test_fusion_rescues_a_dense_empty_result():
    bm25_rows = [{"key": "c9", "text": "x", "chunk_labels": None, "score": 5.0}]
    adapter = make_adapter({"BM25_VIEW": bm25_rows})  # the dense query returns nothing
    results = run(adapter.fused_candidates([0.1], "q", []))
    assert [r["doc"].key for r in results] == ["c9"]


def test_hybrid_disabled_is_a_true_noop():
    env = dict(recorded_knobs_env())
    env["RETRIEVER_HYBRID_RETRIEVAL_ENABLED"] = "false"
    rows = [{"key": "c1", "text": "a", "score": 0.9}]
    adapter = make_adapter({"COSINE_SIMILARITY": rows}, config_env=env)
    run(adapter.fused_candidates([0.1], "q", []))
    assert all("BM25_VIEW" not in aql for aql, _ in adapter.executed)


def test_fused_list_is_truncated_to_k():
    bm25_rows = [{"key": f"c{i}", "text": "x", "chunk_labels": None, "score": 5.0 - i} for i in range(30)]
    adapter = make_adapter({"BM25_VIEW": bm25_rows})
    results = run(adapter.fused_candidates([0.1], "q", []))
    assert len(results) == 20  # RETRIEVER_ARANGO_K


# ---------------------------------------------------------------------
# Label clause + post-filter
# ---------------------------------------------------------------------


def test_label_clause_matches_the_recorded_aql_for_both_strategies():
    assert (
        build_aql_filter_clause(["L1", "L2"], "OR")
        == 'FILTER (doc.chunk_labels != null) AND (["L1", "L2"] ANY IN doc.chunk_labels)'
    )
    assert (
        build_aql_filter_clause(["L1", "L2"], "AND")
        == 'FILTER (doc.chunk_labels != null) AND (["L1", "L2"] ALL IN doc.chunk_labels)'
    )


def test_no_labels_emits_no_clause_at_all():
    assert build_aql_filter_clause([], "OR") == ""
    assert build_aql_filter_clause(None, "OR") == ""


def test_labels_are_escaped_against_aql_injection():
    clause = build_aql_filter_clause(['say "hi"\\', "tab\tlabel"], "OR")
    assert '"say \\"hi\\"\\\\' in clause
    assert "tab\\tlabel" in clause


def test_invalid_strategy_is_a_value_error():
    with pytest.raises(ValueError, match="Invalid filter_strategy"):
        build_aql_filter_clause(["L1"], "XOR")


def test_post_filter_semantics():
    # No filter → everything passes; empty labels on a chunk → dropped when active.
    assert chunk_passes_label_filter(["L1"], [], "OR") is True
    assert chunk_passes_label_filter(None, ["L1"], "OR") is False
    assert chunk_passes_label_filter([], ["L1"], "OR") is False
    assert chunk_passes_label_filter(["L1", "L2"], ["L1", "L3"], "AND") is False
    assert chunk_passes_label_filter(["L1", "L2"], ["L1", "L3"], "OR") is True


# ---------------------------------------------------------------------
# Enrichment: file_id + CAP-1
# ---------------------------------------------------------------------


def _chunk(key, text="t"):
    from capabilities.retrieval import RetrievedChunk

    return RetrievedChunk(key=key, text=text, score=0.9)


def _enrichment_adapter():
    rows_file_id = [
        {"key": "c1", "file_id": "f1"},
        {"key": "c2", "file_id": None},
    ]
    rows_identity = [{"key": "c1", "repo_id": "repo-1", "bundle_version": 3}]
    # The OKF pillar is deployed in this deployment: the CAP-1 identity join
    # is part of the retrieval.
    adapter = make_adapter(
        {"file_id: doc.file_id": rows_file_id, "okf_concepts_meta": rows_identity},
        config_env={"OKF_ENABLED": "1"},
    )
    return adapter


def test_file_id_enrichment_is_one_batched_aql_and_yields_lists():
    adapter = _enrichment_adapter()
    results = [{"doc": _chunk("c1", "a"), "score": 0.9}]
    run(adapter.enrich(results))
    enrichment_queries = [
        aql for aql, _ in adapter.executed if "doc._key IN @chunk_ids" in aql and "okf_concepts_meta" not in aql
    ]
    assert len(enrichment_queries) == 1  # ONE batched AQL for all chunks
    assert results[0]["doc"].file_ids == ["f1"]


def test_absent_file_id_yields_empty_list_never_null():
    adapter = _enrichment_adapter()
    results = [{"doc": _chunk("c2", "b"), "score": 0.8}]
    run(adapter.enrich(results))
    assert results[0]["doc"].file_ids == []


def test_cap1_join_resolves_repo_and_bundle_version():
    adapter = _enrichment_adapter()
    results = [{"doc": _chunk("c1", "a"), "score": 0.9}]
    run(adapter.enrich(results))
    assert results[0]["doc"].repo_id == "repo-1"
    assert results[0]["doc"].bundle_version == 3


def test_cap1_identity_absent_leaves_the_chunk_unattributed_without_warning():
    adapter = _enrichment_adapter()
    results = [{"doc": _chunk("c2", "b"), "score": 0.8}]
    run(adapter.enrich(results))
    assert results[0]["doc"].repo_id is None
    assert results[0]["doc"].bundle_version is None


def test_cap1_join_failure_skips_enrichment_and_flags_degradation():
    rows_file_id = [{"key": "c1", "file_id": "f1"}]
    adapter = make_adapter(
        {
            "file_id: doc.file_id": rows_file_id,
            "okf_concepts_meta": RuntimeErrorTriggered(),
        },
        config_env={"OKF_ENABLED": "1"},
    )
    results = [{"doc": _chunk("c1", "a"), "score": 0.9}]
    run(adapter.enrich(results))
    assert results[0]["doc"].repo_id is None
    assert adapter.cap1_degraded is True


def test_cap1_join_is_not_attempted_when_the_okf_pillar_is_not_deployed():
    """A deployment that does NOT run the OKF pillar pays for no lookup.

    The identity join reads the pillar's control-plane collection, which is
    not there — so the join is not attempted at all: no query, no error, no
    degradation. The chunks are served unattributed (the recorded behaviour
    for an absent identity document) and the retrieval keeps its outcome.
    """

    rows_file_id = [{"key": "c1", "file_id": "f1"}]
    adapter = make_adapter({"file_id: doc.file_id": rows_file_id})
    results = [{"doc": _chunk("c1", "a"), "score": 0.9}]
    run(adapter.enrich(results))
    assert [aql for aql, _ in adapter.executed if "okf_concepts_meta" in aql] == []
    assert results[0]["doc"].file_ids == ["f1"]
    assert results[0]["doc"].repo_id is None
    assert adapter.cap1_degraded is False


def test_cap1_join_over_a_missing_collection_is_tolerated_not_degraded():
    """The recorded contract's "collection-level tolerated absence".

    The join is attempted (the pillar is deployed) and the collection is not
    there: the chunks are served unattributed and the leg is NOT broken — the
    retrieval keeps its normal outcome.
    """

    rows_file_id = [{"key": "c1", "file_id": "f1"}]
    adapter = make_adapter(
        {
            "file_id: doc.file_id": rows_file_id,
            "okf_concepts_meta": MissingCollectionTriggered(),
        },
        config_env={"OKF_ENABLED": "1"},
    )
    results = [{"doc": _chunk("c1", "a"), "score": 0.9}]
    run(adapter.enrich(results))
    assert results[0]["doc"].repo_id is None
    assert adapter.cap1_degraded is False


def test_cap1_join_tolerates_the_absence_by_the_error_code_not_by_the_wording():
    """The decision is the ERROR CODE, not the server's phrase.

    The join reads ONE collection, so "data source not found" on it is the
    tolerated absence whatever the server calls it. A wording the rule did
    not expect turned the tolerated absence into a degradation: every
    answer replaced by the insufficiency message, on a deployment that
    never ran the pillar.
    """

    rows_file_id = [{"key": "c1", "file_id": "f1"}]
    adapter = make_adapter(
        {
            "file_id: doc.file_id": rows_file_id,
            "okf_concepts_meta": UnwordedMissingCollectionTriggered(),
        },
        config_env={"OKF_ENABLED": "1"},
    )
    results = [{"doc": _chunk("c1", "a"), "score": 0.9}]
    run(adapter.enrich(results))
    assert results[0]["doc"].repo_id is None
    assert adapter.cap1_degraded is False


class RuntimeErrorTriggered:
    """A row-map entry that raises when its query runs."""

    def __iter__(self):
        raise RuntimeError("collection missing")


class MissingCollectionError(Exception):
    """ArangoDB's "collection or view not found", as python-arango reports it."""

    error_code = 1203

    def __init__(self) -> None:
        super().__init__("[HTTP 404][ERR 1203] collection or view not found: okf_concepts_meta")


class MissingCollectionTriggered:
    """A row-map entry that raises the collection-not-found failure."""

    def __iter__(self):
        raise MissingCollectionError()


class UnwordedMissingCollectionError(Exception):
    """The same failure, as a server that words it differently would raise it."""

    error_code = 1203

    def __init__(self) -> None:
        super().__init__("[HTTP 404][ERR 1203] data source not found")


class UnwordedMissingCollectionTriggered:
    """A row-map entry that raises the collection-not-found failure, unworded."""

    def __iter__(self):
        raise UnwordedMissingCollectionError()


def test_cap1_join_is_the_recorded_graph_scoped_concept_join():
    adapter = _enrichment_adapter()
    results = [{"doc": type("D", (), {"key": "c1", "text": "a"})(), "score": 0.9}]
    run(adapter.enrich(results))
    identity_aql = next(aql for aql, _ in adapter.executed if "okf_concepts_meta" in aql)
    assert "FILTER m.graph_name == @graph_name" in identity_aql
    assert "m.concept_id == doc.file_id" in identity_aql
    assert "LET meta = FIRST(" in identity_aql
    _, bind_vars = next((a, b) for a, b in adapter.executed if "okf_concepts_meta" in a)
    assert bind_vars["graph_name"] == "GRAPH"


# ---------------------------------------------------------------------
# The interim per-repo content fence (ADR-017 D10)
# ---------------------------------------------------------------------
#
# Until slice 11 moves corpus reads behind the retriever, the agent's chunk
# query itself honours the rule the metadata card path enforces through
# okf-server: a restricted or unpublished repository contributes nothing.
# The fence is a query-side predicate on both legs (dense and BM25) of an
# OKF leg; the legacy graph is not a repository and is never fenced.
# These tests pin the predicate's PRESENCE and its SHAPE on each leg, and
# its absence on the legacy leg and on a deployment without the OKF pillar.
# It is deleted by slice 11, not kept.


def _fence_clause(adapter, marker):
    """The AQL of the one executed query containing ``marker``."""
    matches = [aql for aql, _ in adapter.executed if marker in aql]
    assert len(matches) == 1, f"expected one {marker} query, got {len(matches)}"
    return matches[0]


def _assert_owner_fence(aql):
    """The fence's full contract, asserted on the RENDERED AQL.

    The join and every gate are pinned on the rendered query; the two
    fail-closed comparisons are pinned by VALUE on the clause, each with a
    mutation that must break it:

    * ``> 0 AND LENGTH(`` - the existence clause: a chunk with no meta row
      is excluded (inverted to ``== 0`` it admits every unattributable
      chunk);
    * the clause ENDS with ``) == 0`` - the every-row clause: rows with no
      permitted repository must number zero (inverted to ``> 0`` it admits
      exactly the chunks that fail a gate);
    * ``== 0`` appears twice (the inner repo check and the outer row
      check) - flipping the inner one to ``> 0`` breaks the twin rule.

    The inner ``LIMIT 1`` is an efficiency ceiling, not a semantic: it is
    NOT pinned, so removing it does not fail the suite.
    """
    clause = build_aql_repo_fence_clause()
    # Every gate the card path stacks, in the repository subquery.
    assert "FOR fence IN okf_repositories" in aql
    assert "fence.lifecycle_state == 'publish'" in aql
    assert "fence.ingested_at != null" in aql
    assert "fence.deleted_at == null" in aql
    assert "fence.acl.restricted != true" in aql
    # The join, PER CLAUSE: the existence clause and the every-row clause
    # each bind this leg's graph and this chunk's file_id, then the row's
    # repo_id. A whole-string check would hide a filter deleted from ONE
    # clause (the token still matches the other): an existence clause
    # without the concept filter admits every chunk as soon as the graph
    # has any meta row, and without the graph filter it admits a chunk
    # attributed in ANOTHER graph.
    existence, every_row = clause.split(") > 0 AND LENGTH(")
    for name, part in (("existence", existence), ("every-row", every_row)):
        assert "m.graph_name == @fence_graph" in part, f"{name} clause lost the graph binding"
        assert "m.concept_id == doc.file_id" in part, f"{name} clause lost the concept binding"
    # The repository resolution lives in the every-row clause only.
    assert "fence._key == m.repo_id" in every_row
    assert "fence.acl.restricted != true" in every_row
    # Fail-closed polarity, by value.
    assert ") > 0 AND LENGTH(" in clause
    assert clause.rstrip().endswith(") == 0")
    assert clause.count("== 0") == 2
    # No weaker terminal test: `FIRST(...) != null` admits a chunk on one
    # permitted twin row whatever the rest say.
    assert "FIRST(" not in clause
    # It runs BEFORE the top-k cut: a fenced row must not consume a slot.
    # Pinned against the leg's own LIMIT bind, not the fence's inner LIMIT 1.
    assert aql.index("okf_repositories") < aql.rindex("LIMIT @")


def test_dense_leg_carries_the_owner_fence_on_an_okf_graph():
    adapter = make_adapter({"COSINE_SIMILARITY": []}, config_env={"OKF_ENABLED": "1"}, graph_name="OKF_gov_v1")
    run(adapter.dense_search([0.1], [], "OR"))
    aql = _fence_clause(adapter, "COSINE_SIMILARITY")
    _assert_owner_fence(aql)
    assert build_aql_repo_fence_clause() in aql
    # And it reads THIS leg's graph, not the env default.
    _, bind_vars = next((a, b) for a, b in adapter.executed if "COSINE_SIMILARITY" in a)
    assert bind_vars["fence_graph"] == "OKF_gov_v1"


def test_bm25_leg_carries_the_same_owner_fence():
    adapter = make_adapter(
        {"BM25_VIEW": []},
        views=("OKF_gov_v1_BM25_VIEW",),
        config_env={"OKF_ENABLED": "1"},
        graph_name="OKF_gov_v1",
    )
    run(adapter.bm25_search("q", "OKF_gov_v1", [], "OR"))
    aql = _fence_clause(adapter, "BM25(")
    _assert_owner_fence(aql)
    assert build_aql_repo_fence_clause() in aql


def test_legacy_graph_leg_is_never_fenced():
    """The legacy free-form corpus is not a repository: no repository doc
    names its graph, so a fence there would empty it. The fence applies to
    the OKF legs only (the pillar runs here, so the absence is the GRAPH
    rule, not the flag)."""
    adapter = make_adapter(
        {"COSINE_SIMILARITY": [], "BM25_VIEW": []},
        views=("GRAPH_BM25_VIEW",),
        config_env={"OKF_ENABLED": "1"},
    )
    run(adapter.dense_search([0.1], [], "OR"))
    run(adapter.bm25_search("q", "GRAPH", [], "OR"))
    for aql, _ in adapter.executed:
        assert "okf_repositories" not in aql


def test_no_fence_on_a_deployment_without_the_okf_pillar(caplog):
    """The fence reads the OKF control plane's collection: on a deployment
    that does not run the pillar it would fail every query. The deployment's
    own OKF_ENABLED gates it, exactly as it gates the CAP-1 join.

    The skip is LOUD (once per graph per process): a content control that
    silently stops applying is the misconfiguration this warning exists
    for. Two legs, one warning."""
    from capabilities.adapters.arango_retrieval import _report_fence_skipped

    _report_fence_skipped.cache_clear()
    adapter = make_adapter(
        {"COSINE_SIMILARITY": [], "BM25_VIEW": []},
        views=("OKF_gov_v1_BM25_VIEW",),
        graph_name="OKF_gov_v1",
    )
    with caplog.at_level("WARNING"):
        run(adapter.dense_search([0.1], [], "OR"))
        run(adapter.dense_search([0.1], [], "OR"))
        run(adapter.bm25_search("q", "OKF_gov_v1", [], "OR"))
    dense_queries = [aql for aql, _ in adapter.executed if "COSINE_SIMILARITY" in aql]
    assert len(dense_queries) == 2
    bm25_queries = [aql for aql, _ in adapter.executed if "BM25(" in aql]
    assert len(bm25_queries) == 1
    for aql in dense_queries + bm25_queries:
        assert "okf_repositories" not in aql
    warnings = [record for record in caplog.records if "fence is NOT applied" in record.message]
    assert len(warnings) == 1, "one warning per graph per process, not one per leg per request"


# ---------------------------------------------------------------------
# Config / identity guards
# ---------------------------------------------------------------------


def test_normalize_chunk_id_strips_collection_prefix():
    assert normalize_chunk_id("GRAPH/x") == "x"
    assert normalize_chunk_id("x") == "x"
    assert normalize_chunk_id(None) is None


def test_boot_validation_rejects_out_of_record_values():
    for key, bad, good in (
        ("RETRIEVER_ARANGO_FILTER_STRATEGY", "XOR", "OR"),
        ("RETRIEVER_ARANGO_SEARCH_MODE", "hybrid", "vector"),
        ("RETRIEVER_ARANGO_SEARCH_START", "node", "chunk"),
        ("RETRIEVER_ARANGO_DISTANCE_STRATEGY", "EUCLIDEAN", "COSINE"),
    ):
        env = dict(recorded_knobs_env())
        env[key] = bad
        with pytest.raises(ValueError):
            ArangoConfig.load(env)
        env[key] = good
        ArangoConfig.load(env)


def test_invalid_filter_strategy_boot_error_matches_the_recorded_pattern():
    """An invalid env strategy is a ValueError from the adapter's
    fail-closed load — the host's lazy assembly turns it into a per-run
    503 naming the knob (the pod itself boots and stays up)."""
    env = dict(recorded_knobs_env())
    env["RETRIEVER_ARANGO_FILTER_STRATEGY"] = "not-a-strategy"
    with pytest.raises(ValueError, match="RETRIEVER_ARANGO_FILTER_STRATEGY"):
        ArangoConfig.load(env)


def test_recorded_inert_knobs_are_accepted_without_effect():
    env = dict(recorded_knobs_env())
    env["RETRIEVER_ARANGO_DISTANCE_THRESHOLD"] = "1"  # read by nobody
    env["RETRIEVER_ARANGO_FETCH_K"] = "30"  # mmr-only
    config = ArangoConfig.load(env)
    assert config.k == 20 and config.score_threshold == 0.2


def test_graph_name_charset_guard():
    """The graph name reaches a backticked AQL identifier, so the charset
    guard refuses it — on the authorization channel, before any resolution."""
    from capabilities.contract import AuthorizationError, OperationName
    from capabilities.identifiers import validate_graph_name

    operation = OperationName.SEARCH_KNOWLEDGE
    assert validate_graph_name("GRAPH", operation=operation) == "GRAPH"
    assert validate_graph_name("OKF_slug_v1", operation=operation) == "OKF_slug_v1"
    with pytest.raises(AuthorizationError):
        validate_graph_name("GRAPH}` RETURN malice //", operation=operation)
    with pytest.raises(AuthorizationError):
        validate_graph_name("", operation=operation)


def test_the_modules_aql_doubles_track_the_real_driver_signature():
    """Every ``execute`` double in this module carrying ``bind_vars`` must
    take it in the real driver's position — a double that takes it second
    would mask a positional bind-dict regression (see conftest helper)."""
    from conftest import assert_module_aql_fakes_faithful

    assert_module_aql_fakes_faithful(Path(__file__))


# ---------------------------------------------------------------------
# Cursor materialization off the event loop
# ---------------------------------------------------------------------


def _assert_drained_off_the_event_loop(adapter, query_marker=None):
    """Every cursor the adapter executed must have been drained inside the
    ``asyncio.to_thread`` worker — python-arango answers with a lazy Cursor,
    so a drain on the event-loop thread is a blocking network call on the
    loop once the result set exceeds one server batch. Pass a
    ``query_marker`` to isolate one leg's cursor."""
    drains = [(query, thread) for query, thread in adapter.iterated_on if query_marker is None or query_marker in query]
    assert drains, "no cursor was drained"
    assert all(thread is not threading.main_thread() for _, thread in drains), (
        f"cursors drained on the event loop: {drains}"
    )


def test_dense_rows_are_materialized_off_the_event_loop():
    adapter = make_adapter({"COSINE_SIMILARITY": [{"key": "c1", "text": "a", "score": 0.9}]})
    run(adapter.dense_search([0.1] * 4, [], "OR"))
    _assert_drained_off_the_event_loop(adapter)


def test_bm25_rows_are_materialized_off_the_event_loop():
    adapter = make_adapter({"SORT _bm25_score DESC": [{"key": "c1", "text": "a", "score": 5.0}]})
    run(adapter.bm25_search("q", "GRAPH", [], "OR"))
    _assert_drained_off_the_event_loop(adapter)


def test_file_id_enrichment_rows_are_materialized_off_the_event_loop():
    adapter = _enrichment_adapter()
    run(adapter.enrich([{"doc": _chunk("c1", "a"), "score": 0.9}]))
    _assert_drained_off_the_event_loop(adapter, "file_id: doc.file_id")


def test_cap1_identity_rows_are_materialized_off_the_event_loop():
    adapter = _enrichment_adapter()
    run(adapter.enrich([{"doc": _chunk("c1", "a"), "score": 0.9}]))
    _assert_drained_off_the_event_loop(adapter, "okf_concepts_meta")
