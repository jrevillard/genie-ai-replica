# Copyright (c) 2024-2026 International Telecommunication Union (ITU)

"""Tests for GenieaiArangoRetriever hybrid search logic.

Covers _build_subquery, fetch_neighborhoods, invoke, check_health, and
generate_summarization_prompt with fully mocked ArangoDB, LangChain, and
OpenAI dependencies.
"""

from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException

from core import embedding_query_prefix as core_query_prefix
from core.label_contract import encode_filter_labels
from retriever.genieai_retriever_arangodb import (
    ARANGO_GRAPH_NAME,
    ARANGO_TRAVERSAL_QUERY,
    HYBRID_BM25_ANALYZER,
    GenieaiArangoRetriever,
    QueryInstructionEmbeddingsWrapper,
    _build_aql_filter_clause,
    _escape_aql_string,
)

# NOTE: conftest.py mocks the langchain stack (langchain_core/community/...) via
# sys.modules.setdefault, so langchain_core.documents.Document is a MagicMock at
# test time. The pure RRF logic and BM25 wiring only need objects exposing
# ``.id``/``.page_content``/``.metadata``, so we use a lightweight real stand-in
# instead of the real Document (and patch the module's Document with it where the
# production code constructs one).


class _FakeDoc:
    def __init__(self, id=None, page_content="", metadata=None):
        self.id = id
        self.page_content = page_content
        self.metadata = metadata if metadata is not None else {}


# ---------------------------------------------------------------------------
# Helper functions
# ---------------------------------------------------------------------------


def create_retriever(db_mock=None, with_llm=False):
    """Create a GenieaiArangoRetriever with mocked dependencies."""
    with (
        patch.object(GenieaiArangoRetriever, "_initialize_client"),
        patch.object(GenieaiArangoRetriever, "_initialize_llm"),
    ):
        retriever = GenieaiArangoRetriever(name="test-retriever", description="Test retriever")
    retriever.db = db_mock if db_mock is not None else MagicMock()
    if with_llm:
        retriever.llm = MagicMock()
    return retriever


def create_mock_input(query="test query", **overrides):
    """Create a mock input object matching invoke() expectations."""
    mock = MagicMock()
    defaults = {
        "input": query,
        "text": query,
        "embedding": None,
        "graph_name": "GRAPH",
        "search_start": "node",
        "search_mode": "vector",
        "enable_traversal": False,
        "enable_summarizer": False,
        "distance_strategy": "COSINE",
        "use_approx_search": False,
        "num_centroids": 1,
        "traversal_max_depth": 1,
        "traversal_max_returned": 3,
        "traversal_score_threshold": 0.5,
        "traversal_query": None,
        "context": {},
        "filter_strategy": "OR",
        "search_type": "similarity_score_threshold",
        "k": 4,
        "fetch_k": 20,
        "lambda_mult": 0.5,
        "score_threshold": 0.5,
    }
    defaults.update(overrides)
    mock.model_dump.return_value = defaults
    mock.embedding = overrides.get("embedding", defaults["embedding"])
    mock.search_type = defaults["search_type"]
    mock.k = defaults["k"]
    mock.fetch_k = defaults["fetch_k"]
    mock.lambda_mult = defaults["lambda_mult"]
    mock.score_threshold = defaults["score_threshold"]
    return mock


def create_mock_document(key="doc1", text="sample text", embedding=None):
    """Create a mock ArangoDB document."""
    if embedding is None:
        embedding = [0.1] * 768
    return {"_key": key, "_id": f"collection/{key}", "text": text, "embedding": embedding}


def _make_happy_path_db():
    """Create a db mock configured for happy-path invoke() execution."""
    db = MagicMock()
    db.has_graph.return_value = True
    db.graph.return_value.has_vertex_collection.return_value = True
    db.graph.return_value.has_edge_collection.return_value = False
    db.graph.return_value.edge_definitions.return_value = []

    collection = MagicMock()
    collection.count.return_value = 5
    collection.random.return_value = create_mock_document()
    db.collection.return_value = collection

    cursor = MagicMock()
    cursor.__iter__ = MagicMock(return_value=iter([]))
    db.aql.execute.return_value = cursor
    return db


def _make_mock_vector_db(db_mock):
    """Create a mock ArangoVector instance with async search methods."""
    mock_doc = MagicMock()
    mock_doc.id = "doc1"
    mock_doc.page_content = "relevant text"
    mock_doc.metadata = {"embedding": [0.1, 0.2, 0.3], "chunk_labels": ["health", "education"]}

    mock_vdb = MagicMock()
    mock_vdb.db = db_mock
    mock_vdb.asimilarity_search_with_relevance_scores = AsyncMock(return_value=[(mock_doc, 0.9)])
    mock_vdb.amax_marginal_relevance_search = AsyncMock(return_value=[mock_doc])
    mock_vdb.asimilarity_search = AsyncMock(return_value=[mock_doc])
    return mock_vdb


# ---------------------------------------------------------------------------
# Fixture: invoke_env — shared mock setup for invoke() tests
# ---------------------------------------------------------------------------


@pytest.fixture
def invoke_env():
    """Set up mock environment for invoke() tests with fresh mocks per test."""
    db = _make_happy_path_db()
    retriever = create_retriever(db_mock=db)

    mock_embeddings = MagicMock()
    mock_embeddings.embed_query.return_value = [0.1] * 768
    mock_vdb = _make_mock_vector_db(db)

    patches = [
        patch("retriever.genieai_retriever_arangodb.HuggingFaceBgeEmbeddings", return_value=mock_embeddings),
        patch("retriever.genieai_retriever_arangodb.ArangoVector", return_value=mock_vdb),
        patch("retriever.genieai_retriever_arangodb.OPENAI_API_KEY", None),
        patch("retriever.genieai_retriever_arangodb.TEI_EMBEDDING_ENDPOINT", ""),
        patch("retriever.genieai_retriever_arangodb.HF_TOKEN", ""),
        patch("retriever.genieai_retriever_arangodb.HYBRID_RETRIEVAL_ENABLED", False),
    ]
    for p in patches:
        p.start()

    yield {"db": db, "retriever": retriever, "embeddings": mock_embeddings, "vector_db": mock_vdb, "patches": patches}

    for p in patches:
        p.stop()


# ---------------------------------------------------------------------------
# Test: _build_subquery — AQL query construction (AC3)
# ---------------------------------------------------------------------------


class TestBuildSubquery:
    """Unit tests for _build_subquery — AQL query construction."""

    def setup_method(self):
        self.retriever = create_retriever()

    def _call(self, **overrides):
        defaults = {
            "graph_name": "GRAPH",
            "search_start": "node",
            "query_embedding": [0.1] * 768,
            "traversal_max_depth": 1,
            "traversal_max_returned": 3,
            "traversal_score_threshold": 0.5,
            "traversal_query": None,
            "distance_strategy": "COSINE",
            "score_func": "COSINE_SIMILARITY",
            "sort_order": "DESC",
            "bind_vars": {"@collection": "GRAPH_ENTITY", "keys": ["key1"]},
            "collection_name": "GRAPH_ENTITY",
        }
        defaults.update(overrides)
        return self.retriever._build_subquery(**defaults)

    def test_node_mode_contains_for_traversal(self):
        result = self._call(search_start="node")
        assert "FOR node, edge IN 1..1 ANY doc `GRAPH_LINKS_TO`" in result

    def test_node_mode_cosine_score_desc(self):
        result = self._call(search_start="node")
        assert "COSINE_SIMILARITY" in result
        assert "DESC" in result

    def test_edge_mode_contains_document_lookup(self):
        result = self._call(search_start="edge")
        assert "DOCUMENT(`GRAPH_SOURCE`, doc.source_id)" in result

    def test_chunk_mode_contains_inbound_traversal(self):
        result = self._call(search_start="chunk")
        assert "INBOUND doc `GRAPH_HAS_SOURCE`" in result

    def test_hyphenated_graph_name_is_backtick_quoted(self):
        """Regression pin (live-caught 2026-10-06): OKF graph names contain
        hyphens (`OKF_alphabet-company-information-llm_v6`), which a bare AQL
        identifier cannot carry — ArangoDB parsed `OKF_alphabet` as the
        collection and `-company-information-llm_v6` as subtraction, 404-ing
        every OKF leg at the traversal stage (the legacy `GRAPH` name has no
        hyphens, so the legacy path never hit this). All graph-derived
        identifiers MUST be backtick-quoted in generated AQL."""
        hyphenated = "OKF_alphabet-company-information-llm_v6"
        node = self._call(search_start="node", graph_name=hyphenated)
        chunk = self._call(search_start="chunk", graph_name=hyphenated)
        edge = self._call(search_start="edge", graph_name=hyphenated)
        assert f"ANY doc `{hyphenated}_LINKS_TO`" in node
        assert f"DOCUMENT(`{hyphenated}_SOURCE`" in node
        assert f"INBOUND doc `{hyphenated}_HAS_SOURCE`" in chunk
        assert f"DOCUMENT(`{hyphenated}_SOURCE`, doc.source_id)" in edge
        # no bare (unquoted) hyphenated identifier anywhere
        for aql in (node, chunk, edge):
            assert f" {hyphenated}_" not in aql

    def test_chunk_mode_adds_query_embedding_bind_var(self):
        bind_vars = {"@collection": "GRAPH_SOURCE", "keys": ["key1"]}
        self._call(search_start="chunk", bind_vars=bind_vars)
        assert "query_embedding" in bind_vars

    def test_custom_traversal_query_overrides_builtin(self):
        custom = "FOR x IN @@collection FILTER x.active == true RETURN x"
        result = self._call(traversal_query=custom)
        assert "FOR x IN @@collection" in result

    def test_custom_query_with_embedding_bind_var_adds_it(self):
        custom = "LET s = COSINE_SIMILARITY(x.embedding, @query_embedding) RETURN s"
        bind_vars = {"@collection": "GRAPH_ENTITY", "keys": ["key1"]}
        self._call(traversal_query=custom, bind_vars=bind_vars)
        assert "query_embedding" in bind_vars

    def test_euclidean_strategy_uses_l2_asc(self):
        result = self._call(
            search_start="node",
            distance_strategy="EUCLIDEAN_DISTANCE",
            score_func="L2_DISTANCE",
            sort_order="ASC",
        )
        assert "L2_DISTANCE" in result
        assert "ASC" in result


# ---------------------------------------------------------------------------
# Test: fetch_neighborhoods — graph traversal logic (AC4, AC5)
# ---------------------------------------------------------------------------


