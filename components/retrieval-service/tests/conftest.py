# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Shared fixtures for the retrieval-service suite.

Config classes read ``os.environ`` at ``load()``; every test that exercises
env-dependent loading passes an explicit mapping (never monkeypatched
process env), so tests cannot leak knobs into each other.
"""

import pytest

from retrieval_service.config import (
    AdaptiveConfig,
    ArangoConfig,
    EmbeddingConfig,
    HybridConfig,
    IdentityConfig,
    ModelEndpointConfig,
    RerankingConfig,
)


@pytest.fixture
def arango_config() -> ArangoConfig:
    return ArangoConfig.load(
        {
            "ARANGO_URL": "http://arango.test:8529",
            "ARANGO_USERNAME": "retrieval-service",
            "ARANGO_PASSWORD": "pw",
            "ARANGO_DB": "genie-ai",
        }
    )


@pytest.fixture
def hybrid_config() -> HybridConfig:
    return HybridConfig.load({})


@pytest.fixture
def reranking_config() -> RerankingConfig:
    return RerankingConfig.load({})


@pytest.fixture
def adaptive_config() -> AdaptiveConfig:
    return AdaptiveConfig.load({})


@pytest.fixture
def embedding_config() -> EmbeddingConfig:
    return EmbeddingConfig.load({})


@pytest.fixture
def endpoint_config() -> ModelEndpointConfig:
    return ModelEndpointConfig.load(
        {
            "TEI_EMBEDDING_ENDPOINT": "http://tei.test/embed",
            "TEI_RERANKING_ENDPOINT": "http://tei-reranker.test",
        }
    )


@pytest.fixture
def identity_config() -> IdentityConfig:
    cfg = IdentityConfig.load(
        {
            "OKF_IDENTITY_JOIN_URL": "http://okf.test/api/okf/concepts/resolve-repos",
            "OKF_IDENTITY_CLIENT_ID": "retrieval-service",
            "OKF_IDENTITY_CLIENT_SECRET": "secret",
            "OKF_KEYCLOAK_TOKEN_URL": "http://keycloak.test/token",
        }
    )
    assert cfg is not None
    return cfg


def resolved_identity(concept_id, repo_id, bundle_version=None):
    """The shared ResolvedIdentity builder the adapter tests use."""
    from retrieval_service.ports import ResolvedIdentity

    return ResolvedIdentity(concept_id=concept_id, repo_id=repo_id, bundle_version=bundle_version)
