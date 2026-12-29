# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The Arango corpus reader: the legs' AQL shape, the threshold-after-cut
order, the view-spec verdicts, the enrichment contracts, the read cap, the
ceiling and the degradation report.

The fake db answers canned rows; the tests assert the EXACT AQL and bind
variables the adapter produces — the boundary where no ArangoDB exists.
The live parity harness against the legacy retriever
(tests/test_parity_legacy_retriever.py) retired with its comparison
subject — the legacy retriever was deleted with the legacy-query family
(#3143; T5's acceptance is recorded in the ADR, the git history keeps the
harness).
"""

import asyncio

import pytest

from retrieval_service.adapters.arangodb.arango_corpus import ArangoCorpusAdapter, build_aql_filter_clause
from retrieval_service.ports import RetrievedChunk
from tests.conftest import resolved_identity


class FakeDb:
    """One canned response per aql.execute call, with the calls recorded."""

    def __init__(self, responses=None, view_properties=None, view_error=None):
        self.responses = list(responses or [])
        self.calls: list[tuple[str, dict]] = []
        self._view_properties = view_properties
        self._view_error = view_error

    def aql_execute(self, aql, bind_vars=None, **kwargs):
        self.calls.append((aql, bind_vars))
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return iter(response)

    def aql(self):
        class _Aql:
            execute = self.aql_execute

        return _Aql()

    def view(self, name):
        self.calls.append((f"VIEW:{name}", {}))
        if self._view_error is not None:
            raise self._view_error
        return self._view_properties


def _db_with(rows):
    return FakeDb(responses=[rows])


def _wrap(rows):
    """FakeDb drives db.aql.execute through the attribute; provide it."""
    db = FakeDb(responses=[rows])
    db.aql = FakeAql(db)
    return db


class FakeAql:
    def __init__(self, db):
        self._db = db

    def execute(self, aql, bind_vars=None, **kwargs):
        return self._db.aql_execute(aql, bind_vars)


def test_dense_aql_shape_and_binds():
    # The RETURN projects key/text/score ONLY — the langchain empty-metadata
    # shape (no chunk_labels, no embedding, no file_id); the quirks that ride
    # on it are pinned by the post-filter and fetch_chunk_embeddings tests.
    rows = [
        {"key": "k1", "text": "t1", "score": 0.9},
        {"key": "k2", "text": "t2", "score": 0.8},
    ]
    db = _wrap(rows)
    adapter = ArangoCorpusAdapter(db)
    out = asyncio.run(
        adapter.dense_search("OKF_par_v1", [0.5], k=2, score_threshold=None, labels=[], filter_strategy="OR")
    )
    aql, binds = db.calls[0]
    assert "@collection" in binds and binds["@collection"] == "OKF_par_v1_SOURCE"
    assert binds["k"] == 2
    assert "COSINE_SIMILARITY(doc.embedding, @embedding)" in aql
    assert "SORT score DESC" in aql
    assert "LIMIT @k" in aql
    assert len(out) == 2
    assert out[0].key == "k1"
    assert out[0].graph_name == "OKF_par_v1"
    assert out[0].chunk_labels == []  # the empty-metadata shape: no labels on dense rows


def test_threshold_filters_retrieved_rows_after_their_arrival():
    # The threshold drops the sub-threshold rows AFTER the leg returned
    # them. The top-k CUT itself is the database's (LIMIT @k in the AQL —
    # asserted in test_dense_aql_shape_and_binds) and the cut-then-threshold
    # ORDER is pinned by the live parity harness: the fake db cannot execute
    # AQL, so the rows below stand in for a cut result set.
    rows = [
        {"key": "k1", "text": "t1", "embedding": [0.1], "chunk_labels": [], "file_id": None, "score": 0.9},
        {"key": "k2", "text": "t2", "embedding": [0.2], "chunk_labels": [], "file_id": None, "score": 0.3},
    ]
    db = _wrap(rows)
    adapter = ArangoCorpusAdapter(db)
    out = asyncio.run(adapter.dense_search("GRAPH", [0.5], k=2, score_threshold=0.5, labels=[], filter_strategy="OR"))
    assert [c.key for c in out] == ["k1"]


def test_null_score_rows_skipped_after_the_cut():
    rows = [
        {"key": "k1", "text": "t1", "embedding": [0.1], "chunk_labels": [], "file_id": None, "score": 0.9},
        {"key": "k2", "text": "t2", "embedding": None, "chunk_labels": [], "file_id": None, "score": None},
    ]
    db = _wrap(rows)
    adapter = ArangoCorpusAdapter(db)
    out = asyncio.run(adapter.dense_search("GRAPH", [0.5], k=2, score_threshold=None, labels=[], filter_strategy="OR"))
    assert [c.key for c in out] == ["k1"]


def test_dense_label_postfilter_drops_every_dense_row_when_active():
    # The recorded quirk, reproduced faithfully: the dense rows carry NO
    # chunk_labels (the langchain empty-metadata shape), so the defense-
    # in-depth post-filter sees no labels and drops EVERY dense result when
    # a filter is active — the BM25 leg (whose rows carry real labels)
    # carries the filtered result.
    rows = [
        {"key": "k1", "text": "t1", "score": 0.9},
        {"key": "k2", "text": "t2", "score": 0.8},
    ]
    db = _wrap(rows)
    adapter = ArangoCorpusAdapter(db)
    out = asyncio.run(
        adapter.dense_search("GRAPH", [0.5], k=2, score_threshold=None, labels=["health"], filter_strategy="AND")
    )
    assert out == []


def test_euclidean_strategy_flips_the_sort():
    db = _wrap([])
    adapter = ArangoCorpusAdapter(db, distance_strategy="EUCLIDEAN_DISTANCE")
    asyncio.run(adapter.dense_search("GRAPH", [0.5], k=1, score_threshold=None, labels=[], filter_strategy="OR"))
    aql, _ = db.calls[0]
    assert "L2_DISTANCE" in aql
    assert "SORT score ASC" in aql


def test_approx_flip_refused_at_request():
    db = _wrap([])
    adapter = ArangoCorpusAdapter(db, use_approx_search=True)
    with pytest.raises(ValueError, match="T16"):
        asyncio.run(adapter.dense_search("GRAPH", [0.5], k=1, score_threshold=None, labels=[], filter_strategy="OR"))


def test_dense_query_failure_degrades_to_empty():
    db = FakeDb(responses=[RuntimeError("db down")])
    db.aql = FakeAql(db)
    adapter = ArangoCorpusAdapter(db)
    out = asyncio.run(adapter.dense_search("GRAPH", [0.5], k=1, score_threshold=None, labels=[], filter_strategy="OR"))
    assert out == []


# ---------------------------------------------------------------------------
# The BM25 leg + the view availability check
# ---------------------------------------------------------------------------


def _good_view_properties(graph="GRAPH"):
    return {
        "links": {
            f"{graph}_SOURCE": {
                "analyzers": ["text_en"],
                "includeAllFields": True,
                "fields": {},
            }
        }
    }


def test_bm25_aql_shape_and_binds():
    db = FakeDb(view_properties=_good_view_properties())
    db.aql = FakeAql(db)
    db.responses = [
        [{"key": "k1", "text": "t1", "chunk_labels": ["health"], "file_id": "f1", "score": 3.5}],
    ]
    adapter = ArangoCorpusAdapter(db)
    out, bm25_degraded = asyncio.run(adapter.bm25_search("GRAPH", "renal failure", [], "OR", k=5, bm25_candidates=50))
    aql, binds = db.calls[1]
    assert "FOR doc IN `GRAPH_BM25_VIEW`" in aql
    assert "TOKENS(@query, @analyzer)" in aql
    assert binds == {"query": "renal failure", "analyzer": "text_en", "n": 50}
    assert out[0].score == 3.5
    assert out[0].chunk_labels == ["health"]
    assert bm25_degraded is False


def test_bm25_candidate_cap_is_max_k_candidates():
    db = FakeDb(view_properties=_good_view_properties())
    db.aql = FakeAql(db)
    db.responses = [[]]
    adapter = ArangoCorpusAdapter(db)
    asyncio.run(adapter.bm25_search("GRAPH", "q", [], "OR", k=80, bm25_candidates=50))
    assert db.calls[1][1]["n"] == 80


def test_bm25_query_failure_reports_degradation():
    """A BM25 query that raises degrades the leg AND is reported: the rows
    are [] and the verdict is True — never a silent dense-only answer."""
    db = FakeDb(view_properties=_good_view_properties())
    db.aql = FakeAql(db)
    db.responses = [RuntimeError("query failed")]
    adapter = ArangoCorpusAdapter(db)
    out, bm25_degraded = asyncio.run(adapter.bm25_search("GRAPH", "q", [], "OR", k=5))
    assert out == []
    assert bm25_degraded is True


def test_view_missing_degrades_dense_only_with_one_warning(caplog):
    db = FakeDb(view_error=ViewNotFound())
    db.aql = FakeAql(db)
    adapter = ArangoCorpusAdapter(db)
    with caplog.at_level("WARNING"):
        out, bm25_degraded = asyncio.run(adapter.bm25_search("GRAPH", "q", [], "OR", k=5))
        assert out == []
        assert bm25_degraded is True
        out2, bm25_degraded2 = asyncio.run(adapter.bm25_search("GRAPH", "q", [], "OR", k=5))
        assert out2 == []
        assert bm25_degraded2 is True
    # One warning per episode, not one per request: the observable contract
    # is the [] shape + the verdict + the single named warning.
    warnings = [r for r in caplog.records if "does not exist yet" in r.message]
    assert len(warnings) == 1


class ViewNotFound(Exception):
    """python-arango raises an error whose response carries HTTP 404."""

    def __init__(self):
        super().__init__("view not found")
        self.response = type("R", (), {"status_code": 404})()


def test_view_drifted_spec_degrades_naming_the_drift(caplog):
    properties = {
        "links": {
            "GRAPH_SOURCE": {
                "analyzers": ["text_de"],  # required analyzer missing
                "includeAllFields": True,
            }
        }
    }
    db = FakeDb(view_properties=properties)
    db.aql = FakeAql(db)
    adapter = ArangoCorpusAdapter(db)
    with caplog.at_level("WARNING"):
        out, bm25_degraded = asyncio.run(adapter.bm25_search("GRAPH", "q", [], "OR", k=5))
    assert out == []
    assert bm25_degraded is True
    assert any("drifted spec" in r.message for r in caplog.records)


def test_view_spec_404_shape_python_arango_http_code():
    # python-arango's ViewGetError carries http_code, not response.status_code.
    class ViewGetError(Exception):
        http_code = 404

    db = FakeDb(view_error=ViewGetError())
    db.aql = FakeAql(db)
    adapter = ArangoCorpusAdapter(db)
    out, bm25_degraded = asyncio.run(adapter.bm25_search("GRAPH", "q", [], "OR", k=5))
    assert out == []
    assert bm25_degraded is True


def test_good_spec_cached_then_re_read_after_ttl(monkeypatch):
    db = FakeDb(view_properties=_good_view_properties())
    db.aql = FakeAql(db)
    db.responses = [[], []]
    adapter = ArangoCorpusAdapter(db)
    assert asyncio.run(adapter.check_bm25_view("GRAPH")) is True
    assert asyncio.run(adapter.check_bm25_view("GRAPH")) is True
    view_calls = [c for c in db.calls if c[0].startswith("VIEW:")]
    assert len(view_calls) == 1  # TTL cache absorbed the second check
    # Time travel past the TTL -> the spec is re-read.
    import retrieval_service.adapters.arangodb.arango_corpus as corpus

    monkeypatch.setattr(corpus, "BM25_VIEW_SPEC_RECHECK_TTL_S", -1)
    asyncio.run(adapter.check_bm25_view("GRAPH"))
    view_calls = [c for c in db.calls if c[0].startswith("VIEW:")]
    assert len(view_calls) == 2


# ---------------------------------------------------------------------------
# The label clause builder
# ---------------------------------------------------------------------------


def test_filter_clause_builder_shapes():
    assert build_aql_filter_clause([], "OR") == ""
    assert (
        build_aql_filter_clause(["health"], "AND")
        == 'FILTER (doc.chunk_labels != null) AND (["health"] ALL IN doc.chunk_labels)'
    )
    assert "ANY IN doc.chunk_labels" in build_aql_filter_clause(["a", "b"], "OR")
    with pytest.raises(ValueError, match="filter_strategy"):
        build_aql_filter_clause(["a"], "XOR")


def test_filter_clause_escapes_labels():
    clause = build_aql_filter_clause(['say "hi"'], "OR")
    assert '\\"' in clause  # the quote is escaped, never closes the literal


# ---------------------------------------------------------------------------
# Enrichment
# ---------------------------------------------------------------------------


def _chunks_with_keys(*keys):
    return [RetrievedChunk(key=k, text="t", score=1.0) for k in keys]


def test_file_id_enrichment_shapes_never_null():
    db = _wrap([{"key": "k1", "file_id": "f1"}, {"key": "k2", "file_id": None}])
    adapter = ArangoCorpusAdapter(db)
    chunks = _chunks_with_keys("k1", "k2")
    asyncio.run(adapter.enrich("GRAPH", chunks))
    assert chunks[0].file_id == "f1"
    assert chunks[1].file_id is None


def test_identity_skipped_when_unconfigured():
    db = _wrap([{"key": "k1", "file_id": "f1"}])
    adapter = ArangoCorpusAdapter(db, identity=None)
    chunks = _chunks_with_keys("k1")
    ok = asyncio.run(adapter.enrich("GRAPH", chunks))
    assert ok is True  # a config state, not a degradation


class FakeIdentity:
    def __init__(self, mapping=None, error=None):
        self.mapping = mapping or {}
        self.error = error
        self.calls: list[tuple[str, list[str]]] = []

    async def resolve(self, graph_name, concept_ids):
        self.calls.append((graph_name, list(concept_ids)))
        if self.error:
            raise self.error
        return self.mapping


def test_identity_enrichment_writes_repo_fields():
    db = _wrap([{"key": "k1", "file_id": "f1"}])
    ident = FakeIdentity({"f1": resolved_identity("f1", "repo-1", 7)})
    adapter = ArangoCorpusAdapter(db, identity=ident)
    chunks = _chunks_with_keys("k1")
    ok = asyncio.run(adapter.enrich("GRAPH", chunks))
    assert ok is True
    assert chunks[0].repo_id == "repo-1"
    assert chunks[0].bundle_version == 7


def test_identity_failure_leaves_chunks_unattributed_and_degrades():
    db = _wrap([{"key": "k1", "file_id": "f1"}])
    ident = FakeIdentity(error=RuntimeError("endpoint down"))
    adapter = ArangoCorpusAdapter(db, identity=ident)
    chunks = _chunks_with_keys("k1")
    ok = asyncio.run(adapter.enrich("GRAPH", chunks))
    assert ok is False
    assert chunks[0].repo_id is None  # left as-is, the leg never breaks


# ---------------------------------------------------------------------------
# The chunk read
# ---------------------------------------------------------------------------


def test_read_chunks_joins_and_truncates():
    rows = [{"text": f"chunk {i}"} for i in range(3)]
    db = _wrap(rows)
    adapter = ArangoCorpusAdapter(db)
    out = asyncio.run(adapter.read_chunks("GRAPH", "f1", 2))
    assert out.content == "chunk 0\n\nchunk 1"
    assert out.truncated is True
    assert out.chunk_count == 2
    aql, binds = db.calls[0]
    assert binds == {"@collection": "GRAPH_SOURCE", "file_id": "f1", "max_chunks": 3}
    assert "SORT doc._key ASC" in aql
    assert "@collection" in aql  # the collection is a bind variable


def test_read_chunks_none_text_coerced():
    db = _wrap([{"text": None}, {}])
    adapter = ArangoCorpusAdapter(db)
    out = asyncio.run(adapter.read_chunks("GRAPH", "f1", 5))
    assert out.content == "\n\n"  # two absent texts, joined
    assert out.truncated is False


# ---------------------------------------------------------------------------
# The one-graph retrieval assembly
# ---------------------------------------------------------------------------


class StubCorpus(ArangoCorpusAdapter):
    """Overrides the legs with canned rows; the assembly logic is the subject."""

    def __init__(self, dense, bm25, identity=None):
        super().__init__(_wrap([]), identity=identity)
        self._dense = dense
        self._bm25 = bm25

    async def dense_search(self, graph_name, embedding, k, score_threshold, labels, filter_strategy):
        return self._dense[:k]

    async def bm25_search(self, graph_name, query, labels, filter_strategy, k, bm25_candidates=50):
        return self._bm25, False

    async def enrich(self, graph_name, chunks):
        for c in chunks:
            c.file_id = c.key
        return True


def test_retrieve_hybrid_fusion_and_ceiling():
    dense = [RetrievedChunk(key="d1", text="t", score=0.9), RetrievedChunk(key="d2", text="t", score=0.8)]
    bm25 = [RetrievedChunk(key="d1", text="t", score=5.0), RetrievedChunk(key="b1", text="t", score=3.0)]
    corpus = StubCorpus(dense, bm25)
    chunks, degraded = asyncio.run(
        corpus.retrieve(
            "GRAPH",
            "q",
            [0.1],
            k=5,
            score_threshold=None,
            labels=[],
            filter_strategy="OR",
            hybrid_enabled=True,
            rrf_k=60,
            dense_weight=1.0,
            lexical_weight=1.0,
            bm25_candidates=50,
            allowed_repos=None,
        )
    )
    # d1 leads (both channels); b1 (BM25-only) survives the fusion.
    assert [c.key for c in chunks] == ["d1", "d2", "b1"]
    assert degraded == {}


def test_retrieve_ceiling_narrows_after_enrichment():
    dense = [
        RetrievedChunk(key="d1", text="t", score=0.9, repo_id="repo-1"),
        RetrievedChunk(key="d2", text="t", score=0.8, repo_id="repo-2"),
    ]
    corpus = StubCorpus(dense, [])
    chunks, degraded = asyncio.run(
        corpus.retrieve(
            "GRAPH",
            "q",
            [0.1],
            k=5,
            score_threshold=None,
            labels=[],
            filter_strategy="OR",
            hybrid_enabled=False,
            rrf_k=60,
            dense_weight=1.0,
            lexical_weight=1.0,
            bm25_candidates=50,
            allowed_repos=["repo-1"],
        )
    )
    assert [c.key for c in chunks] == ["d1"]
    assert degraded == {}


def test_retrieve_bm25_failure_reported():
    corpus = StubCorpus([], [])

    # Simulate a BM25 leg that raises inside the hybrid block.
    async def failing_bm25(*args, **kwargs):
        raise RuntimeError("view query failed")

    corpus.bm25_search = failing_bm25
    chunks, degraded = asyncio.run(
        corpus.retrieve(
            "GRAPH",
            "q",
            [0.1],
            k=5,
            score_threshold=None,
            labels=[],
            filter_strategy="OR",
            hybrid_enabled=True,
            rrf_k=60,
            dense_weight=1.0,
            lexical_weight=1.0,
            bm25_candidates=50,
            allowed_repos=None,
        )
    )
    assert chunks == []
    assert degraded.get("bm25") is True


def test_retrieve_view_missing_reports_bm25_degradation():
    """The silent case: a missing BM25 view serves the dense rows
    AND the graph's degradation report names bm25 — never a bare degraded={}.
    The fusion-level handler cannot see this path: the verdict comes from
    the leg itself."""
    db = FakeDb(view_error=ViewNotFound())
    db.aql = FakeAql(db)
    db.responses = [
        [{"key": "d1", "text": "t1", "score": 0.9}],  # the dense leg
        [],  # the file_id enrichment
    ]
    adapter = ArangoCorpusAdapter(db)
    chunks, degraded = asyncio.run(
        adapter.retrieve(
            "GRAPH",
            "q",
            [0.1],
            k=5,
            score_threshold=None,
            labels=[],
            filter_strategy="OR",
            hybrid_enabled=True,
            rrf_k=60,
            dense_weight=1.0,
            lexical_weight=1.0,
            bm25_candidates=50,
            allowed_repos=None,
        )
    )
    assert [c.key for c in chunks] == ["d1"]
    assert degraded == {"bm25": True}


def test_fetch_chunk_embeddings_fills_missing_rows_batched():
    # The adaptive fallback: one batched AQL for the rows whose leg carried
    # no stored vector; an absent embedding lands as [] (the adaptive
    # strategy refuses honestly on it).
    rows = [{"key": "k1", "embedding": [0.1, 0.2]}, {"key": "k2", "embedding": None}]
    db = _wrap(rows)
    adapter = ArangoCorpusAdapter(db)
    chunks = [RetrievedChunk(key="k1", text="t", score=1.0), RetrievedChunk(key="k2", text="t", score=0.9)]
    asyncio.run(adapter.fetch_chunk_embeddings("GRAPH", chunks))
    assert chunks[0].embedding == [0.1, 0.2]
    assert chunks[1].embedding == []
    aql, binds = db.calls[0]
    assert binds["keys"] == ["k1", "k2"]


def test_fetch_chunk_embeddings_skips_rows_already_carrying_vectors():
    db = _wrap([])
    adapter = ArangoCorpusAdapter(db)
    chunks = [RetrievedChunk(key="k1", text="t", score=1.0, embedding=[0.5])]
    asyncio.run(adapter.fetch_chunk_embeddings("GRAPH", chunks))
    assert db.calls == []  # nothing to fetch, no query issued
    assert chunks[0].embedding == [0.5]


class _DdlDb:
    """A db whose collection creation either succeeds or is refused."""

    def __init__(self, refuse_with=None):
        self.refuse_with = refuse_with
        self.created: list[str] = []
        self.deleted: list[str] = []

    def create_collection(self, name):
        if self.refuse_with is not None:
            raise self.refuse_with
        self.created.append(name)
        return {"name": name}

    def delete_collection(self, name):
        self.deleted.append(name)


class _Forbidden(Exception):
    error_code = 11
    http_code = 403


def test_read_only_probe_passes_a_credential_refused_for_ddl():
    db = _DdlDb(refuse_with=_Forbidden("not allowed"))
    ArangoCorpusAdapter.assert_read_only(db)
    assert db.created == []


def test_read_only_probe_refuses_a_wrong_credential():
    # A 401 carries errorNum 11 too (ArangoDB labels it forbidden), so the
    # error number alone cannot tell it from a read-only refusal: the HTTP
    # code must. Passing it would turn every later request into a 401 while
    # the boot looked green.
    class _Unauthorized(Exception):
        error_code = 11
        http_code = 401

    db = _DdlDb(refuse_with=_Unauthorized("unauthorized"))
    with pytest.raises(_Unauthorized):
        ArangoCorpusAdapter.assert_read_only(db)


def test_read_only_probe_clears_a_leftover_sentinel_even_when_its_delete_is_refused():
    # A crashed earlier probe left the sentinel; the credential is read-only,
    # so its DELETE is refused too - the refusal must not escape.
    class _Duplicate(Exception):
        error_code = 1207
        http_code = 409

    class _LeftoverDb(_DdlDb):
        def __init__(self):
            super().__init__()
            self.calls = 0

        def create_collection(self, name):
            self.calls += 1
            if self.calls == 1:
                raise _Duplicate("duplicate name")
            raise _Forbidden("not allowed")

        def delete_collection(self, name):
            raise _Forbidden("not allowed")

    db = _LeftoverDb()
    ArangoCorpusAdapter.assert_read_only(db)


def test_read_only_probe_refuses_a_ddl_capable_credential_and_cleans_up():
    db = _DdlDb()
    with pytest.raises(ValueError, match="read-only"):
        ArangoCorpusAdapter.assert_read_only(db)
    assert db.created == ["genie_readonly_probe"]
    assert db.deleted == ["genie_readonly_probe"]


def test_read_only_probe_re_raises_an_unexpected_failure():
    db = _DdlDb(refuse_with=RuntimeError("connection reset"))
    with pytest.raises(RuntimeError, match="connection reset"):
        ArangoCorpusAdapter.assert_read_only(db)