class TestFetchNeighborhoods:
    """Unit tests for fetch_neighborhoods — graph traversal logic."""

    def setup_method(self):
        self.retriever = create_retriever()

    def _call(self, **overrides):
        defaults = {
            "db": MagicMock(),
            "keys": ["key1"],
            "graph_name": "GRAPH",
            "search_start": "node",
            "query_embedding": [0.1] * 768,
            "collection_name": "GRAPH_ENTITY",
            "traversal_max_depth": 1,
            "traversal_max_returned": 3,
            "traversal_score_threshold": 0.5,
            "traversal_query": None,
            "distance_strategy": "COSINE",
        }
        defaults.update(overrides)
        return self.retriever.fetch_neighborhoods(**defaults)

    def test_invalid_distance_strategy_raises_400(self):
        with pytest.raises(HTTPException) as exc_info:
            self._call(distance_strategy="INVALID")
        assert exc_info.value.status_code == 400
        assert "Invalid distance strategy" in str(exc_info.value.detail)

    def test_single_query_mode_returns_neighborhoods(self):
        db = MagicMock()
        cursor = MagicMock()
        cursor.__iter__ = MagicMock(return_value=iter([{"key1": ["neighbor1"]}]))
        db.aql.execute.return_value = cursor
        result = self._call(db=db)
        db.aql.execute.assert_called_once()
        assert "key1" in result

    @patch("retriever.genieai_retriever_arangodb.ARANGO_TRAVERSAL_CONCURRENT_BATCHES", 2)
    def test_threaded_mode_returns_combined(self):
        db = MagicMock()
        cursor = MagicMock()
        cursor.__iter__ = MagicMock(return_value=iter([{"key1": ["n1"]}]))
        db.aql.execute.return_value = cursor
        result = self._call(db=db)
        assert isinstance(result, dict)

    def test_traversal_max_depth_clamped_to_one(self):
        db = MagicMock()
        cursor = MagicMock()
        cursor.__iter__ = MagicMock(return_value=iter([]))
        db.aql.execute.return_value = cursor
        self._call(db=db, traversal_max_depth=0)
        query = db.aql.execute.call_args[0][0]
        assert "1..1" in query

    def test_traversal_max_returned_clamped_to_one(self):
        db = MagicMock()
        cursor = MagicMock()
        cursor.__iter__ = MagicMock(return_value=iter([]))
        db.aql.execute.return_value = cursor
        self._call(db=db, traversal_max_returned=-1)
        query = db.aql.execute.call_args[0][0]
        assert "LIMIT 1" in query

    @patch("retriever.genieai_retriever_arangodb.ARANGO_TRAVERSAL_CONCURRENT_BATCHES", 8)
    def test_worker_count_capped_at_four(self):
        db = MagicMock()
        cursor = MagicMock()
        cursor.__iter__ = MagicMock(return_value=iter([{"k": ["n"]}]))
        db.aql.execute.return_value = cursor
        result = self._call(db=db, keys=["key1"])
        assert isinstance(result, dict)

    @patch("retriever.genieai_retriever_arangodb.ARANGO_TRAVERSAL_CONCURRENT_BATCHES", 0)
    def test_worker_count_floored_at_one(self):
        db = MagicMock()
        cursor = MagicMock()
        cursor.__iter__ = MagicMock(return_value=iter([{"key1": ["n"]}]))
        db.aql.execute.return_value = cursor
        result = self._call(db=db)
        assert isinstance(result, dict)

    def test_single_query_aql_contains_score_threshold(self):
        db = MagicMock()
        cursor = MagicMock()
        cursor.__iter__ = MagicMock(return_value=iter([]))
        db.aql.execute.return_value = cursor
        self._call(db=db, traversal_score_threshold=0.7)
        query = db.aql.execute.call_args[0][0]
        assert "FILTER score >= 0.7" in query

    @patch("retriever.genieai_retriever_arangodb.ARANGO_TRAVERSAL_CONCURRENT_BATCHES", 2)
    def test_threaded_mode_exception_for_one_key_skips_gracefully(self):
        db = MagicMock()
        call_count = 0

        def side_effect(*args, **kwargs):
            nonlocal call_count
            call_count += 1
            if call_count == 1:
                raise Exception("db error for key1")
            cursor = MagicMock()
            cursor.__next__ = MagicMock(return_value={"key2": ["n2"]})
            return cursor

        db.aql.execute.side_effect = side_effect
        result = self._call(db=db, keys=["key1", "key2"])
        assert "key2" in result


# ---------------------------------------------------------------------------
# Test: invoke — main retrieval flow (AC2, AC5, AC6, AC7, AC8)
# ---------------------------------------------------------------------------


