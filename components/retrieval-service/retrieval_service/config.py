# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The frozen env-knob surface of the retrieval service.

Every ``RETRIEVER_*`` / ``RERANKING_*`` / ``TEI_*`` / ``ARANGO_*`` /
``OKF_IDENTITY_*`` knob the ported stages read is read here under the SAME
name with the SAME code default the legacy retriever reads
(``genie-ai-overlay/retriever/config.py``, and the recorded port of the
agent lane, ``components/agent-service/capabilities/adapters/env_config.py``).
The values recorded as deployed are the ones the record measured; the values
recorded as code defaults apply when the env does not set the knob.

Configuration errors fail closed at load, exactly as the deployed retriever
crashes at import for the same class of error: an invalid
``RETRIEVER_ARANGO_FILTER_STRATEGY`` raises ``ValueError`` at import — the
pod crash-loops and its readiness never goes green, never a request-time
400.

Stages the service does NOT carry are NOT read here: the graph traversal,
the multi-graph fan-out governance, the query-affinity routing and the
summarizer stay the legacy retriever's machinery (their knobs are the
legacy lane's own until the retirement, ADR agentic-018 R3).

Two knobs are read and refused rather than served:

* ``RETRIEVER_ARANGO_USE_APPROX_SEARCH=true`` — the approximate-search flip
  is gated on a measured recall delta (ADR agentic-018 T16, slice #2459);
  until that measurement lands, the exact scan is the only served mode and
  the service refuses the un-measured flip at request time, naming the knob.
"""

import os
from dataclasses import dataclass

# The deployment surfaces the port defines behavior for. A value outside
# them is a configuration error at load, not a request-time fallback.
SEARCH_MODE = "vector"
SEARCH_START = "chunk"
DISTANCE_STRATEGIES = ("COSINE", "EUCLIDEAN_DISTANCE")
FILTER_STRATEGIES = ("AND", "OR")
# The reranking strategies the record defines.
STRATEGIES = ("slice", "threshold", "slice_threshold", "knee_threshold", "adaptive")

# Deployment default for the per-request ``fetch_k`` (the legacy
# retriever's constant; the k default of a request that names none).
DEFAULT_RETRIEVER_FETCH_K = 20

# How long a confirmed-good BM25 view link spec is trusted before the
# availability check re-reads the properties (the legacy retriever's
# #2420 discipline): drift landing AFTER a graph was cached good must
# surface within one TTL, not silently until a restart.
BM25_VIEW_SPEC_RECHECK_TTL_S = 60

# The okf-server batch identity endpoint caps a batch at 500 pairs (the
# concept-tree clamp's ceiling); a larger set is sliced client-side.
IDENTITY_BATCH_MAX_PAIRS = 500


def get_boolean_env_var(var_name: str, default_value: bool = False) -> bool:
    """Read a boolean env var under the legacy retriever's spelling rules."""
    true_values = {"true", "1", "t", "y", "yes"}
    false_values = {"false", "0", "f", "n", "no"}
    value = os.getenv(var_name, "").lower()
    if value in true_values:
        return True
    if value in false_values:
        return False
    return default_value


@dataclass(frozen=True)
class ArangoConfig:
    """The ArangoDB connection and retrieval knobs, as the legacy retriever reads them.

    ONE database: the corpus. The service holds a deployment service
    credential scoped to the whole serving set (ADR agentic-017 D12) — never
    a caller token. The least-privilege per-service user is slice #2457's;
    until it lands, the deployment wires the corpus credential it has.
    """

    url: str
    username: str
    password: str | None
    database: str
    graph_name: str
    search_mode: str
    search_start: str
    distance_strategy: str
    use_approx_search: bool
    num_centroids: int
    filter_strategy: str

    @classmethod
    def load(cls, env=None) -> "ArangoConfig":
        source = os.environ if env is None else env
        search_mode = str(source.get("RETRIEVER_ARANGO_SEARCH_MODE", SEARCH_MODE))
        if search_mode != SEARCH_MODE:
            raise ValueError(
                f"RETRIEVER_ARANGO_SEARCH_MODE must be {SEARCH_MODE!r} (the mode the port "
                f"defines behavior for), got {search_mode!r}. The service serves the exact-scan "
                "relevance-score search; the mmr mode is the legacy lane's own."
            )
        search_start = str(source.get("RETRIEVER_ARANGO_SEARCH_START", SEARCH_START))
        if search_start != SEARCH_START:
            raise ValueError(
                f"RETRIEVER_ARANGO_SEARCH_START must be {SEARCH_START!r} (the mode the port "
                f"defines behavior for), got {search_start!r}. The node/edge modes are the graph "
                "traversal's, which this service does not carry."
            )
        distance_strategy = str(source.get("RETRIEVER_ARANGO_DISTANCE_STRATEGY", "COSINE")).strip().upper()
        if distance_strategy not in DISTANCE_STRATEGIES:
            raise ValueError(
                f"RETRIEVER_ARANGO_DISTANCE_STRATEGY must be one of {', '.join(DISTANCE_STRATEGIES)}, "
                f"got {distance_strategy!r}"
            )
        filter_strategy = str(source.get("RETRIEVER_ARANGO_FILTER_STRATEGY", "OR")).strip().upper()
        if filter_strategy not in FILTER_STRATEGIES:
            raise ValueError(
                f"RETRIEVER_ARANGO_FILTER_STRATEGY must be one of {', '.join(FILTER_STRATEGIES)}, "
                f"got {filter_strategy!r}"
            )
        return cls(
            url=str(source.get("ARANGO_URL", "http://localhost:8529")),
            username=str(source.get("ARANGO_USERNAME", "root")),
            password=source.get("ARANGO_PASSWORD"),
            database=str(source.get("ARANGO_DB", "genie-ai")),
            graph_name=str(source.get("ARANGO_GRAPH_NAME", "GRAPH")),
            search_mode=search_mode,
            search_start=search_start,
            distance_strategy=distance_strategy,
            # The knob is READ so the deployment's spelling reaches the
            # refusal: a flip attempt is answered with the T16 rationale
            # instead of an unknown-knob error.
            use_approx_search=str(source.get("RETRIEVER_ARANGO_USE_APPROX_SEARCH", "false")).lower() == "true",
            num_centroids=int(source.get("RETRIEVER_ARANGO_NUM_CENTROIDS", 1)),
            filter_strategy=filter_strategy,
        )


@dataclass(frozen=True)
class HybridConfig:
    """The BM25 + RRF lexical channel, as the legacy retriever reads it."""

    enabled: bool
    rrf_k: int
    bm25_candidates: int
    dense_weight: float
    lexical_weight: float
    bm25_analyzer: str

    @classmethod
    def load(cls, env=None) -> "HybridConfig":
        source = os.environ if env is None else env
        return cls(
            enabled=str(source.get("RETRIEVER_HYBRID_RETRIEVAL_ENABLED", "true")).lower() == "true",
            rrf_k=int(source.get("RETRIEVER_HYBRID_RRF_K", "60")),
            bm25_candidates=int(source.get("RETRIEVER_HYBRID_BM25_CANDIDATES", "50")),
            dense_weight=float(source.get("RETRIEVER_HYBRID_DENSE_WEIGHT", "1.0")),
            lexical_weight=float(source.get("RETRIEVER_HYBRID_LEXICAL_WEIGHT", "1.0")),
            bm25_analyzer=str(source.get("RETRIEVER_HYBRID_BM25_ANALYZER", "text_en")),
        )


@dataclass(frozen=True)
class RerankingConfig:
    """The reranking and evidence-selection knobs, as the record measures them.

    An invalid ``RERANKING_STRATEGY`` is NOT a boot error: the deployed
    resolver falls back to ``slice`` with a warning at request time, and this
    port reproduces that (``resolve_strategy``).
    """

    strategy: str
    threshold: float
    top_n: int
    calibration: str
    temperature: float
    rerank_timeout_seconds: float
    connect_timeout_seconds: float

    @classmethod
    def load(cls, env=None) -> "RerankingConfig":
        source = os.environ if env is None else env
        return cls(
            strategy=str(source.get("RERANKING_STRATEGY", "slice")),
            threshold=float(source.get("RERANKING_THRESHOLD", 0.75)),
            top_n=int(source.get("RERANKER_TOP_N", 3)),
            calibration=str(source.get("RERANKER_SCORE_CALIBRATION", "none")).strip().lower(),
            temperature=float(source.get("RERANKER_SCORE_TEMPERATURE", "1.0") or "1.0"),
            # The shared model HTTP policy the deployed reranker reads
            # (the legacy core/model_http_policy.py): the rerank budget is
            # 300 s total, the connect timeout 30 s, no retry.
            rerank_timeout_seconds=float(source.get("MODEL_RERANK_TIMEOUT_SECONDS", 300.0)),
            connect_timeout_seconds=float(source.get("MODEL_CONNECT_TIMEOUT_SECONDS", 30.0)),
        )

    def resolve_strategy(self, requested: str | None, log=None) -> str:
        """Return the strategy that will actually run, given the request's value.

        Ported from the deployed ``resolve_reranking_strategy``: an unknown or
        empty name resolves to the deployment default; an invalid default
        falls back to ``slice`` with a warning — what the log reports is what
        the code below it does.
        """
        resolved_default = self.strategy or "slice"
        if resolved_default not in STRATEGIES:
            if log is not None:
                log.warning(f"RERANKING_STRATEGY={resolved_default!r} is not a known strategy. Falling back to slice.")
            resolved_default = "slice"
        if requested and requested in STRATEGIES:
            return requested
        if requested and log is not None:
            log.warning(f"Unknown strategy {requested[:64]!r}. Defaulting to {resolved_default}.")
        return resolved_default


@dataclass(frozen=True)
class AdaptiveConfig:
    """The adaptive selection's utility-cost knobs — the recorded code defaults."""

    novelty_sigmoid_a: float
    novelty_sigmoid_b: float
    context_decay_factor: float
    min_value_threshold: float

    @classmethod
    def load(cls, env=None) -> "AdaptiveConfig":
        source = os.environ if env is None else env
        return cls(
            novelty_sigmoid_a=float(source.get("NOVELTY_SIGMOID_A", 20.0)),
            novelty_sigmoid_b=float(source.get("NOVELTY_SIGMOID_B", 0.25)),
            context_decay_factor=float(source.get("CONTEXT_DECAY_FACTOR", 0.0025)),
            min_value_threshold=float(source.get("MIN_VALUE_THRESHOLD", -1.0)),
        )


@dataclass(frozen=True)
class EmbeddingConfig:
    """The embedding call's own budget, under the knob names the deployed
    embed clients read: 600 s total for the TEI embed call, the shared 30 s
    connect timeout."""

    embed_timeout_seconds: float
    connect_timeout_seconds: float

    @classmethod
    def load(cls, env=None) -> "EmbeddingConfig":
        source = os.environ if env is None else env
        return cls(
            embed_timeout_seconds=float(source.get("MODEL_HUB_EMBED_TIMEOUT_SECONDS", 600.0)),
            connect_timeout_seconds=float(source.get("MODEL_CONNECT_TIMEOUT_SECONDS", 30.0)),
        )


@dataclass(frozen=True)
class ModelEndpointConfig:
    """The model-service endpoints the adapters call directly, as the record serves them.

    ``TEI_EMBEDDING_ENDPOINT`` is the full embed URL the deployment already
    serves (the recorded value ends in ``/embed``). ``TEI_RERANKING_ENDPOINT``
    is the reranker's TEI base URL — the ``/rerank`` call appends the path.
    ``tls_verify`` reads the venue's own TLS convention
    (``OPEA_SSL_SKIP_VERIFY=1`` — the knob every other client of the
    self-signed GPU gateway honors); the verifying default stays the default.
    """

    tei_embedding_endpoint: str
    tei_reranking_endpoint: str
    tls_verify: bool = True
    bearer: str = ""

    @classmethod
    def load(cls, env=None) -> "ModelEndpointConfig":
        source = os.environ if env is None else env
        return cls(
            tei_embedding_endpoint=str(source.get("TEI_EMBEDDING_ENDPOINT", "")),
            tei_reranking_endpoint=str(source.get("TEI_RERANKING_ENDPOINT", "")),
            tls_verify=str(source.get("OPEA_SSL_SKIP_VERIFY", "")) != "1",
            # The TEI gateway's bearer, when the venue auths it (the GPU
            # gateway route answers 401 without it; an internal TEI serving
            # no auth carries no credential and the header stays off).
            bearer=str(source.get("OPENAI_API_KEY") or source.get("VLLM_API_KEY", "")),
        )


@dataclass(frozen=True)
class IdentityConfig:
    """The okf-server batched identity endpoint's service credential.

    The quadruple is operator-provisioned (env); unset means the identity
    enrichment is SKIPPED with one warn — a config state, not a leg failure
    (the legacy retriever's graceful-degradation contract). The credential is
    a client-credentials service account scoped to the whole serving set,
    never a caller token and never user-issuable (ADR agentic-017 D12).
    """

    url: str
    client_id: str
    client_secret: str
    token_url: str

    @classmethod
    def load(cls, env=None) -> "IdentityConfig | None":
        """The configured quadruple, or None when the deployment did not wire it."""
        source = os.environ if env is None else env
        cfg = cls(
            url=str(source.get("OKF_IDENTITY_JOIN_URL", "")).strip(),
            client_id=str(source.get("OKF_IDENTITY_CLIENT_ID", "")).strip(),
            client_secret=str(source.get("OKF_IDENTITY_CLIENT_SECRET", "")).strip(),
            token_url=str(source.get("OKF_KEYCLOAK_TOKEN_URL", "")).strip(),
        )
        if not (cfg.url and cfg.client_id and cfg.client_secret and cfg.token_url):
            return None
        return cfg
