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
``ARANGO_URL`` / ``ARANGO_USERNAME`` / ``ARANGO_PASSWORD``; the user is
the least-privilege read-only one the migrate tier provisions (#2457), and
the startup assertion refuses a credential that can write schema.
"""

import logging
from dataclasses import dataclass, field

from arango import ArangoClient

from retrieval_service.adapters.arangodb.arango_corpus import ArangoCorpusAdapter
from retrieval_service.adapters.okf.okf_identity import OkfIdentityAdapter
from retrieval_service.adapters.tei.tei_embedding import TeiEmbeddingAdapter
from retrieval_service.adapters.tei.tei_reranking import TeiRerankingAdapter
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

    corpus: CorpusReader
    embedder: EmbeddingSource | None
    reranker: RerankingSource | None
    arango: ArangoConfig
    hybrid: HybridConfig
    reranking: RerankingConfig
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
) -> Assembly:
    """Assemble the adapters from loaded config.

    A miss (the corpus credential, an endpoint, the identity join) stays an
    explicit None or an entry in ``missing`` — the surface answers 503
    naming it; nothing here raises for an absent knob.
    """
    missing: list[str] = []
    db = None
    if arango.password:
        try:
            client = ArangoClient(hosts=arango.url)
            db = client.db(name=arango.database, username=arango.username, password=arango.password, verify=True)
            # The corpus credential must be read-only (ADR agentic-018 T15,
            # #2457): a DDL-capable one is a readiness refusal, named - never
            # a silently-privileged serving path.
            ArangoCorpusAdapter.assert_read_only(db)
        except Exception as e:
            # The connection failure is a readiness fact, not a boot crash:
            # the pod stays up and /ready names the corpus leg.
            logger.error(f"ArangoDB connection failed: {e}")
            db = None
            if isinstance(e, ValueError):
                # The read-only assertion's own refusal, already named.
                missing.append(str(e))
            elif getattr(e, "http_code", None) in (401, 403):
                # A refused CREDENTIAL, not an unreachable database: an
                # operator sent to the network would debug the wrong thing.
                missing.append(
                    f"ARANGO credential refused (HTTP {e.http_code}: check ARANGO_USERNAME/ARANGO_PASSWORD) ({e})"
                )
            else:
                missing.append(f"ARANGO connection ({e})")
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
        corpus=corpus,
        embedder=embedder,
        reranker=reranker,
        arango=arango,
        hybrid=hybrid,
        reranking=reranking,
        db=db,
        missing=missing,
    )