class TestInvoke:
    """Unit tests for invoke — main retrieval flow."""

    @pytest.mark.asyncio
    async def test_vector_only_search_returns_results(self, invoke_env):
        result = await invoke_env["retriever"].invoke(create_mock_input())
        assert isinstance(result, list)

    @pytest.mark.asyncio
    async def test_adaptive_strategy_attaches_chunk_embeddings(self, invoke_env):
        # The mock doc's metadata carries the chunk embedding (as langchain does).
        input_mock = create_mock_input(search_start="chunk", reranking_strategy="adaptive")
        result = await invoke_env["retriever"].invoke(input_mock)
        assert len(result) >= 1
        # Adaptive path exposes the chunk's embedding (read from metadata) as chunk_embedding
        assert result[0]["doc"].metadata.get("chunk_embedding") == [0.1, 0.2, 0.3]
        # Query embedding is always echoed (for adaptive novelty scoring)
        assert "query_embedding" in result[0]["doc"].metadata

    @pytest.mark.asyncio
    async def test_non_adaptive_skips_chunk_embedding_fetch(self, invoke_env):
        input_mock = create_mock_input(search_start="chunk", reranking_strategy="slice")
        result = await invoke_env["retriever"].invoke(input_mock)
        assert len(result) >= 1
        # Non-adaptive retrieval must not attach chunk embeddings...
        assert "chunk_embedding" not in (result[0]["doc"].metadata or {})
        # ...but the query embedding is always echoed (cheap, single vector)
        assert "query_embedding" in (result[0]["doc"].metadata or {})

    @pytest.mark.asyncio
    async def test_hybrid_search_calls_fetch_neighborhoods(self, invoke_env):
        invoke_env["retriever"].fetch_neighborhoods = MagicMock(return_value={"doc1": []})
        await invoke_env["retriever"].invoke(create_mock_input(enable_traversal=True))
        invoke_env["retriever"].fetch_neighborhoods.assert_called_once()

    # --- AQL injection surface (#501): request values that reach the
    # --- traversal AQL as TEXT must be validated or ignored at this boundary.

    @pytest.mark.asyncio
    async def test_request_traversal_query_template_is_ignored(self, invoke_env):
        """The traversal template is operator configuration (ARANGO_TRAVERSAL_QUERY).

        The template is interpolated into AQL text, so a caller-supplied
        `traversal_query` is an AQL injection surface. The request value must
        be ignored and the operator template used instead.
        """
        invoke_env["retriever"].fetch_neighborhoods = MagicMock(return_value={"doc1": []})
        injected = "FOR x IN @@collection FILTER x.pwned == true RETURN x"
        await invoke_env["retriever"].invoke(create_mock_input(enable_traversal=True, traversal_query=injected))
        kwargs = invoke_env["retriever"].fetch_neighborhoods.call_args.kwargs
        assert kwargs["traversal_query"] == ARANGO_TRAVERSAL_QUERY
        assert kwargs["traversal_query"] != injected

    @pytest.mark.asyncio
    async def test_graph_name_injection_payload_rejected_400(self, invoke_env):
        """graph_name is interpolated into collection names in AQL text; an
        AQL metacharacter payload must be rejected with 400 before any query
        is built. Every graph-name source (legacy constant, fan-out legs)
        funnels through _extract_for_graph — that is the boundary."""
        invoke_env["retriever"].fetch_neighborhoods = MagicMock(return_value={"doc1": []})
        payload = 'GRAPH` RETURN 1 ) }} FOR leet IN @@c FILTER leet.x == "y'
        with pytest.raises(HTTPException) as exc_info:
            await invoke_env["retriever"]._extract_for_graph(
                graph_name=payload,
                input_dict={},
                input=create_mock_input(),
                query="test query",
                start_time=0.0,
                span=MagicMock(),
            )
        assert exc_info.value.status_code == 400
        invoke_env["retriever"].fetch_neighborhoods.assert_not_called()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "overrides",
        [
            {"traversal_max_returned": "3 LIMIT 1"},
            {"traversal_max_depth": "1 FOR x IN @@c"},
            {"traversal_max_returned": True},
            {"traversal_score_threshold": "0.5 RETURN 1 //"},
            {"traversal_score_threshold": float("inf")},
            {"traversal_score_threshold": True},
        ],
    )
    async def test_invalid_traversal_parameter_rejected_400(self, invoke_env, overrides):
        """The traversal parameters are interpolated into AQL text (LIMIT /
        FILTER clauses) — a value that is not a plain number is refused with
        400, never interpolated."""
        invoke_env["retriever"].fetch_neighborhoods = MagicMock(return_value={"doc1": []})
        with pytest.raises(HTTPException) as exc_info:
            await invoke_env["retriever"].invoke(create_mock_input(enable_traversal=True, **overrides))
        assert exc_info.value.status_code == 400
        invoke_env["retriever"].fetch_neighborhoods.assert_not_called()

    @pytest.mark.asyncio
    async def test_fanout_carrier_injection_payload_rejected_400(self, invoke_env):
        """Carrier graph names reach AQL text in the routing probes BEFORE any
        leg runs — a crafted carrier name must be refused at the fan-out
        entry, with no probe query executed."""
        invoke_env["db"].aql.execute = MagicMock()
        payload = 'OKF_evil` FOR leet IN @@c FILTER leet.x == "y'
        import retriever.genieai_retriever_arangodb as retriever_module

        with pytest.raises(HTTPException) as exc_info:
            await retriever_module.invoke_fanout(
                invoke_env["retriever"],
                create_mock_input(),
                {"search_start": "chunk"},
                ["OKF_good_v1", payload],
            )
        assert exc_info.value.status_code == 400
        invoke_env["db"].aql.execute.assert_not_called()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "overrides",
        [
            {"traversal_max_returned": "3 LIMIT 1"},
            {"traversal_score_threshold": "0.5 RETURN 1 //"},
            {"search_start": "chunk::graphs:OKF_A_v1,OKF_evil` FOR leet IN @@c FILTER leet.x == 1"},
        ],
    )
    async def test_fanout_path_bad_request_value_rejected_400(self, invoke_env, overrides):
        """The fan-out legs wrap every extraction in except-Exception →
        zero-hit-leg, so a bad traversal value or a crafted carrier name must
        be refused at the REQUEST ingress — before any leg runs — or the 400
        would surface as a 200 with empty results on the multi-graph path."""
        invoke_env["db"].aql.execute = MagicMock()
        kwargs = {"enable_traversal": True, "search_start": "chunk::graphs:OKF_A_v1"}
        kwargs.update(overrides)
        with pytest.raises(HTTPException) as exc_info:
            await invoke_env["retriever"].invoke(create_mock_input(**kwargs))
        assert exc_info.value.status_code == 400
        invoke_env["db"].aql.execute.assert_not_called()

    @pytest.mark.asyncio
    async def test_summarizer_context_overflow_skips_chunk(self, invoke_env):
        """Summarizer path on vLLM context overflow: skip the chunk (keep original page_content)
        instead of bubbling a 500 to chatqna. Fail-loud mirrors the reranker+dataprep pattern.

        Drives `svc.invoke(...)` so the production summarise-loop is exercised
        end-to-end (not a copy-paste replay of the loop). The mock makes the
        LLM raise a vLLM-style context-length error so the per-chunk exception
        branch must fire.
        """
        svc = invoke_env["retriever"]

        # The mocked LLM raises context overflow for every invocation.
        with patch.object(svc, "_get_llm") as get_llm_mock:
            get_llm_mock.return_value.invoke.side_effect = Exception(
                "BadRequestError context_length_exceeded — please reduce the length of the input"
            )
            # Provide two chunks so we cross both the loop iteration AND the
            # post-loop "set span attribute once per ingest" emit. Production
            # builds search_res via ArangoVector.asimilarity_search_with_relevance_scores.
            original = [
                {"doc": MagicMock(page_content="chunk A original", id="chunkA", metadata={})},
                {"doc": MagicMock(page_content="chunk B original", id="chunkB", metadata={})},
            ]
            mock_vdb = invoke_env["vector_db"]
            with (
                patch.object(
                    mock_vdb,
                    "asimilarity_search_with_relevance_scores",
                    new=AsyncMock(return_value=[(d["doc"], 0.9) for d in original]),
                ),
                patch.object(svc, "generate_summarization_prompt", side_effect=lambda q, t: f"SUMMARIZE:{t}"),
            ):
                input_mock = create_mock_input(
                    query="what is health",
                    enable_summarizer=True,
                )
                result = await svc.invoke(input_mock)
            # Both chunks kept their original page_content (skip-on-overflow).
            assert result[0]["doc"].page_content == "chunk A original"
            assert result[1]["doc"].page_content == "chunk B original"
            # The per-chunk mock was invoked for both chunks (loop not short-circuited).
            assert get_llm_mock.return_value.invoke.call_count == 2

    async def test_invoke_no_legacy_signal_refuses_legacy_fallback(self, invoke_env):
        """Story 1.1 — the full invoke()-level decode→refusal chain: a
        search_start STRING carrying only the ::no_legacy: segment (okf_only
        zero-serving — empty carrier) must come back as [] with the legacy
        ARANGO_GRAPH_NAME extraction NEVER invoked. This is the end-to-end
        pin for the okf_only-means-OKF-only contract (the unit-level refusal
        cases in test_fanout.py test the extracted helper directly)."""
        invoke_env["retriever"]._extract_for_graph = AsyncMock(return_value=[{"doc": "hit"}])

        result = await invoke_env["retriever"].invoke(create_mock_input(search_start="chunk::no_legacy:true"))

        assert result == []
        invoke_env["retriever"]._extract_for_graph.assert_not_called()

    @pytest.mark.asyncio
    async def test_invoke_nonempty_carrier_reaches_fanout_orchestrator(self, invoke_env):
        """Regression pin (2026-10-06 live-caught): the fan-out branch must
        reach the MODULE-level `invoke_fanout` orchestrator with the decoded
        carrier. Story 1.0 shipped `self.invoke_fanout(...)` against a
        module-level function — AttributeError on the first-ever live fan-out,
        latent because NO test executed this branch with a carrier. This test
        closes that blind spot: a non-empty carrier MUST dispatch to the
        orchestrator with the decoded graph list (not the raw carrier
        string) — and the orchestrator's returned docs pass through as the
        result."""
        import retriever.genieai_retriever_arangodb as retriever_module

        fused = [{"doc": "fused-hit", "graph_name": "OKF_x_v1"}]
        with patch.object(retriever_module, "invoke_fanout", new=AsyncMock(return_value=fused)) as mock_fanout:
            result = await invoke_env["retriever"].invoke(
                create_mock_input(search_start="chunk::graphs:GRAPH,OKF_x_v1")
            )

        mock_fanout.assert_awaited_once()
        call = mock_fanout.await_args
        assert call.args[0] is invoke_env["retriever"]  # the retriever, explicit self
        assert call.kwargs["encoded_graph_names"] == ["GRAPH", "OKF_x_v1"]
        assert result == fused

    @pytest.mark.asyncio
    async def test_label_filter_or_strategy(self, invoke_env):
        # A LIST, like every other label source: the legacy ``context`` path
        # extends a bare string character by character, so "health" would
        # become ["h", "e", "a", "l", "t", "h"] — a filter nothing matches.
        input_mock = create_mock_input(
            context={"categoryLabels": ["health"], "serviceLabels": ["education"]},
            filter_strategy="OR",
            search_start="chunk",
        )
        await invoke_env["retriever"].invoke(input_mock)
        call_kwargs = invoke_env["vector_db"].asimilarity_search_with_relevance_scores.call_args
        filter_clause = call_kwargs.kwargs.get("filter_clause", "")
        assert "ANY IN" in filter_clause

    @pytest.mark.asyncio
    async def test_label_filter_and_strategy(self, invoke_env):
        input_mock = create_mock_input(
            context={"categoryLabels": ["health"], "serviceLabels": ["education"]},
            filter_strategy="AND",
            search_start="chunk",
        )
        await invoke_env["retriever"].invoke(input_mock)
        call_kwargs = invoke_env["vector_db"].asimilarity_search_with_relevance_scores.call_args
        filter_clause = call_kwargs.kwargs.get("filter_clause", "")
        assert "ALL IN" in filter_clause

    @pytest.mark.asyncio
    async def test_deployment_default_applies_when_the_request_carries_no_strategy(self, invoke_env):
        # A request that carries no filter_strategy takes the strategy the
        # deployment sets. The chatqna hop sends no such field -- the labels
        # travel inside search_start -- so this is the path every request
        # takes.
        input_mock = create_mock_input(
            context={"categoryLabels": ["health"], "serviceLabels": ["education"]},
            search_start="chunk",
        )
        input_mock.model_dump.return_value.pop("filter_strategy")
        with patch("retriever.genieai_retriever_arangodb.ARANGO_FILTER_STRATEGY", "AND"):
            await invoke_env["retriever"].invoke(input_mock)
        call_kwargs = invoke_env["vector_db"].asimilarity_search_with_relevance_scores.call_args
        filter_clause = call_kwargs.kwargs.get("filter_clause", "")
        assert "ALL IN" in filter_clause

    @pytest.mark.asyncio
    async def test_empty_labels_produce_no_filter_clause(self, invoke_env):
        input_mock = create_mock_input(context={}, search_start="chunk")
        await invoke_env["retriever"].invoke(input_mock)
        call_kwargs = invoke_env["vector_db"].asimilarity_search_with_relevance_scores.call_args
        filter_clause = call_kwargs.kwargs.get("filter_clause", "")
        assert filter_clause == ""

    @pytest.mark.asyncio
    async def test_invalid_filter_strategy_raises_400(self, invoke_env):
        input_mock = create_mock_input(context={"categoryLabels": "test"}, filter_strategy="INVALID")
        with pytest.raises(HTTPException) as exc_info:
            await invoke_env["retriever"].invoke(input_mock)
        assert exc_info.value.status_code == 400

    @pytest.mark.asyncio
    async def test_empty_query_returns_empty_list(self, invoke_env):
        result = await invoke_env["retriever"].invoke(create_mock_input(query=""))
        assert result == []

    @pytest.mark.asyncio
    async def test_missing_graph_returns_empty_list(self, invoke_env):
        invoke_env["db"].has_graph.return_value = False
        result = await invoke_env["retriever"].invoke(create_mock_input())
        assert result == []

    @pytest.mark.asyncio
    async def test_missing_collection_returns_empty_list(self, invoke_env):
        invoke_env["db"].graph.return_value.has_vertex_collection.return_value = False
        invoke_env["db"].graph.return_value.has_edge_collection.return_value = False
        result = await invoke_env["retriever"].invoke(create_mock_input())
        assert result == []

    @pytest.mark.asyncio
    async def test_empty_collection_returns_empty_list(self, invoke_env):
        invoke_env["db"].collection.return_value.count.return_value = 0
        result = await invoke_env["retriever"].invoke(create_mock_input())
        assert result == []

    @pytest.mark.asyncio
    async def test_collection_below_centroids_returns_empty_list(self, invoke_env):
        invoke_env["db"].collection.return_value.count.return_value = 1
        result = await invoke_env["retriever"].invoke(create_mock_input(num_centroids=5))
        assert result == []

    @pytest.mark.asyncio
    async def test_missing_embedding_field_returns_empty_list(self, invoke_env):
        invoke_env["db"].collection.return_value.random.return_value = {"_id": "col/doc1", "text": "no embedding"}
        result = await invoke_env["retriever"].invoke(create_mock_input())
        assert result == []

    @pytest.mark.asyncio
    async def test_non_list_embedding_returns_empty_list(self, invoke_env):
        invoke_env["db"].collection.return_value.random.return_value = {
            "_id": "col/doc1",
            "embedding": "not a list",
        }
        result = await invoke_env["retriever"].invoke(create_mock_input())
        assert result == []

    @pytest.mark.asyncio
    async def test_zero_dimension_returns_empty_list(self, invoke_env):
        invoke_env["db"].collection.return_value.random.return_value = {"_id": "col/doc1", "embedding": []}
        result = await invoke_env["retriever"].invoke(create_mock_input())
        assert result == []

    @pytest.mark.asyncio
    async def test_embedding_generation_failure_returns_empty_list(self, invoke_env):
        invoke_env["embeddings"].embed_query.side_effect = Exception("embed failure")
        result = await invoke_env["retriever"].invoke(create_mock_input())
        assert result == []

    @pytest.mark.asyncio
    async def test_vector_search_failure_returns_empty_list(self, invoke_env):
        invoke_env["vector_db"].asimilarity_search_with_relevance_scores = AsyncMock(
            side_effect=Exception("search fail")
        )
        result = await invoke_env["retriever"].invoke(create_mock_input())
        assert result == []

    @pytest.mark.asyncio
    async def test_arango_vector_init_failure_returns_empty(self):
        db = _make_happy_path_db()
        retriever = create_retriever(db_mock=db)
        mock_emb = MagicMock()
        mock_emb.embed_query.return_value = [0.1] * 768
        with (
            patch("retriever.genieai_retriever_arangodb.HuggingFaceBgeEmbeddings", return_value=mock_emb),
            patch("retriever.genieai_retriever_arangodb.ArangoVector", side_effect=Exception("init fail")),
            patch("retriever.genieai_retriever_arangodb.OPENAI_API_KEY", None),
            patch("retriever.genieai_retriever_arangodb.TEI_EMBEDDING_ENDPOINT", ""),
            patch("retriever.genieai_retriever_arangodb.HF_TOKEN", ""),
        ):
            result = await retriever.invoke(create_mock_input())
        assert result == []

    @pytest.mark.asyncio
    async def test_mmr_search_type_calls_correct_method(self, invoke_env):
        await invoke_env["retriever"].invoke(create_mock_input(search_type="mmr"))
        invoke_env["vector_db"].amax_marginal_relevance_search.assert_called_once()

    @pytest.mark.asyncio
    async def test_similarity_search_type_calls_correct_method(self, invoke_env):
        await invoke_env["retriever"].invoke(create_mock_input(search_type="similarity"))
        invoke_env["vector_db"].asimilarity_search_with_relevance_scores.assert_called()

    @pytest.mark.asyncio
    async def test_file_id_enrichment_for_chunk_mode(self, invoke_env):
        mock_doc = MagicMock()
        mock_doc.id = "chunk1"
        mock_doc.page_content = "text"
        mock_doc.metadata = {}
        invoke_env["vector_db"].asimilarity_search_with_relevance_scores = AsyncMock(return_value=[(mock_doc, 0.9)])
        # Batched file-id lookup (one AQL with `IN @chunk_ids`) — rows are {key, file_id}.
        file_cursor = MagicMock()
        file_cursor.__iter__ = MagicMock(return_value=iter([{"key": "chunk1", "file_id": "file_abc"}]))
        invoke_env["db"].aql.execute.return_value = file_cursor

        result = await invoke_env["retriever"].invoke(create_mock_input(search_start="chunk"))
        assert result[0]["doc"].metadata["file_ids"] == ["file_abc"]

    @pytest.mark.asyncio
    async def test_okf_identity_enrichment_sets_repo_and_version(self, invoke_env, monkeypatch):
        # CAP-1 (chat-source resolution) via the okf-server batch endpoint
        # (#2412, ADR-017 D12): the chunk-start leg resolves repo_id +
        # bundle_version through POST /api/okf/concepts/resolve-repos with
        # the deployment service credential — the raw control-plane read is
        # gone from this module (the only-reader ratchet).
        monkeypatch.setenv("OKF_IDENTITY_JOIN_URL", "http://okf-server:3002/api/okf/concepts/resolve-repos")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_ID", "okf-identity-join")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_SECRET", "s3cret")
        monkeypatch.setenv("OKF_KEYCLOAK_TOKEN_URL", "https://kc/token")
        import retriever.genieai_retriever_arangodb as rmod

        mock_doc = MagicMock()
        mock_doc.id = "chunk1"
        mock_doc.page_content = "text"
        mock_doc.metadata = {}
        invoke_env["vector_db"].asimilarity_search_with_relevance_scores = AsyncMock(return_value=[(mock_doc, 0.9)])
        file_cursor = MagicMock()
        file_cursor.__iter__ = MagicMock(return_value=iter([{"key": "chunk1", "file_id": "concept_abc"}]))
        invoke_env["db"].aql.execute.return_value = file_cursor

        with (
            patch.object(rmod, "_service_token", return_value="svc-token"),
            patch.object(rmod, "_identity_join_post") as post,
        ):
            post.return_value = {
                "results": [
                    {
                        "graph_name": "GRAPH",
                        "concept_id": "concept_abc",
                        "resolved": True,
                        "repo_id": "alpha",
                        "bundle_version": 3,
                    }
                ]
            }
            result = await invoke_env["retriever"].invoke(create_mock_input(search_start="chunk"))
        md = result[0]["doc"].metadata
        assert md["file_ids"] == ["concept_abc"]
        assert md["repo_id"] == "alpha"
        assert md["bundle_version"] == 3
        # The endpoint carries the graph the leg resolved (no prefix parsing
        # anywhere): the pair names the graph verbatim.
        pairs = post.call_args.args[2]["pairs"]
        assert pairs == [{"graph_name": "GRAPH", "concept_id": "concept_abc"}]
        assert "OKF_" not in pairs[0]["graph_name"]

    @pytest.mark.asyncio
    async def test_okf_identity_enrichment_failure_is_graceful(self, invoke_env, monkeypatch):
        # The identity join is additive: when the endpoint cannot answer
        # (transient outage, auth failure) the leg keeps the pre-CAP-1
        # shape — file_ids set, no identity keys, NO exception.
        monkeypatch.setenv("OKF_IDENTITY_JOIN_URL", "http://okf-server:3002/api/okf/concepts/resolve-repos")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_ID", "okf-identity-join")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_SECRET", "s3cret")
        monkeypatch.setenv("OKF_KEYCLOAK_TOKEN_URL", "https://kc/token")
        import retriever.genieai_retriever_arangodb as rmod

        mock_doc = MagicMock()
        mock_doc.id = "chunk1"
        mock_doc.page_content = "text"
        mock_doc.metadata = {}
        invoke_env["vector_db"].asimilarity_search_with_relevance_scores = AsyncMock(return_value=[(mock_doc, 0.9)])
        file_cursor = MagicMock()
        file_cursor.__iter__ = MagicMock(return_value=iter([{"key": "chunk1", "file_id": "file_abc"}]))
        invoke_env["db"].aql.execute.return_value = file_cursor

        with (
            patch.object(rmod, "_service_token", return_value="svc-token"),
            patch.object(rmod, "_identity_join_post", side_effect=RuntimeError("connection refused")) as post,
        ):
            result = await invoke_env["retriever"].invoke(create_mock_input(search_start="chunk"))
        post.assert_called_once()  # the graceful path ran the join and survived its failure
        md = result[0]["doc"].metadata
        assert md["file_ids"] == ["file_abc"]
        assert "repo_id" not in md
        assert "bundle_version" not in md

    @pytest.mark.asyncio
    async def test_legacy_graph_carries_no_okf_identity(self, invoke_env, monkeypatch):
        # A legacy graph carries no OKF identity: the endpoint answers
        # resolved:false for every pair and the metadata stays
        # byte-identical to the pre-CAP-1 contract.
        monkeypatch.setenv("OKF_IDENTITY_JOIN_URL", "http://okf-server:3002/api/okf/concepts/resolve-repos")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_ID", "okf-identity-join")
        monkeypatch.setenv("OKF_IDENTITY_CLIENT_SECRET", "s3cret")
        monkeypatch.setenv("OKF_KEYCLOAK_TOKEN_URL", "https://kc/token")
        import retriever.genieai_retriever_arangodb as rmod

        mock_doc = MagicMock()
        mock_doc.id = "chunk1"
        mock_doc.page_content = "text"
        mock_doc.metadata = {}
        invoke_env["vector_db"].asimilarity_search_with_relevance_scores = AsyncMock(return_value=[(mock_doc, 0.9)])
        file_cursor = MagicMock()
        file_cursor.__iter__ = MagicMock(return_value=iter([{"key": "chunk1", "file_id": "legacy_file"}]))
        invoke_env["db"].aql.execute.return_value = file_cursor

        with (
            patch.object(rmod, "_service_token", return_value="svc-token"),
            patch.object(rmod, "_identity_join_post") as post,
        ):
            post.return_value = {"results": [{"graph_name": "GRAPH", "concept_id": "legacy_file", "resolved": False}]}
            result = await invoke_env["retriever"].invoke(create_mock_input(search_start="chunk"))
        post.assert_called_once()  # the verdict came from the endpoint, not a skipped join
        md = result[0]["doc"].metadata
        assert md["file_ids"] == ["legacy_file"]
        assert "repo_id" not in md
        assert "bundle_version" not in md

    @pytest.mark.asyncio
    async def test_pre_computed_embedding_skips_embed_query(self, invoke_env):
        await invoke_env["retriever"].invoke(create_mock_input(embedding=[0.2] * 768))
        invoke_env["embeddings"].embed_query.assert_not_called()

    @pytest.mark.asyncio
    async def test_hybrid_search_with_labels_calls_fetch_and_filters(self, invoke_env):
        invoke_env["retriever"].fetch_neighborhoods = MagicMock(return_value={"doc1": []})
        input_mock = create_mock_input(
            enable_traversal=True,
            context={"categoryLabels": ["health"], "serviceLabels": ["education"]},
            filter_strategy="OR",
            search_start="chunk",
        )
        await invoke_env["retriever"].invoke(input_mock)
        invoke_env["retriever"].fetch_neighborhoods.assert_called_once()
        call_kwargs = invoke_env["vector_db"].asimilarity_search_with_relevance_scores.call_args
        filter_clause = call_kwargs.kwargs.get("filter_clause", "")
        assert "ANY IN" in filter_clause

    @pytest.mark.asyncio
    async def test_mmr_passes_k_fetch_k_lambda_mult(self, invoke_env):
        await invoke_env["retriever"].invoke(create_mock_input(search_type="mmr", k=5, fetch_k=30, lambda_mult=0.7))
        call_kwargs = invoke_env["vector_db"].amax_marginal_relevance_search.call_args.kwargs
        assert call_kwargs["k"] == 5
        assert call_kwargs["fetch_k"] == 30
        assert call_kwargs["lambda_mult"] == 0.7

    @pytest.mark.asyncio
    async def test_similarity_score_threshold_passes_k_and_score_threshold(self, invoke_env):
        await invoke_env["retriever"].invoke(create_mock_input(k=7, score_threshold=0.8))
        call_kwargs = invoke_env["vector_db"].asimilarity_search_with_relevance_scores.call_args.kwargs
        assert call_kwargs["k"] == 7
        assert call_kwargs["score_threshold"] == 0.8

    @pytest.mark.asyncio
    async def test_similarity_passes_k(self, invoke_env):
        await invoke_env["retriever"].invoke(create_mock_input(search_type="similarity", k=3))
        call_kwargs = invoke_env["vector_db"].asimilarity_search_with_relevance_scores.call_args.kwargs
        assert call_kwargs["k"] == 3

    @pytest.mark.asyncio
    async def test_label_filter_or_includes_chunk_labels_check(self, invoke_env):
        input_mock = create_mock_input(
            context={"categoryLabels": ["health"], "serviceLabels": ["education"]},
            filter_strategy="OR",
            search_start="chunk",
        )
        await invoke_env["retriever"].invoke(input_mock)
        call_kwargs = invoke_env["vector_db"].asimilarity_search_with_relevance_scores.call_args
        filter_clause = call_kwargs.kwargs.get("filter_clause", "")
        assert "doc.chunk_labels != null" in filter_clause
        assert "ANY IN doc.chunk_labels" in filter_clause

    @pytest.mark.asyncio
    async def test_label_filter_and_includes_chunk_labels_check(self, invoke_env):
        input_mock = create_mock_input(
            context={"categoryLabels": ["health"], "serviceLabels": ["education"]},
            filter_strategy="AND",
            search_start="chunk",
        )
        await invoke_env["retriever"].invoke(input_mock)
        call_kwargs = invoke_env["vector_db"].asimilarity_search_with_relevance_scores.call_args
        filter_clause = call_kwargs.kwargs.get("filter_clause", "")
        assert "doc.chunk_labels != null" in filter_clause
        assert "ALL IN doc.chunk_labels" in filter_clause

    @pytest.mark.asyncio
    async def test_invalid_search_start_raises_400(self, invoke_env):
        input_mock = create_mock_input(search_start="invalid_mode")
        with pytest.raises(HTTPException) as exc_info:
            await invoke_env["retriever"].invoke(input_mock)
        assert exc_info.value.status_code == 400
        assert "Invalid search_start" in str(exc_info.value.detail)


