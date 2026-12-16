# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The HTTP surface: the versioned contract over a fake assembly — the D11
result shape, the degradation report, the refusals, the ceiling on a read,
the rerank hand-off, the embedding round-trip."""

import pytest
from fastapi.testclient import TestClient

from app import create_app
from assembly import Assembly
from retrieval_service.config import ArangoConfig, HybridConfig, RerankingConfig
from retrieval_service.ports import EmbeddedQuery, ReadResult, ResolvedIdentity, RetrievedChunk


class FakeCorpus:
    """The CorpusReader port, canned: the surface orchestration is the subject."""

    def __init__(self):
        self.retrieve_args = []
        self._chunks = []
        self._degraded = {}
        self.identity_map = {}
        self.read_result = ReadResult(content="c1\n\nc2", truncated=False, chunk_count=2)

    def set_retrieval(self, chunks, degraded=None):
        self._chunks = chunks
        self._degraded = degraded or {}

    async def retrieve(self, graph_name, query, query_embedding, **kwargs):
        self.retrieve_args.append({"graph_name": graph_name, "query": query, "embedding": query_embedding, **kwargs})
        return list(self._chunks), dict(self._degraded)

    async def enrich(self, graph_name, chunks):
        return True

    async def read_chunks(self, graph_name, file_id, max_chunks):
        return self.read_result

    async def resolve_identity(self, graph_name, file_ids):
        return {
            fid: ResolvedIdentity(concept_id=fid, repo_id=self.identity_map[fid])
            for fid in file_ids
            if fid in self.identity_map
        }


class FakeEmbedder:
    async def embed_query(self, text):
        return EmbeddedQuery(raw_text=text, prefixed_text="p-" + text, embedding=[0.5, 0.5])


class FakeReranker:
    def __init__(self, selected_positions):
        self.selected_positions = selected_positions
        self.calls = []

    async def rerank(self, query, texts, chunk_embeddings=None, query_embedding=None, strategy=None):
        self.calls.append({"query": query, "texts": texts, "strategy": strategy})
        from retrieval_service.ports import ScoredCandidate

        return [
            ScoredCandidate(text=texts[p], score=0.99 - i * 0.1, position=p)
            for i, p in enumerate(self.selected_positions)
        ]


class _TooLongReranker:
    """The named refusal: the candidate texts exceed the reranker window."""

    async def rerank(self, query, texts, chunk_embeddings=None, query_embedding=None, strategy=None):
        from retrieval_service.adapters.tei.tei_reranking import RerankerInputTooLongError

        raise RerankerInputTooLongError("candidates exceed the reranker window")


class FakeDb:
    pass


_UNSET = object()


def _assembly(corpus=None, reranker=None, db=_UNSET, embedder=_UNSET) -> Assembly:
    # An explicit None MEANS absent (the 503 tests); the defaults build the
    # working fakes.
    if db is _UNSET:
        db = FakeDb()
    if embedder is _UNSET:
        embedder = FakeEmbedder()
    return Assembly(
        corpus=corpus or FakeCorpus(),
        embedder=embedder,
        reranker=reranker,
        arango=ArangoConfig.load({}),
        hybrid=HybridConfig.load({}),
        reranking=RerankingConfig.load({}),
        db=db,
        missing=[],
    )


def _client(assembly) -> TestClient:
    application = create_app(assembly=assembly)
    with TestClient(application) as client:
        yield client


@pytest.fixture
def client():
    application = create_app(assembly=_assembly())
    with TestClient(application) as c:
        yield c


def test_healthz_ok(client):
    assert client.get("/healthz").json() == {"status": "ok"}


def test_ready_green_when_assembly_resolved(client):
    assert client.get("/ready").status_code == 200


def test_ready_names_every_missing_knob():
    asm = _assembly(db=None, embedder=None)
    asm.missing = ["ARANGO_PASSWORD"]
    application = create_app(assembly=asm)
    with TestClient(application) as c:
        response = c.get("/ready")
    assert response.status_code == 503
    missing = response.json()["missing"]
    assert any("ARANGO_PASSWORD" in m for m in missing)
    assert any("TEI_EMBEDDING_ENDPOINT" in m for m in missing)


def test_retrieve_happy_path_full_d11_shape(client):
    corpus = client.app.state.assembly.corpus
    corpus.set_retrieval(
        [
            RetrievedChunk(
                key="k1",
                text="text one",
                score=0.9,
                chunk_labels=["health"],
                file_id="f1",
                graph_name="GRAPH",
                repo_id="repo-1",
                bundle_version=3,
                embedding=[0.1, 0.2],
            ),
            RetrievedChunk(key="k2", text="text two", score=0.8, file_id=None, graph_name="GRAPH"),
        ]
    )
    response = client.post("/v1/retrieve", json={"query": "q", "graph_names": ["GRAPH"]})
    assert response.status_code == 200
    payload = response.json()
    assert len(payload["results"]) == 2
    row = payload["results"][0]
    assert row["chunk_key"] == "k1"
    assert row["text"] == "text one"
    assert row["score"] == 0.9
    assert row["chunk_labels"] == ["health"]
    assert row["file_ids"] == ["f1"]
    assert row["graph_name"] == "GRAPH"
    assert row["concept_id"] == "f1"
    assert row["repo_id"] == "repo-1"
    assert row["bundle_version"] == 3
    # The embedding round-trip: the service computed the embedding -> first row carries it.
    assert row["query_embedding"] == [0.5, 0.5]
    assert payload["results"][1]["query_embedding"] is None
    assert payload["results"][1]["file_ids"] == []


def test_retrieve_caller_embedding_skips_recompute_and_its_round_trip(client):
    corpus = client.app.state.assembly.corpus
    corpus.set_retrieval([RetrievedChunk(key="k1", text="t", score=0.9, graph_name="GRAPH")])
    response = client.post("/v1/retrieve", json={"query": "q", "graph_names": ["GRAPH"], "embedding": [1.0, 0.0]})
    args = corpus.retrieve_args[0]
    assert args["embedding"] == [1.0, 0.0]
    assert response.json()["results"][0]["query_embedding"] is None


def test_retrieve_k_and_labels_and_threshold_forwarded(client):
    corpus = client.app.state.assembly.corpus
    corpus.set_retrieval([])
    client.post(
        "/v1/retrieve",
        json={
            "query": "q",
            "graph_names": ["GRAPH"],
            "k": 7,
            "score_threshold": 0.5,
            "labels": ["health"],
            "filter_strategy": "AND",
            "allowed_repos": ["repo-1"],
        },
    )
    args = corpus.retrieve_args[0]
    assert args["k"] == 7
    assert args["score_threshold"] == 0.5
    assert args["labels"] == ["health"]
    assert args["filter_strategy"] == "AND"
    assert args["allowed_repos"] == ["repo-1"]


def test_retrieve_multi_graph_level2_merge(client):
    corpus = client.app.state.assembly.corpus

    def _side(graph_name, query, embedding, **kwargs):
        if graph_name == "g1":
            return [RetrievedChunk(key="a", text="t", score=0.9, graph_name="g1")], {}
        return [RetrievedChunk(key="b", text="t", score=0.7, graph_name="g2")], {}

    async def retrieve(graph_name, query, embedding, **kwargs):
        return _side(graph_name, query, embedding, **kwargs)

    corpus.retrieve = retrieve
    response = client.post("/v1/retrieve", json={"query": "q", "graph_names": ["g1", "g2"]})
    rows = response.json()["results"]
    assert [r["chunk_key"] for r in rows] == ["a", "b"]  # g1 rank 1 before g2 rank 1 (insertion order)
    assert {r["graph_name"] for r in rows} == {"g1", "g2"}


def test_retrieve_degradation_reported_per_graph(client):
    corpus = client.app.state.assembly.corpus
    corpus.set_retrieval([], degraded={"bm25": True})
    response = client.post("/v1/retrieve", json={"query": "q", "graph_names": ["g1"]})
    assert response.json()["degraded"]["bm25"] == ["g1"]


def test_degraded_channel_increments_metric(client, monkeypatch):
    """A degraded channel is counted — one increment per channel per request,
    named by the ``channel`` attribute; a clean retrieval emits nothing; a
    rerank refusal (422) delivers no degradation report and counts none."""
    import app as app_module

    added = []

    class RecordingCounter:
        def add(self, amount, attributes=None):
            added.append((amount, attributes))

    monkeypatch.setattr(app_module, "_DEGRADED_CHANNEL", RecordingCounter())
    corpus = client.app.state.assembly.corpus
    corpus.set_retrieval([], degraded={"bm25": True})
    client.post("/v1/retrieve", json={"query": "q", "graph_names": ["g1"]})
    assert added == [(1, {"channel": "bm25"})]

    added.clear()
    corpus.set_retrieval([], degraded={})
    client.post("/v1/retrieve", json={"query": "q", "graph_names": ["g1"]})
    assert added == []

    added.clear()
    corpus.set_retrieval([RetrievedChunk(key="a", text="t", score=0.9, graph_name="g1")], degraded={"bm25": True})
    too_long_assembly = _assembly(corpus=corpus, reranker=_TooLongReranker())
    with TestClient(create_app(assembly=too_long_assembly)) as refused:
        response = refused.post("/v1/retrieve", json={"query": "q", "graph_names": ["g1"], "rerank": True})
    assert response.status_code == 422
    assert "degraded" not in response.json()
    assert added == []  # the refusal never delivered the report


def test_retrieve_422_on_extra_field(client):
    response = client.post("/v1/retrieve", json={"query": "q", "graph_names": ["GRAPH"], "user_id": "x"})
    assert response.status_code == 422


def test_retrieve_422_on_bad_graph_name(client):
    response = client.post("/v1/retrieve", json={"query": "q", "graph_names": ['GRAPH"}']})
    assert response.status_code == 422


def test_retrieve_503_when_unconfigured():
    asm = _assembly(db=None)
    application = create_app(assembly=asm)
    with TestClient(application) as c:
        response = c.post("/v1/retrieve", json={"query": "q", "graph_names": ["GRAPH"]})
    assert response.status_code == 503
    assert response.json()["error"] == "service_unconfigured"


def test_retrieve_rerank_reorders_and_rescores():
    corpus = FakeCorpus()
    corpus.set_retrieval(
        [
            RetrievedChunk(key="k1", text="t1", score=0.9, graph_name="GRAPH"),
            RetrievedChunk(key="k2", text="t2", score=0.8, graph_name="GRAPH"),
        ]
    )
    reranker = FakeReranker(selected_positions=[1])
    application = create_app(assembly=_assembly(corpus=corpus, reranker=reranker))
    with TestClient(application) as c:
        response = c.post("/v1/retrieve", json={"query": "q", "graph_names": ["GRAPH"], "rerank": True})
    payload = response.json()
    assert reranker.calls[0]["texts"] == ["t1", "t2"]
    # The host resolves the strategy ONCE and passes it (the resolve-once
    # contract — the adapter's config is the same object, but the caller owns
    # the resolution because the adaptive branch needs the value first).
    assert reranker.calls[0]["strategy"] == "slice"
    assert [r["chunk_key"] for r in payload["results"]] == ["k2"]
    assert payload["results"][0]["score"] == pytest.approx(0.99)


def test_read_happy_path(client):
    corpus = client.app.state.assembly.corpus
    corpus.read_result = ReadResult(content="a\n\nb", truncated=True, chunk_count=2)
    response = client.post("/v1/read", json={"graph_name": "GRAPH", "file_id": "f1", "max_chunks": 2})
    assert response.status_code == 200
    body = response.json()
    assert body == {"graph_name": "GRAPH", "file_id": "f1", "content": "a\n\nb", "truncated": True, "chunk_count": 2}


def test_read_ceiling_refusal_indistinguishable_from_missing():
    corpus = FakeCorpus()
    corpus.identity_map = {"f1": "repo-9"}
    application = create_app(assembly=_assembly(corpus=corpus))
    with TestClient(application) as c:
        response = c.post(
            "/v1/read",
            json={"graph_name": "GRAPH", "file_id": "f1", "allowed_repos": ["repo-1"]},
        )
    assert response.status_code == 404
    assert response.json() == {"error": "read_refused"}


def test_read_ceiling_in_set_serves():
    corpus = FakeCorpus()
    corpus.identity_map = {"f1": "repo-1"}
    application = create_app(assembly=_assembly(corpus=corpus))
    with TestClient(application) as c:
        response = c.post(
            "/v1/read",
            json={"graph_name": "GRAPH", "file_id": "f1", "allowed_repos": ["repo-1"]},
        )
    assert response.status_code == 200


def test_read_unresolved_identity_serves_no_signal():
    # A chunk with no meta identity row has nothing to narrow against.
    corpus = FakeCorpus()
    application = create_app(assembly=_assembly(corpus=corpus))
    with TestClient(application) as c:
        response = c.post(
            "/v1/read",
            json={"graph_name": "GRAPH", "file_id": "f1", "allowed_repos": ["repo-1"]},
        )
    assert response.status_code == 200


def test_read_503_without_corpus_connection():
    application = create_app(assembly=_assembly(db=None))
    with TestClient(application) as c:
        response = c.post("/v1/read", json={"graph_name": "GRAPH", "file_id": "f1"})
    assert response.status_code == 503


# ---------------------------------------------------------------------------
# The correction chain (global review #1): the production-path refusals the
# fake-adapter tests could not see.
# ---------------------------------------------------------------------------


def test_retrieve_uses_the_real_tei_adapter_end_to_end():
    """The REAL TeiEmbeddingAdapter behind a mocked transport, driven through
    the handler: the embedder-port wiring is the subject, not the adapter's
    own contract (its unit tests cover that)."""
    import json as _json

    import httpx as _httpx

    from retrieval_service.adapters.tei.tei_embedding import TeiEmbeddingAdapter

    def handler(request: _httpx.Request) -> _httpx.Response:
        assert _json.loads(request.content)["inputs"]  # a prefixed query arrived
        return _httpx.Response(200, json=[[0.5, 0.5]])

    embedder = TeiEmbeddingAdapter("http://tei.test/embed", transport=_httpx.MockTransport(handler))
    corpus = FakeCorpus()
    corpus.set_retrieval([RetrievedChunk(key="k1", text="t", score=0.9, graph_name="GRAPH")])
    application = create_app(assembly=_assembly(corpus=corpus, embedder=embedder))
    with TestClient(application) as c:
        response = c.post("/v1/retrieve", json={"query": "q", "graph_names": ["GRAPH"]})
    assert response.status_code == 200
    assert response.json()["results"][0]["query_embedding"] == [0.5, 0.5]


def test_unknown_filter_strategy_refused_422_not_500(client):
    response = client.post(
        "/v1/retrieve",
        json={"query": "q", "graph_names": ["GRAPH"], "filter_strategy": "XOR"},
    )
    assert response.status_code == 422


def test_rerank_without_reranker_503_naming_the_knob():
    asm = _assembly(reranker=None)
    application = create_app(assembly=asm)
    with TestClient(application) as c:
        response = c.post("/v1/retrieve", json={"query": "q", "graph_names": ["GRAPH"], "rerank": True})
    assert response.status_code == 503
    assert "TEI_RERANKING_ENDPOINT" in response.json()["missing"]


def test_rerank_with_empty_candidates_skips_tei_and_answers_200():
    """No candidates -> nothing to rerank: TEI is never dialed (its 422 on an
    empty input would misread as input-too-long)."""
    import httpx as _httpx

    from retrieval_service.adapters.tei.tei_reranking import TeiRerankingAdapter
    from retrieval_service.config import AdaptiveConfig, RerankingConfig

    calls = []

    def handler(request: _httpx.Request) -> _httpx.Response:
        calls.append(request)
        return _httpx.Response(422, json={"error": "empty", "error_type": "Validation"})

    reranker = TeiRerankingAdapter(
        "http://tei-reranker.test",
        config=RerankingConfig.load({}),
        adaptive_config=AdaptiveConfig.load({}),
        transport=_httpx.MockTransport(handler),
    )
    corpus = FakeCorpus()
    corpus.set_retrieval([])
    application = create_app(assembly=_assembly(corpus=corpus, reranker=reranker))
    with TestClient(application) as c:
        response = c.post("/v1/retrieve", json={"query": "q", "graph_names": ["GRAPH"], "rerank": True})
    assert response.status_code == 200
    assert response.json()["results"] == []
    assert calls == []  # TEI never dialed


def test_reranker_input_too_long_maps_to_a_named_422():
    """An over-window rerank input surfaces as the named failure, never an
    undifferentiated 500 — the error class exists to be legible."""
    import httpx as _httpx

    from retrieval_service.adapters.tei.tei_reranking import TeiRerankingAdapter
    from retrieval_service.config import AdaptiveConfig, RerankingConfig

    def handler(request: _httpx.Request) -> _httpx.Response:
        return _httpx.Response(
            422,
            json={"error": "Input size (9000) exceeds maximum allowed (8192)", "error_type": "Validation"},
        )

    reranker = TeiRerankingAdapter(
        "http://tei-reranker.test",
        config=RerankingConfig.load({}),
        adaptive_config=AdaptiveConfig.load({}),
        transport=_httpx.MockTransport(handler),
    )
    corpus = FakeCorpus()
    corpus.set_retrieval(
        [RetrievedChunk(key=f"k{i}", text="x" * 100, score=0.9, graph_name="GRAPH") for i in range(100)]
    )
    application = create_app(assembly=_assembly(corpus=corpus, reranker=reranker))
    with TestClient(application) as c:
        response = c.post("/v1/retrieve", json={"query": "q", "graph_names": ["GRAPH"], "rerank": True})
    assert response.status_code == 422
    assert response.json()["error"] == "reranker_input_too_long"


def test_read_identity_failure_503_naming_the_leg():
    """The ceiling's identity resolution failing is a named 503, never a bare
    500 — the same outage on /v1/retrieve degrades and reports; a read
    cannot degrade (the fence is fail-closed), so it names the leg."""

    class FailingIdentityCorpus(FakeCorpus):
        async def resolve_identity(self, graph_name, file_ids):
            raise RuntimeError("okf-server unreachable")

    corpus = FailingIdentityCorpus()
    application = create_app(assembly=_assembly(corpus=corpus))
    with TestClient(application) as c:
        response = c.post(
            "/v1/read",
            json={"graph_name": "GRAPH", "file_id": "f1", "allowed_repos": ["repo-1"]},
        )
    assert response.status_code == 503
    assert response.json()["error"] == "identity_unavailable"
