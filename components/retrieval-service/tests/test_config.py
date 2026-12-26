# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The env-knob surface: same names, same defaults, same refusals as the legacy
retriever reads. A deployment that tunes the legacy path tunes this service
identically; a value outside the ported surface is a load-time refusal naming
the knob."""

import pytest

from retrieval_service.config import (
    ArangoConfig,
    EmbeddingConfig,
    HybridConfig,
    IdentityConfig,
    ModelEndpointConfig,
    RerankingConfig,
)


def test_defaults_match_the_legacy_retriever():
    cfg = ArangoConfig.load({})
    assert cfg.url == "http://localhost:8529"
    assert cfg.username == "root"
    assert cfg.password is None
    assert cfg.database == "genie-ai"
    assert cfg.search_mode == "vector"
    assert cfg.search_start == "chunk"
    assert cfg.distance_strategy == "COSINE"
    assert cfg.use_approx_search is False
    assert cfg.filter_strategy == "OR"
    # The request's own defaults, when the caller omits them (the agent
    # omits both: the pool size and the threshold are this deployment's).
    assert cfg.k == 20
    assert cfg.score_threshold == 0.2


def test_k_and_score_threshold_are_the_deployment_s_knobs():
    cfg = ArangoConfig.load({"RETRIEVER_ARANGO_K": "5", "RETRIEVER_ARANGO_SCORE_THRESHOLD": "0.5"})
    assert cfg.k == 5
    assert cfg.score_threshold == 0.5


def test_hybrid_defaults_match_the_legacy_retriever():
    cfg = HybridConfig.load({})
    assert cfg.enabled is True
    assert cfg.rrf_k == 60
    assert cfg.bm25_candidates == 50
    assert cfg.dense_weight == 1.0
    assert cfg.lexical_weight == 1.0
    assert cfg.bm25_analyzer == "text_en"


def test_reranking_defaults_match_the_record():
    cfg = RerankingConfig.load({})
    assert cfg.strategy == "slice"
    assert cfg.threshold == 0.75
    assert cfg.top_n == 3
    assert cfg.rerank_timeout_seconds == 300.0
    assert cfg.connect_timeout_seconds == 30.0


def test_embedding_budget_defaults():
    cfg = EmbeddingConfig.load({})
    assert cfg.embed_timeout_seconds == 600.0
    assert cfg.connect_timeout_seconds == 30.0


def test_invalid_filter_strategy_refuses_at_load_naming_the_knob():
    with pytest.raises(ValueError, match="RETRIEVER_ARANGO_FILTER_STRATEGY"):
        ArangoConfig.load({"RETRIEVER_ARANGO_FILTER_STRATEGY": "XOR"})


def test_traversal_search_start_refused_naming_the_knob():
    # node/edge are the graph traversal's modes; the service does not carry them.
    with pytest.raises(ValueError, match="RETRIEVER_ARANGO_SEARCH_START"):
        ArangoConfig.load({"RETRIEVER_ARANGO_SEARCH_START": "node"})


def test_non_vector_search_mode_refused_naming_the_knob():
    with pytest.raises(ValueError, match="RETRIEVER_ARANGO_SEARCH_MODE"):
        ArangoConfig.load({"RETRIEVER_ARANGO_SEARCH_MODE": "mmr"})


def test_unknown_distance_strategy_refused_naming_the_knob():
    with pytest.raises(ValueError, match="RETRIEVER_ARANGO_DISTANCE_STRATEGY"):
        ArangoConfig.load({"RETRIEVER_ARANGO_DISTANCE_STRATEGY": "DOT"})


def test_filter_strategy_is_normalized_to_uppercase():
    assert ArangoConfig.load({"RETRIEVER_ARANGO_FILTER_STRATEGY": "and"}).filter_strategy == "AND"


def test_approx_flip_is_read_but_marked_unserved():
    # The knob is read so the refusal at request time can name it; the flip
    # itself is gated on a measured recall delta (ADR agentic-018 T16).
    assert ArangoConfig.load({"RETRIEVER_ARANGO_USE_APPROX_SEARCH": "true"}).use_approx_search is True


def test_reranking_unknown_strategy_falls_back_to_slice_with_warning():
    cfg = RerankingConfig.load({"RERANKING_STRATEGY": "bogus"})
    warnings = []
    assert cfg.resolve_strategy(None, log=_Recorder(warnings)) == "slice"
    assert any("Falling back to slice" in w for w in warnings)


def test_reranking_requested_valid_strategy_wins_over_default():
    cfg = RerankingConfig.load({"RERANKING_STRATEGY": "slice"})
    assert cfg.resolve_strategy("adaptive") == "adaptive"


def test_reranking_requested_unknown_strategy_warns_and_uses_default():
    cfg = RerankingConfig.load({"RERANKING_STRATEGY": "threshold"})
    warnings = []
    assert cfg.resolve_strategy("median", log=_Recorder(warnings)) == "threshold"
    assert any("Defaulting to threshold" in w for w in warnings)


def test_identity_config_none_when_any_leg_missing():
    assert IdentityConfig.load({}) is None
    assert (
        IdentityConfig.load(
            {
                "OKF_IDENTITY_JOIN_URL": "http://okf.test/resolve",
                "OKF_IDENTITY_CLIENT_ID": "retrieval-service",
                # secret and token_url missing
            }
        )
        is None
    )


def test_identity_config_complete_quadruple_loads():
    cfg = IdentityConfig.load(
        {
            "OKF_IDENTITY_JOIN_URL": "http://okf.test/resolve ",
            "OKF_IDENTITY_CLIENT_ID": "retrieval-service",
            "OKF_IDENTITY_CLIENT_SECRET": "s",
            "OKF_KEYCLOAK_TOKEN_URL": "http://kc.test/token",
        }
    )
    assert cfg is not None
    assert cfg.url == "http://okf.test/resolve"


def test_endpoint_config_tls_and_bearer():
    cfg = ModelEndpointConfig.load(
        {
            "TEI_EMBEDDING_ENDPOINT": "http://tei.test/embed",
            "TEI_RERANKING_ENDPOINT": "http://tei-reranker.test",
            "MODEL_SSL_SKIP_VERIFY": "1",
            "VLLM_API_KEY": "gw-key",
        }
    )
    assert cfg.tls_verify is False
    assert cfg.bearer == "gw-key"
    assert ModelEndpointConfig.load({}).tls_verify is True
    assert ModelEndpointConfig.load({}).bearer == ""
    # Transitional chart spelling until #3144; the new name wins when set.
    assert ModelEndpointConfig.load({"OPEA_SSL_SKIP_VERIFY": "1"}).tls_verify is False
    assert ModelEndpointConfig.load({"MODEL_SSL_SKIP_VERIFY": "0", "OPEA_SSL_SKIP_VERIFY": "1"}).tls_verify is True


class _Recorder:
    """Minimal logging.Logger stand-in that records warning calls."""

    def __init__(self, sink):
        self._sink = sink

    def warning(self, message, *args, **kwargs):
        self._sink.append(message)