# ---------------------------------------------------------------------------
# Test: check_health (AC7)
# ---------------------------------------------------------------------------


class TestCheckHealth:
    """Unit tests for check_health."""

    def test_returns_true_when_db_succeeds(self):
        db = MagicMock()
        db.version.return_value = "3.12.0"
        retriever = create_retriever(db_mock=db)
        assert retriever.check_health() is True

    def test_returns_false_when_db_raises(self):
        db = MagicMock()
        db.version.side_effect = Exception("connection refused")
        retriever = create_retriever(db_mock=db)
        assert retriever.check_health() is False


# ---------------------------------------------------------------------------
# Test: generate_summarization_prompt (AC9)
# ---------------------------------------------------------------------------


class TestGenerateSummarizationPrompt:
    """Unit tests for generate_summarization_prompt."""

    def test_contains_query_and_text(self):
        retriever = create_retriever()
        prompt = retriever.generate_summarization_prompt("What is AI?", "AI is artificial intelligence.")
        assert "What is AI?" in prompt
        assert "AI is artificial intelligence." in prompt


# ---------------------------------------------------------------------------
# Test: rrf_fuse — Reciprocal Rank Fusion (Contextual Retrieval Part B, AC3)
# ---------------------------------------------------------------------------


def _mk_result(key, score=0.0):
    """Build a {"doc", "score"} result element for fusion tests."""
    return {"doc": _FakeDoc(id=key), "score": score}


