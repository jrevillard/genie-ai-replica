# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Host infrastructure: the port assembly.

Builds the adapters from the deployment's configuration and binds them to
the surface. The config layer's refusals fire at import (the pod
crash-loops); the assembly layer reports WHAT is unresolved so readiness can
name every missing knob — the run surface reads nothing before the assembly
resolves.

The corpus credential is a deployment service credential of its own
(ADR agentic-017 D12): the env surface is the fleet's standard
``ARANGO_URL`` / ``ARANGO_USERNAME`` / ``ARANGO_PASSWORD``; the
least-privilege per-service user is slice #2457's.
"""

import logging
from dataclasses import dataclass, field

from arango import ArangoClient

from retrieval_service.adapters.arango_corpus import ArangoCorpusAdapter
from retrieval_service.adapters.okf_identity import OkfIdentityAdapter
from retrieval_service.adapters.tei_embedding import TeiEmbeddingAdapter
from retrieval_service.adapters.tei_reranking import TeiRerankingAdapter
from retrieval_service.config import (
    AdaptiveConfig,
    ArangoConfig,
    EmbeddingConfig,
    HybridConfig,
    IdentityConfig,
    ModelEndpointConfig,
    RerankingConfig,
)
from retrieval_service.ports import CorpusReader, EmbeddingSource, RerankingSource

logger = logging.getLogger(__name__)


@dataclass
class Assembly:
    """The assembled ports plus the readiness facts the surface reports."""

    arango: ArangoConfig
    hybrid: HybridConfig
    reranking: RerankingConfig
    adaptive: AdaptiveConfig
    embedding: EmbeddingConfig
    endpoints: ModelEndpointConfig
    identity: IdentityConfig | None
    corpus: CorpusReader
    embedder: EmbeddingSource | None
    reranker: RerankingSource | None
    db: object = None
    missing: list[str] = field(default_factory=list)

    def unmet_readiness(self) -> list[str]:
        """Every knob the surface still cannot answer without.

        ``/ready`` fails until the list is empty — the R5 posture: the
        readiness probe is the deployment's own admission gate, and a
        service that answers retrieval without an embedder or a corpus
        credential is not ready, not degraded.
        """
        missing = list(self.missing)
        if self.db is None:
            missing.append("ARANGO connection (check ARANGO_URL/ARANGO_USERNAME/ARANGO_PASSWORD)")
        if self.embedder is None:
            missing.append("TEI_EMBEDDING_ENDPOINT")
        return missing


def build_assembly(
    arango: ArangoConfig,
    hybrid: HybridConfig,
    reranking: RerankingConfig,
    adaptive: AdaptiveConfig,
    embedding: EmbeddingConfig,
    endpoints: ModelEndpointConfig,
    identity: IdentityConfig | None,
    connect_db: bool = True,
) -> Assembly:
    """Assemble the adapters from loaded config.

    ``connect_db=False`` is the assembly-before-credential path the
    readiness surface uses to name the missing corpus credential without
    crashing; every other miss (endpoints, identity) stays an explicit
    None the surface answers 503 with.
    """
    missing: list[str] = []
    db = None
    if connect_db and arango.password:
        try:
            client = ArangoClient(hosts=arango.url)
            db = client.db(name=arango.database, username=arango.username, password=arango.password, verify=True)
        except Exception as e:
            # The connection failure is a readiness fact, not a boot crash:
            # the pod stays up and /ready names the corpus leg.
            logger.error(f"ArangoDB connection failed: {e}")
            db = None
    if not arango.password:
        missing.append("ARANGO_PASSWORD")

    identity_adapter = None
    if identity is not None:
        identity_adapter = OkfIdentityAdapter(
            url=identity.url,
            client_id=identity.client_id,
            client_secret=identity.client_secret,
            token_url=identity.token_url,
        )
    corpus = ArangoCorpusAdapter(
        db,
        distance_strategy=arango.distance_strategy,
        analyzer=hybrid.bm25_analyzer,
        identity=identity_adapter,
        use_approx_search=arango.use_approx_search,
    )
    embedder = None
    if endpoints.tei_embedding_endpoint:
        embedder = TeiEmbeddingAdapter(
            endpoint=endpoints.tei_embedding_endpoint,
            connect_timeout_seconds=embedding.connect_timeout_seconds,
            total_timeout_seconds=embedding.embed_timeout_seconds,
            tls_verify=endpoints.tls_verify,
            bearer=endpoints.bearer,
        )
    reranker = None
    if endpoints.tei_reranking_endpoint:
        reranker = TeiRerankingAdapter(
            endpoint=endpoints.tei_reranking_endpoint,
            config=reranking,
            adaptive_config=adaptive,
            tls_verify=endpoints.tls_verify,
            bearer=endpoints.bearer,
        )
    return Assembly(
        arango=arango,
        hybrid=hybrid,
        reranking=reranking,
        adaptive=adaptive,
        embedding=embedding,
        endpoints=endpoints,
        identity=identity,
        corpus=corpus,
        embedder=embedder,
        reranker=reranker,
        db=db,
        missing=missing,
    )