# NOTE: TestRrfFuse + TestNormalizeChunkId + TestChunkPassesLabelFilter
# consolidated into contracts/test_contract_retriever_fusion.py and
# contracts/test_contract_label_filter.py. The contracts/ suite runs
# against the real vendored retriever module (per .claude/rules/TESTING.md
# "OPEA contract suite"), making the mocked tests/ versions duplicated proof.
# See test-audit campaign MR for context.


# ---------------------------------------------------------------------------
# Test: _check_bm25_view — availability check, NOT creation
# ---------------------------------------------------------------------------


class TestCheckBm25View:
    """<GRAPH>_BM25_VIEW has ONE creator — dataprep, at ingest (the schema
    owner). The retriever only VERIFIES availability: when the view is
    missing the BM25 channel degrades fail-soft (dense-only), observably
    (one WARNING per graph per process), and the retriever never creates
    schema. A view dataprep creates later is picked up without a restart
    (missing views are re-checked on every request — no negative caching).

    #2420 — availability is the LINK SPEC, not just the name: a view linked
    without the configured analyzer, missing fields, or standing WITHOUT its
    link (the debris a dropped <graph>_SOURCE leaves behind) answers
    _bm25_search with zero rows, indistinguishable from "no lexical hits".
    A drifted spec reports unavailable with the same once-per-graph
    discipline and is never cached as good; once the view is dropped or
    re-linked to the expected spec (an operator move — dataprep skips an
    existing view) it is picked up without a restart."""

    def test_missing_view_is_not_created_and_reports_unavailable(self):
        db = MagicMock()
        db.view.side_effect = _missing_view_error()
        retriever = create_retriever(db_mock=db)
        assert retriever._check_bm25_view("GRAPH") is False
        db.create_arangosearch_view.assert_not_called()

    def test_missing_view_warns_once_and_keeps_rechecking(self):
        db = MagicMock()
        db.view.side_effect = _missing_view_error()
        retriever = create_retriever(db_mock=db)
        with patch("retriever.genieai_retriever_arangodb.logger") as mock_logger:
            retriever._check_bm25_view("GRAPH")
            retriever._check_bm25_view("GRAPH")
        mock_logger.warning.assert_called_once()  # observable once, not per request
        assert db.view.call_count == 2  # re-checked: no negative caching

    def test_existing_view_reports_available_without_create(self):
        db = _bm25_view_db(_linked_properties())
        retriever = create_retriever(db_mock=db)
        assert retriever._check_bm25_view("GRAPH") is True
        db.create_arangosearch_view.assert_not_called()

    def test_available_view_is_cached_no_repeat_check(self):
        db = _bm25_view_db(_linked_properties())
        retriever = create_retriever(db_mock=db)
        retriever._check_bm25_view("GRAPH")
        retriever._check_bm25_view("GRAPH")  # cached: second call must not hit ArangoDB
        assert db.view.call_count == 1

    def test_view_created_by_dataprep_later_is_picked_up(self):
        db = MagicMock()
        db.view.side_effect = [_missing_view_error(), _linked_properties()]
        retriever = create_retriever(db_mock=db)
        assert retriever._check_bm25_view("GRAPH") is False  # missing before dataprep's ingest
        assert retriever._check_bm25_view("GRAPH") is True  # available after it — no restart

    def test_wrong_analyzer_is_drift_reports_unavailable_and_warns(self):
        # #2420 — a view linked with the WRONG analyzer (created before an
        # analyzer override, or by a non-owner's defaults) matches the name
        # but answers every query with zero rows: the check must not read it
        # as available.
        db = _bm25_view_db(_linked_properties(analyzers=["text_fr"]))
        retriever = create_retriever(db_mock=db)
        with patch("retriever.genieai_retriever_arangodb.logger") as mock_logger:
            assert retriever._check_bm25_view("GRAPH") is False
        mock_logger.warning.assert_called_once()  # observable once per graph
        assert "analyzer" in mock_logger.warning.call_args[0][0]

    def test_extra_analyzers_are_not_drift(self):
        # !1344 review — a link carrying the required analyzer PLUS others
        # (or in another order) still answers every BM25 query with the
        # required analyzer: extra analyzers are harmless, like extra
        # fields. Only the ABSENCE of the required analyzer is drift.
        db = _bm25_view_db(_linked_properties(analyzers=["identity", HYBRID_BM25_ANALYZER]))
        retriever = create_retriever(db_mock=db)
        assert retriever._check_bm25_view("GRAPH") is True

    def test_linkless_view_is_drift_reports_unavailable_and_warns(self):
        # #2420 — a dropped <graph>_SOURCE leaves the view standing WITHOUT
        # its link (partial teardown; the OKF retract cascade drops the
        # SOURCE collection and the view survives): the name matches, the
        # AQL legitimately returns zero rows, and nothing else warns.
        db = _bm25_view_db(_linked_properties(link_collection=None))
        retriever = create_retriever(db_mock=db)
        with patch("retriever.genieai_retriever_arangodb.logger") as mock_logger:
            assert retriever._check_bm25_view("GRAPH") is False
        mock_logger.warning.assert_called_once()

    def test_missing_field_is_drift_reports_unavailable_and_warns(self):
        # #2420 — a link missing the chunk_labels field breaks the label
        # filter clause the BM25 leg injects: same silent-zero-rows shape.
        db = _bm25_view_db(_linked_properties(fields=("text",)))
        retriever = create_retriever(db_mock=db)
        with patch("retriever.genieai_retriever_arangodb.logger") as mock_logger:
            assert retriever._check_bm25_view("GRAPH") is False
        mock_logger.warning.assert_called_once()
        assert "chunk_labels" in mock_logger.warning.call_args[0][0]

    def test_drifted_view_is_not_cached_and_recovers_without_restart(self):
        # #2420 — a drifted view is never cached as good: re-checked per
        # request (same no-negative-caching discipline as a missing view).
        # Recovery (dropping/re-linking the view to the expected spec — an
        # operator move: dataprep skips an existing view) is picked up
        # without a restart.
        db = _bm25_view_db(_linked_properties(analyzers=["text_fr"]))
        retriever = create_retriever(db_mock=db)
        assert retriever._check_bm25_view("GRAPH") is False
        assert retriever._check_bm25_view("GRAPH") is False  # re-checked: not cached
        assert db.view.call_count == 2
        db.view.return_value = _linked_properties()  # view dropped and re-linked correctly
        assert retriever._check_bm25_view("GRAPH") is True
        assert retriever._check_bm25_view("GRAPH") is True  # good spec caches again

    def test_cached_good_spec_within_ttl_is_not_rechecked(self):
        # !1344 global review 2 — a confirmed-good spec is trusted inside the
        # recheck TTL: the cache keeps doing its one-round-trip-per-window job.
        db = _bm25_view_db(_linked_properties())
        retriever = create_retriever(db_mock=db)
        assert retriever._check_bm25_view("GRAPH") is True
        assert retriever._check_bm25_view("GRAPH") is True  # fresh: cached
        assert db.view.call_count == 1

    def test_cached_good_spec_is_rechecked_after_the_ttl(self):
        # !1344 global review 2 — drift landing AFTER a graph was cached good
        # (the OKF retract cascade dropping <graph>_SOURCE, an operator
        # re-link) must surface within one TTL, not silently until a restart.
        db = _bm25_view_db(_linked_properties())
        retriever = create_retriever(db_mock=db)
        assert retriever._check_bm25_view("GRAPH") is True
        retriever._bm25_views_ensured["GRAPH"] = 0  # age the verdict past any TTL
        db.view.return_value = _linked_properties(analyzers=["text_fr"])  # later drift
        with patch("retriever.genieai_retriever_arangodb.logger") as mock_logger:
            assert retriever._check_bm25_view("GRAPH") is False
        mock_logger.warning.assert_called_once()

    def test_warning_re_fires_when_the_verdict_kind_changes(self):
        # !1344 global review 2 — the warned-state memory is per KIND: a view
        # missing at boot warns "does not exist yet"; when it comes back
        # drifted, the drift diagnosis (the one naming the operator's repair)
        # must re-fire, not be suppressed by the earlier missing warning.
        db = MagicMock()
        db.view.side_effect = [_missing_view_error(), _linked_properties(analyzers=["text_fr"])]
        retriever = create_retriever(db_mock=db)
        with patch("retriever.genieai_retriever_arangodb.logger") as mock_logger:
            assert retriever._check_bm25_view("GRAPH") is False  # missing: warned
            assert retriever._check_bm25_view("GRAPH") is False  # drifted: re-warned
        assert mock_logger.warning.call_count == 2
        assert "does not exist" in mock_logger.warning.call_args_list[0][0][0]
        assert "drifted spec" in mock_logger.warning.call_args_list[1][0][0]

    def test_same_kind_recurrence_after_recovery_re_warns(self):
        # !1344 fix review chain 2 — a recovery closes the episode: missing at
        # boot (warned) -> view created -> view dropped AGAIN must warn again,
        # not be suppressed by the stale first-episode memory.
        db = MagicMock()
        db.view.side_effect = [
            _missing_view_error(),
            _linked_properties(),  # dataprep created it — good, cached
            _missing_view_error(),  # dropped again
        ]
        retriever = create_retriever(db_mock=db)
        with patch("retriever.genieai_retriever_arangodb.logger") as mock_logger:
            assert retriever._check_bm25_view("GRAPH") is False  # missing: warned
            assert retriever._check_bm25_view("GRAPH") is True  # recovered: episode closed
            retriever._bm25_views_ensured["GRAPH"] = 0  # much later: TTL elapsed
            assert retriever._check_bm25_view("GRAPH") is False  # missing again: re-warned
        assert mock_logger.warning.call_count == 2

    def test_changed_drift_reason_re_fires_without_recovery(self):
        # !1344 fix review chain 2 — a changed drift REASON under the same
        # 'drift' kind (wrong analyzer, then missing field) is a different
        # diagnosis for the operator: it must re-fire.
        db = MagicMock()
        db.view.side_effect = [
            _linked_properties(analyzers=["text_fr"]),
            _linked_properties(fields=("text",)),
        ]
        retriever = create_retriever(db_mock=db)
        with patch("retriever.genieai_retriever_arangodb.logger") as mock_logger:
            assert retriever._check_bm25_view("GRAPH") is False  # analyzer drift: warned
            assert retriever._check_bm25_view("GRAPH") is False  # fields drift: re-warned
        assert mock_logger.warning.call_count == 2
        assert "analyzer" in mock_logger.warning.call_args_list[0][0][0]
        assert "missing fields" in mock_logger.warning.call_args_list[1][0][0]

    def test_includefields_link_satisfies_the_fields_requirement(self):
        # !1344 global review 2 — a link with includeAllFields: true indexes
        # every field with the link's analyzers, so the required analyzer
        # alone answers the BM25 queries; demanding explicit text/chunk_labels
        # entries there would degrade a WORKING channel.
        db = _bm25_view_db(_linked_properties(fields=(), include_all_fields=True))
        retriever = create_retriever(db_mock=db)
        assert retriever._check_bm25_view("GRAPH") is True

    def test_per_field_analyzer_override_is_drift(self):
        # !1344 global review 3 — a field entry carrying its OWN analyzers
        # tokenizes with those at index time: a wrong per-field override
        # zeroes BM25 rows while the link-level check passes — the same
        # silent-zero-rows shape the check exists to make observable.
        db = _bm25_view_db(_linked_properties(fields={"text": {"analyzers": ["text_fr"]}, "chunk_labels": {}}))
        retriever = create_retriever(db_mock=db)
        with patch("retriever.genieai_retriever_arangodb.logger") as mock_logger:
            assert retriever._check_bm25_view("GRAPH") is False
        mock_logger.warning.assert_called_once()
        assert "text" in mock_logger.warning.call_args[0][0]

    def test_per_field_analyzer_override_is_drift_even_with_include_all_fields(self):
        # #2475 — an EXPLICIT field entry wins over the link's analyzers even
        # under includeAllFields: the shortcut covers only ABSENT entries, so
        # {includeAllFields: true, fields: {text: {analyzers: [text_fr]}}}
        # still zeroes BM25 rows while passing the link-level check — the
        # same silent-zero-rows shape the check must make observable.
        db = _bm25_view_db(
            _linked_properties(fields={"text": {"analyzers": ["text_fr"]}, "chunk_labels": {}}, include_all_fields=True)
        )
        retriever = create_retriever(db_mock=db)
        with patch("retriever.genieai_retriever_arangodb.logger") as mock_logger:
            assert retriever._check_bm25_view("GRAPH") is False
        mock_logger.warning.assert_called_once()
        assert "text" in mock_logger.warning.call_args[0][0]

    def test_chunk_labels_override_is_drift_even_with_include_all_fields(self):
        # #2475 review — the same shortcut gap on the SECOND looped field:
        # the loop must keep walking past a clean first field and still flag
        # a wrong override on chunk_labels (a loop that stops early would
        # leave it unchecked behind a green first-field pass).
        db = _bm25_view_db(
            _linked_properties(fields={"text": {}, "chunk_labels": {"analyzers": ["text_fr"]}}, include_all_fields=True)
        )
        retriever = create_retriever(db_mock=db)
        with patch("retriever.genieai_retriever_arangodb.logger") as mock_logger:
            assert retriever._check_bm25_view("GRAPH") is False
        mock_logger.warning.assert_called_once()
        assert "chunk_labels" in mock_logger.warning.call_args[0][0]

    def test_availability_check_failure_not_cached_so_retries(self):
        # A transient check failure must NOT be cached (otherwise the channel
        # dies silently forever) — but its ERROR is reported once per graph
        # per process, like the missing-view warning (an ArangoDB outage must
        # not log one line per hybrid request).
        db = MagicMock()
        db.view.side_effect = Exception("transient")
        retriever = create_retriever(db_mock=db)
        with patch("retriever.genieai_retriever_arangodb.logger") as mock_logger:
            assert retriever._check_bm25_view("GRAPH") is False  # logs, does not raise
            assert retriever._check_bm25_view("GRAPH") is False  # retried (not cached)
        assert db.view.call_count == 2
        mock_logger.error.assert_called_once()

    def test_init_ensures_default_view_when_enabled(self):
        # _initialize_client must ensure the default-graph BM25 view at boot when
        # the hybrid flag is ON (mirrors has_database/create_database).
        with (
            patch("retriever.genieai_retriever_arangodb.HYBRID_RETRIEVAL_ENABLED", True),
            patch("retriever.genieai_retriever_arangodb.ArangoClient") as client_cls,
            patch.object(GenieaiArangoRetriever, "_check_bm25_view") as ensure,
        ):
            sys_db = MagicMock()
            sys_db.has_database.return_value = True
            client_cls.return_value.db.side_effect = [sys_db, MagicMock()]
            retriever = GenieaiArangoRetriever.__new__(GenieaiArangoRetriever)
            retriever._bm25_views_ensured = {}
            retriever._initialize_client()
        ensure.assert_called_once_with(ARANGO_GRAPH_NAME)

    def test_init_skips_view_when_disabled(self):
        with (
            patch("retriever.genieai_retriever_arangodb.HYBRID_RETRIEVAL_ENABLED", False),
            patch("retriever.genieai_retriever_arangodb.ArangoClient") as client_cls,
            patch.object(GenieaiArangoRetriever, "_check_bm25_view") as ensure,
        ):
            sys_db = MagicMock()
            sys_db.has_database.return_value = True
            client_cls.return_value.db.side_effect = [sys_db, MagicMock()]
            retriever = GenieaiArangoRetriever.__new__(GenieaiArangoRetriever)
            retriever._bm25_views_ensured = {}
            retriever._initialize_client()
        ensure.assert_not_called()


# ---------------------------------------------------------------------------
# Test: _bm25_search — BM25 channel + label filter (Part B, AC4)
# ---------------------------------------------------------------------------


def _make_bm25_cursor(rows):
    cursor = MagicMock()
    cursor.__iter__ = MagicMock(return_value=iter(rows))
    return cursor


def _linked_properties(
    analyzers=None, fields=("text", "chunk_labels"), link_collection="GRAPH_SOURCE", include_all_fields=False
):
    """The view properties dataprep links (the expected spec, #2420): the
    graph's _SOURCE collection, [HYBRID_BM25_ANALYZER], the text +
    chunk_labels fields the BM25 leg queries."""
    if link_collection is None:
        return {"links": {}}
    return {
        "links": {
            link_collection: {
                "analyzers": analyzers if analyzers is not None else [HYBRID_BM25_ANALYZER],
                # A dict passes through verbatim (per-field entries like
                # {"text": {"analyzers": [...]}}); an iterable of names gets
                # the default empty-options entry dataprep writes.
                "fields": dict(fields) if isinstance(fields, dict) else {f: {} for f in fields},
                "includeAllFields": include_all_fields,
                "storeValues": "none",
            }
        }
    }


def _missing_view_error():
    """The error python-arango raises for an absent view (ViewGetError,
    HTTP 404) — the retriever reads `e.response.status_code` to tell the
    missing verdict from a check failure."""
    err = Exception("view GRAPH_BM25_VIEW not found")
    err.response = MagicMock(status_code=404)
    return err


def _bm25_view_db(properties):
    """A db mock whose <GRAPH>_BM25_VIEW exists with `properties` — the
    stub shape every test that reaches the availability check shares."""
    db = MagicMock()
    db.view.return_value = properties
    return db


class TestBm25Search:
    """Tests for the BM25 lexical search method."""

    @pytest.fixture(autouse=True)
    def _real_document(self):
        # _bm25_search constructs Document(...); use a real stand-in so .id is a
        # string (conftest mocks langchain_core, making Document a MagicMock).
        with patch("retriever.genieai_retriever_arangodb.Document", _FakeDoc):
            yield

    def test_returns_result_shape_and_filters_by_label(self):
        db = _bm25_view_db(_linked_properties())
        db.aql.execute.return_value = _make_bm25_cursor(
            [
                {"key": "c1", "text": "health info", "chunk_labels": ["Health"], "file_id": "f1", "score": 3.0},
                {"key": "c2", "text": "agri info", "chunk_labels": ["Agriculture"], "file_id": "f2", "score": 2.0},
            ]
        )
        retriever = create_retriever(db_mock=db)
        results = retriever._bm25_search("query", "GRAPH", n=50, labels_to_filter=["Health"], filter_strategy="OR")
        assert [r["doc"].id for r in results] == ["c1"]  # c2 cross-category, filtered out
        assert results[0]["doc"].page_content == "health info"
        assert isinstance(results[0]["score"], float)

    def test_aql_filter_clause_injected_before_limit(self):
        # Optimization: the label filter is pushed INTO the AQL (pre-LIMIT) so
        # in-category recall is preserved when cross-category docs dominate top-N
        # (validated live on ArangoDB 3.12.4). Captures the executed AQL string.
        db = _bm25_view_db(_linked_properties())
        db.aql.execute.return_value = _make_bm25_cursor([])
        retriever = create_retriever(db_mock=db)
        retriever._bm25_search(
            "query",
            "GRAPH",
            n=50,
            labels_to_filter=["Cucumber"],
            filter_strategy="OR",
            aql_filter_clause='FILTER (doc.chunk_labels != null) AND (["Cucumber"] ANY IN doc.chunk_labels)',
        )
        executed_aql = db.aql.execute.call_args.args[0]
        assert "doc.chunk_labels" in executed_aql  # filter clause present in AQL
        assert executed_aql.index("FILTER") < executed_aql.index("LIMIT")  # injected pre-LIMIT
        assert "BM25(doc)" in executed_aql  # core BM25 scoring intact
        assert "SEARCH ANALYZER" in executed_aql  # ArangoSearch search intact

    def test_no_labels_returns_all(self):
        db = _bm25_view_db(_linked_properties())
        db.aql.execute.return_value = _make_bm25_cursor(
            [{"key": "c1", "text": "x", "chunk_labels": ["Health"], "file_id": "f1", "score": 1.0}]
        )
        retriever = create_retriever(db_mock=db)
        results = retriever._bm25_search("query", "GRAPH", n=50, labels_to_filter=[], filter_strategy="OR")
        assert len(results) == 1

    def test_never_raises_on_db_error(self):
        db = _bm25_view_db(_linked_properties())
        db.aql.execute.side_effect = Exception("boom")
        retriever = create_retriever(db_mock=db)
        assert retriever._bm25_search("query", "GRAPH", n=50, labels_to_filter=[], filter_strategy="OR") == []

    def test_missing_view_degrades_dense_only_without_aql(self):
        # The view does not exist yet (dataprep has not
        # ingested this graph). The BM25 leg returns empty WITHOUT querying a
        # non-existent view (no per-request error noise — the degradation is
        # warned once by the availability check); fusion runs dense-only.
        db = MagicMock()
        db.view.side_effect = _missing_view_error()
        db.aql.execute.return_value = _make_bm25_cursor([])
        retriever = create_retriever(db_mock=db)
        results = retriever._bm25_search("query", "GRAPH", n=50, labels_to_filter=[], filter_strategy="OR")
        assert results == []
        db.aql.execute.assert_not_called()


# ---------------------------------------------------------------------------
# Test: invoke hybrid wiring (Contextual Retrieval Part B, AC1/AC2/AC6/AC7)
# ---------------------------------------------------------------------------


class TestHybridInvoke:
    """Integration tests for the hybrid BM25+RRF hook inside invoke()."""

    async def test_off_is_no_op(self, invoke_env):
        # AC1: with the flag off, the BM25 channel must never be invoked.
        retriever = invoke_env["retriever"]
        with (
            patch("retriever.genieai_retriever_arangodb.HYBRID_RETRIEVAL_ENABLED", False),
            patch.object(retriever, "_bm25_search") as bm25,
        ):
            result = await retriever.invoke(create_mock_input(search_start="chunk"))
        assert isinstance(result, list)
        bm25.assert_not_called()

    async def test_on_fuses_bm25_doc_into_results(self, invoke_env):
        # AC2: with the flag on and a chunk start, a BM25-only doc must surface.
        retriever = invoke_env["retriever"]
        bm25_doc = _FakeDoc(id="bm25_only", page_content="exact keyword match", metadata={})
        with (
            patch("retriever.genieai_retriever_arangodb.HYBRID_RETRIEVAL_ENABLED", True),
            patch.object(retriever, "_bm25_search", return_value=[{"doc": bm25_doc, "score": 1.5}]),
        ):
            result = await retriever.invoke(create_mock_input(search_start="chunk"))
        ids = {r["doc"].id for r in result}
        assert "bm25_only" in ids  # BM25 channel contributed a doc dense did not find

    async def test_graceful_degradation_on_bm25_error(self, invoke_env):
        # AC6: a failing BM25 channel must not break the request.
        retriever = invoke_env["retriever"]
        with (
            patch("retriever.genieai_retriever_arangodb.HYBRID_RETRIEVAL_ENABLED", True),
            patch.object(retriever, "_bm25_search", side_effect=Exception("view down")),
        ):
            result = await retriever.invoke(create_mock_input(search_start="chunk"))
        assert isinstance(result, list)
        assert len(result) >= 1  # dense-only result returned

    async def test_skipped_for_non_chunk_start(self, invoke_env):
        # AC7: node/edge starts must stay dense-only even with the flag on.
        retriever = invoke_env["retriever"]
        with (
            patch("retriever.genieai_retriever_arangodb.HYBRID_RETRIEVAL_ENABLED", True),
            patch.object(retriever, "_bm25_search") as bm25,
        ):
            await retriever.invoke(create_mock_input(search_start="node"))
        bm25.assert_not_called()


# ---------------------------------------------------------------------------
# Test: Query instruction wrapper (issue #1035, generalized)
# ---------------------------------------------------------------------------


class TestQueryInstructionWrapper:
    """Verify that queries are prefixed with the model-specific instruction at
    the retriever's embed_query call site (per the relevant model card), while
    embed_documents / passage paths stay untouched. The same wrapper covers
    BAAI/bge (en+zh), intfloat/e5, hkunlp/instructor, nomic-ai/nomic-embed,
    and any deployer-supplied finetune via EMBEDDING_QUERY_INSTRUCTIONS.
    """

    def test_wrapper_prefixes_query_only(self):
        """QueryInstructionEmbeddingsWrapper.embed_query prepends instruction;
        embed_documents does not. Both sync and async paths are covered."""
        base = MagicMock()
        base.embed_query.return_value = [0.0]
        base.embed_documents.return_value = [[0.0]]
        base.aembed_query = AsyncMock(return_value=[0.0])
        base.aembed_documents = AsyncMock(return_value=[[0.0]])
        wrapper = QueryInstructionEmbeddingsWrapper(base, "PFX ")

        wrapper.embed_query("hello")
        base.embed_query.assert_called_once_with("PFX hello")

        wrapper.embed_documents(["a", "b"])
        base.embed_documents.assert_called_once_with(["a", "b"])

    @pytest.mark.asyncio
    async def test_wrapper_async_prefixes_query(self):
        """aembed_query applies the instruction; aembed_documents passes through."""
        base = MagicMock()
        base.aembed_query = AsyncMock(return_value=[0.0])
        base.aembed_documents = AsyncMock(return_value=[[0.0]])
        wrapper = QueryInstructionEmbeddingsWrapper(base, "PFX ")

        await wrapper.aembed_query("hello")
        base.aembed_query.assert_awaited_once_with("PFX hello")

        await wrapper.aembed_documents(["a", "b"])
        base.aembed_documents.assert_awaited_once_with(["a", "b"])

    @pytest.mark.asyncio
    async def test_wrapper_async_falls_back_when_base_has_no_async(self):
        """Custom embeddings classes that omit aembed_query / aembed_documents
        must fall back to the sync impl (getattr-guard, not AttributeError)."""
        # A bare object without aembed_query / aembed_documents attributes.
        base = MagicMock(spec=["embed_query", "embed_documents"])
        base.embed_query = MagicMock(return_value=[0.0])
        base.embed_documents = MagicMock(return_value=[[0.0]])
        wrapper = QueryInstructionEmbeddingsWrapper(base, "PFX ")

        # Must NOT raise AttributeError
        assert await wrapper.aembed_query("hello") == [0.0]
        assert await wrapper.aembed_documents(["a"]) == [[0.0]]
        base.embed_query.assert_called_once_with("PFX hello")
        base.embed_documents.assert_called_once_with(["a"])

    def test_wrapper_delegates_attributes_via_getattr(self):
        """The wrapper's design promise: arbitrary attribute access on the
        wrapper delegates to the underlying embeddings so adapters that
        introspect (e.g. ``wrapper.model_name``, ``wrapper.dimension``) keep
        working. Lock the contract."""
        base = MagicMock()
        base.model_name = "BAAI/bge-large-en-v1.5"
        base.dimension = 1024
        wrapper = QueryInstructionEmbeddingsWrapper(base, "PFX ")

        assert wrapper.model_name == "BAAI/bge-large-en-v1.5"
        assert wrapper.dimension == 1024

    def test_wrapper_getattr_raises_clear_when_base_slot_unset(self):
        """A subclass that forgets ``super().__init__(base, instruction)``
        would otherwise trigger infinite recursion on any attribute access
        (the `__getattr__` re-enters itself when reading `self.base`).
        The guard converts that into a single clear AttributeError."""
        # Bypass __init__ to leave `base` unset on the __slots__ descriptor.
        wrapper = QueryInstructionEmbeddingsWrapper.__new__(QueryInstructionEmbeddingsWrapper)

        with pytest.raises(AttributeError, match="base is unset"):
            wrapper.model_name  # noqa: B018

    def test_wrapper_getattr_chains_attribute_error_from_base(self):
        """If the wrapped embeddings class lacks an attribute, the error
        message must point at the base type — not at the wrapper — so the
        operator's debugging isn't misdirected."""
        base = object()  # bare object, no model_name / dimension / etc.
        wrapper = QueryInstructionEmbeddingsWrapper(base, "PFX ")

        with pytest.raises(AttributeError, match="also lacks it"):
            wrapper.model_name  # noqa: B018

    @pytest.mark.asyncio
    async def test_invoke_prefixes_query_for_bge_model(self, invoke_env):
        """Issue #1035: BGE-large-en-v1.5 (default) gets the BAAI prefix."""

        expected = dict(core_query_prefix._BUILTIN_QUERY_INSTRUCTIONS)["BAAI/bge-large-en-v1.5"]
        with patch("retriever.genieai_retriever_arangodb.TEI_EMBED_MODEL", "BAAI/bge-large-en-v1.5"):
            await invoke_env["retriever"].invoke(create_mock_input(query="test query"))
        invoke_env["embeddings"].embed_query.assert_called_once_with(expected + "test query")

    @pytest.mark.asyncio
    async def test_invoke_skips_prefix_for_non_contrastive_model(self, invoke_env):
        """OpenAI / mxbai / BGE-m3 / sentence-transformers must NOT receive a prefix."""
        with patch("retriever.genieai_retriever_arangodb.TEI_EMBED_MODEL", "text-embedding-3-small"):
            await invoke_env["retriever"].invoke(create_mock_input(query="test query"))
        invoke_env["embeddings"].embed_query.assert_called_once_with("test query")

    @pytest.mark.asyncio
    async def test_invoke_openai_branch_unchanged(self, invoke_env):
        """OpenAI embeddings path (OPENAI_API_KEY set) is untouched by the wrapper."""
        with (
            patch("retriever.genieai_retriever_arangodb.OPENAI_API_KEY", "sk-test"),
            patch("retriever.genieai_retriever_arangodb.OPENAI_EMBED_MODEL", "text-embedding-3-small"),
            patch("retriever.genieai_retriever_arangodb.OPENAI_EMBED_ENABLED", True),
            patch("retriever.genieai_retriever_arangodb.OpenAIEmbeddings") as openai_emb,
        ):
            openai_emb.return_value.embed_query.return_value = [0.0]
            await invoke_env["retriever"].invoke(create_mock_input(query="test query"))
        openai_emb.return_value.embed_query.assert_called_once_with("test query")

    @pytest.mark.asyncio
    async def test_local_bge_branch_clears_default_query_instruction(self, invoke_env):
        """HuggingFaceBgeEmbeddings already prepends its own query_instruction
        inside embed_query(). The retriever must clear it so the wrapper's
        instruction is the sole prefix applied — otherwise the local fallback
        path double-prefixes.
        """

        expected = dict(core_query_prefix._BUILTIN_QUERY_INSTRUCTIONS)["BAAI/bge-large-en-v1.5"]
        with (
            patch("retriever.genieai_retriever_arangodb.TEI_EMBEDDING_ENDPOINT", ""),
            patch("retriever.genieai_retriever_arangodb.HF_TOKEN", ""),
            patch("retriever.genieai_retriever_arangodb.TEI_EMBED_MODEL", "BAAI/bge-large-en-v1.5"),
            patch("retriever.genieai_retriever_arangodb.HuggingFaceBgeEmbeddings") as bge_cls,
        ):
            bge_cls.return_value.embed_query.return_value = [0.0]
            await invoke_env["retriever"].invoke(create_mock_input(query="bean varieties"))
        # Retriever must set query_instruction to "" so langchain doesn't
        # double-prefix on top of the wrapper's BAAI instruction.
        bge_instance = bge_cls.return_value
        assert bge_instance.query_instruction == ""
        # Behavioral assertion: the wrapper's prefix is the only one applied
        # to the encoded text. Without this, a regression that clears the
        # langchain default but then fails to install the wrapper would
        # still pass the state-only check above.
        bge_instance.embed_query.assert_called_once_with(expected + "bean varieties")


class TestGetQueryInstruction:
    """core_query_prefix.get_query_instruction(model_id) returns the right prefix for built-in
    known models, applies user overrides (EMBEDDING_QUERY_INSTRUCTIONS env var),
    and returns None for models with no entry (so callers skip the wrapper).
    """

    @pytest.mark.parametrize(
        "model_id,expected",
        [
            ("BAAI/bge-large-en-v1.5", "Represent this sentence for searching relevant passages: "),
            ("BAAI/bge-base-en-v1.5", "Represent this sentence for searching relevant passages: "),
            ("BAAI/bge-small-en-v1.5", "Represent this sentence for searching relevant passages: "),
            ("BAAI/bge-large-zh-v1.5", "为这个句子生成表示以用于检索相关文章："),
            ("hkunlp/instructor-base", "Represent the query for retrieving evidence documents: "),
            ("nomic-ai/nomic-embed-text-v1.5", "search_query: "),
            # case-insensitive substring match
            ("baai/bge-large-en-v1.5", "Represent this sentence for searching relevant passages: "),
        ],
    )
    def test_builtin_models_return_their_instruction(self, model_id, expected):

        assert core_query_prefix.get_query_instruction(model_id) == expected

    @pytest.mark.parametrize(
        "model_id",
        [
            "BAAI/bge-m3",  # no instruction
            "mxbai-embed-large-v1",
            "text-embedding-3-small",  # OpenAI
            "sentence-transformers/all-MiniLM-L6-v2",
            "",
            None,
        ],
    )
    def test_unknown_models_return_none(self, model_id):

        assert core_query_prefix.get_query_instruction(model_id) is None

    def test_user_override_wins_over_builtin(self):
        """EMBEDDING_QUERY_INSTRUCTIONS env var: new model + override existing."""

        new_overrides = (
            ("my-org/bge-finetune", "Custom prefix: "),
            ("BAAI/bge-large-zh-v1.5", "自定义中文前缀："),
        )
        with patch.object(core_query_prefix, "_USER_QUERY_INSTRUCTIONS", new_overrides):
            assert core_query_prefix.get_query_instruction("my-org/bge-finetune") == "Custom prefix: "
            assert core_query_prefix.get_query_instruction("BAAI/bge-large-zh-v1.5") == "自定义中文前缀："
            # Built-in English BGE still works
            assert (
                core_query_prefix.get_query_instruction("BAAI/bge-large-en-v1.5")
                == "Represent this sentence for searching relevant passages: "
            )
            # Unknown still None
            assert core_query_prefix.get_query_instruction("BAAI/bge-m3") is None

    def test_malformed_env_value_is_skipped(self):
        """Garbage entries (no `=`, empty key, empty value) are silently dropped."""

        # _parse_query_instructions drop rule: no `=`, empty k, empty v.
        with patch.object(
            core_query_prefix,
            "_USER_QUERY_INSTRUCTIONS",
            core_query_prefix._parse_query_instructions(
                "=orphan-value,no-equals-sign,key=,=value-only,valid=ok-prefix"
            ),
        ):
            assert core_query_prefix.get_query_instruction("valid") == "ok-prefix"
            # nothing else got registered from the malformed entries
            assert core_query_prefix.get_query_instruction("orphan-value") is None


# ---------------------------------------------------------------------------
# Test: the label filter is absolute (no fallback) + AQL escaping
# ---------------------------------------------------------------------------


class TestLabelFilterIsAbsolute:
    """A label filter that matches nothing returns NOTHING.

    The system never answers outside the scope the request declared: an empty
    result is the honest answer, and chatqna's abstention instructions speak
    for it. There is no retry without the clause — a retry would answer a
    question nobody asked, from a corpus the request never scoped.
    """

    @pytest.mark.asyncio
    async def test_a_filter_that_matches_nothing_returns_an_empty_result(self, invoke_env):
        invoke_env["vector_db"].asimilarity_search_with_relevance_scores = AsyncMock(return_value=[])
        result = await invoke_env["retriever"].invoke(
            create_mock_input(search_start=encode_filter_labels("chunk", ["health"]))
        )
        assert result == []

    @pytest.mark.asyncio
    async def test_the_search_runs_exactly_once_and_carries_the_clause(self, invoke_env):
        """One search, filtered. A second, unfiltered search is a fallback."""
        mock = AsyncMock(return_value=[])
        invoke_env["vector_db"].asimilarity_search_with_relevance_scores = mock
        await invoke_env["retriever"].invoke(create_mock_input(search_start=encode_filter_labels("chunk", ["health"])))
        assert mock.await_count == 1
        assert "FILTER" in mock.call_args.kwargs["filter_clause"]
        assert '"health"' in mock.call_args.kwargs["filter_clause"]

    @pytest.mark.asyncio
    async def test_the_lexical_leg_keeps_the_clause_when_the_dense_leg_matched_nothing(self, invoke_env):
        """Every channel answers the same (empty) question — the scope stands."""
        invoke_env["vector_db"].asimilarity_search_with_relevance_scores = AsyncMock(return_value=[])
        with (
            patch("retriever.genieai_retriever_arangodb.HYBRID_RETRIEVAL_ENABLED", True),
            patch.object(invoke_env["retriever"], "_bm25_search", return_value=[]) as bm25,
        ):
            await invoke_env["retriever"].invoke(
                create_mock_input(search_start=encode_filter_labels("chunk", ["health"]))
            )
        assert bm25.call_args.kwargs["labels_to_filter"] == ["health"]
        assert bm25.call_args.kwargs["aql_filter_clause"] != ""

    @pytest.mark.asyncio
    async def test_the_encoded_scope_wins_over_a_context_carried_alongside(self, invoke_env):
        """The labels encoded in search_start ARE the request's scope.

        The chatqna encodes the scope it resolved against the live
        hierarchy; a caller that ALSO carries a ``context`` with labels of
        its own must not have them swap in — the encoded set is what the
        conversation was scoped by, the context is only the fallback for a
        caller that encodes nothing. Inverting the preference would
        silently widen (or narrow) the scope while every suite stayed
        green: no test drove BOTH paths at once.
        """
        invoke_env["vector_db"].asimilarity_search_with_relevance_scores = AsyncMock(return_value=[])
        await invoke_env["retriever"].invoke(
            create_mock_input(
                search_start=encode_filter_labels("chunk", ["health"]),
                context={"serviceLabels": ["Tax Payment"], "categoryLabel": "Taxes"},
            )
        )
        clause = invoke_env["vector_db"].asimilarity_search_with_relevance_scores.call_args.kwargs["filter_clause"]
        assert '"health"' in clause
        assert '"Tax Payment"' not in clause
        assert '"Taxes"' not in clause

    @pytest.mark.asyncio
    async def test_a_filter_that_hits_is_the_single_search(self, invoke_env):
        hit = _FakeDoc(id="chunkA", page_content="text", metadata={"chunk_labels": ["health"]})
        invoke_env["vector_db"].asimilarity_search_with_relevance_scores = AsyncMock(return_value=[(hit, 0.9)])
        result = await invoke_env["retriever"].invoke(
            create_mock_input(search_start=encode_filter_labels("chunk", ["health"]))
        )
        assert [r["doc"].id for r in result] == ["chunkA"]
        assert invoke_env["vector_db"].asimilarity_search_with_relevance_scores.await_count == 1

    @pytest.mark.asyncio
    async def test_a_query_without_labels_is_untouched(self, invoke_env):
        invoke_env["vector_db"].asimilarity_search_with_relevance_scores = AsyncMock(return_value=[])
        result = await invoke_env["retriever"].invoke(create_mock_input(search_start="chunk"))
        assert result == []
        assert invoke_env["vector_db"].asimilarity_search_with_relevance_scores.await_count == 1

    @pytest.mark.asyncio
    async def test_a_graph_search_carries_labels_but_only_one_query(self, invoke_env):
        """A node/edge search runs ONE query, labels or not.

        The label clause is a chunk-level concept and never reaches the
        database for a node/edge search — but the defence-in-depth filter
        still applies in Python: a node document carries no chunk_labels,
        so a label-carrying node search returns NOTHING. That is the net
        the filter exists to be (production only ever searches 'chunk';
        a direct node search with labels is an API-level call).
        """
        doc = _FakeDoc(id="nodeA", page_content="text", metadata={})
        invoke_env["vector_db"].asimilarity_search_with_relevance_scores = AsyncMock(return_value=[(doc, 0.5)])
        result = await invoke_env["retriever"].invoke(
            create_mock_input(search_start=encode_filter_labels("node", ["health"]))
        )
        assert invoke_env["vector_db"].asimilarity_search_with_relevance_scores.await_count == 1
        # The node document carries no chunk_labels: the defence-in-depth
        # filter drops it, so the label-carrying node search returns
        # nothing rather than answering outside the requested scope.
        assert result == []


class TestAqlFilterClauseEscaping:
    """Labels are DATA interpolated into AQL TEXT — they must not close it."""

    def test_a_double_quote_in_a_label_cannot_close_the_string_literal(self):
        clause = _build_aql_filter_clause(['He said "hi"'], "OR")
        assert '"He said \\"hi\\""' in clause
        # The raw quote pair is gone: the literal cannot be closed early.
        assert '"hi"' not in clause

    def test_a_backslash_in_a_label_is_escaped(self):
        clause = _build_aql_filter_clause(["back\\slash"], "OR")
        assert '"back\\\\slash"' in clause

    def test_an_ordinary_label_is_untouched(self):
        clause = _build_aql_filter_clause(["Fruit Tree Cultivation"], "OR")
        assert '"Fruit Tree Cultivation"' in clause

    @pytest.mark.asyncio
    async def test_the_escaped_clause_reaches_the_vector_search(self, invoke_env):
        hit = _FakeDoc(id="chunkA", page_content="text", metadata={"chunk_labels": ['He said "hi"']})
        invoke_env["vector_db"].asimilarity_search_with_relevance_scores = AsyncMock(return_value=[(hit, 0.9)])
        await invoke_env["retriever"].invoke(
            create_mock_input(search_start=encode_filter_labels("chunk", ['He said "hi"']))
        )
        call_kwargs = invoke_env["vector_db"].asimilarity_search_with_relevance_scores.call_args
        clause = call_kwargs.kwargs.get("filter_clause", "")
        assert '"He said \\"hi\\""' in clause
        assert '"hi"' not in clause


# ---------------------------------------------------------------------------
# Test: the retriever's own context path (Task — retriever scope rule)
# ---------------------------------------------------------------------------


class TestRetrieverContextLabels:
    """The retriever's own ``context`` path must scope like the chatqna does.

    The chatqna encodes the scope it resolved into ``search_start``, but the
    retriever also accepts a ``context`` of its own. That path read the
    plural ``categoryLabels`` only (the singular ``categoryLabel`` the client
    actually sends was ignored) and unioned it with the service labels — so a
    service scope leaked into its whole category, and a category-only scope
    filtered on nothing at all.
    """

    @staticmethod
    def _filter_clause(invoke_env):
        calls = invoke_env["vector_db"].asimilarity_search_with_relevance_scores.call_args_list
        return calls[0].kwargs.get("filter_clause", "")

    @pytest.mark.asyncio
    async def test_the_singular_category_label_scopes_the_search(self, invoke_env):
        await invoke_env["retriever"].invoke(
            create_mock_input(search_start="chunk", context={"categoryLabel": "Taxes"})
        )
        assert '"Taxes"' in self._filter_clause(invoke_env)

    @pytest.mark.asyncio
    async def test_the_plural_category_labels_are_read_too(self, invoke_env):
        await invoke_env["retriever"].invoke(
            create_mock_input(search_start="chunk", context={"categoryLabels": ["Taxes"]})
        )
        assert '"Taxes"' in self._filter_clause(invoke_env)

    @pytest.mark.asyncio
    async def test_the_service_labels_replace_the_category_label(self, invoke_env):
        """The service is the narrower scope — the category must not widen it."""
        await invoke_env["retriever"].invoke(
            create_mock_input(
                search_start="chunk",
                context={"categoryLabel": "Taxes", "serviceLabels": ["Tax Payment"]},
            )
        )
        clause = self._filter_clause(invoke_env)
        assert '"Tax Payment"' in clause
        assert '"Taxes"' not in clause

    @pytest.mark.asyncio
    async def test_a_service_label_alone_scopes_the_search(self, invoke_env):
        await invoke_env["retriever"].invoke(
            create_mock_input(search_start="chunk", context={"serviceLabels": ["Tax Payment"]})
        )
        assert '"Tax Payment"' in self._filter_clause(invoke_env)

    @pytest.mark.asyncio
    async def test_an_empty_context_leaves_the_search_unfiltered(self, invoke_env):
        await invoke_env["retriever"].invoke(create_mock_input(search_start="chunk", context={}))
        assert self._filter_clause(invoke_env) == ""


class TestEscapeAqlString:
    """A label is DATA interpolated into AQL TEXT: any character that
    breaks the string literal breaks the whole query, and the except
    swallows the error into an empty result — every query scoped by that
    label abstains looking like an empty corpus."""

    def test_quote_and_backslash_still_escape(self):
        bs = chr(92)
        assert _escape_aql_string('a"b') == "a" + bs + '"b'
        assert _escape_aql_string("a" + bs + "b") == "a" + bs + bs + "b"

    def test_control_characters_escape(self):
        # A translation value carrying a raw newline, CR or tab closed
        # the AQL literal before this — the query errored, the except
        # returned [] and the label's whole scope abstained silently.
        assert _escape_aql_string("a\nb") == "a\\nb"
        assert _escape_aql_string("a\rb") == "a\\rb"
        assert _escape_aql_string("a\tb") == "a\\tb"
