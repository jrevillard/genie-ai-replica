# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The frozen env-knob surface of the search adapters.

Every retrieval / reranking / embedding-budget knob the recorded query-path
contract (``docs/baselines/v02-opea-query-path-contract.md``) lists is read here under
the SAME name with the SAME code default, so a deployment that tunes the
legacy path tunes this port identically. Two recorded embedding knobs are the
exception and live in their own ported module:
``capabilities/embedding_instruction.py`` reads ``TEI_EMBED_MODEL`` and
``EMBEDDING_QUERY_INSTRUCTIONS`` (the embedding-instruction contract's
surface). The values
recorded as deployed are the ones the record measured; the values recorded as
code defaults apply when the env does not set the knob.

Configuration errors fail closed at adapter construction, exactly as the
deployed retriever crashes at import for the same class of error: an invalid
``RETRIEVER_ARANGO_FILTER_STRATEGY`` raises ``ValueError`` when the runtime is
assembled — the agent-service boots, and every run is refused with a 503
naming the knob (never a request-time 400).

Two knobs are read and deliberately unused, because that is what the record
says about them:

* ``RETRIEVER_ARANGO_DISTANCE_THRESHOLD`` — forwarded on the deployed stack
  but read by nobody;
* ``RETRIEVER_ARANGO_FETCH_K`` — consulted only by the ``mmr`` search mode,
  which the deployed search mode (``vector``) never selects.
"""

import os
from dataclasses import dataclass

# The deployment surfaces the record defines behavior for. A value outside
# them is a configuration error at load, not a request-time fallback: the
# record records no behavior for the others.
SEARCH_MODE = "vector"
SEARCH_START = "chunk"
DISTANCE_STRATEGIES = ("COSINE",)
FILTER_STRATEGIES = ("AND", "OR")
# The reranking strategies the record defines.
STRATEGIES = ("slice", "threshold", "slice_threshold", "knee_threshold", "adaptive")


@dataclass(frozen=True)
class ArangoConfig:
    """The ArangoDB connection and retrieval knobs as the record measures them.

    One server, two databases (ADR-017 D2): ``database`` is the agent's OWN
    run store - the home of its credential (ARANGO_DB, ARANGO_USERNAME,
    ARANGO_PASSWORD), provisioned by the deployment's migrate tier;
    ``corpus_database`` is where the corpus adapters READ
    (``CORPUS_ARANGO_DB``) - the deployment's shared database, where this
    credential holds only the named interim grants of slice 5 (slice 11
    revokes them). ``CORPUS_ARANGO_DB`` defaults to ``ARANGO_DB`` so a
    deployment that names one database keeps the single-database posture.
    """

    url: str
    username: str
    password: str | None
    database: str
    corpus_database: str
    graph_name: str
    search_mode: str
    search_start: str
    distance_strategy: str
    use_approx_search: bool
    k: int
    score_threshold: float
    num_centroids: int
    filter_strategy: str
    okf_identity_enabled: bool

    @classmethod
    def load(cls, env=None) -> "ArangoConfig":
        """Read the knobs from the environment and validate the recorded surface.

        ``env`` defaults to ``os.environ``; tests pass a mapping.
        """
        source = os.environ if env is None else env
        search_mode = str(source.get("RETRIEVER_ARANGO_SEARCH_MODE", SEARCH_MODE))
        if search_mode != SEARCH_MODE:
            raise ValueError(
                f"RETRIEVER_ARANGO_SEARCH_MODE must be {SEARCH_MODE!r} (the mode the record "
                f"defines behavior for), got {search_mode!r}. The agent lane already runs "
                "hybrid retrieval by default (while RETRIEVER_HYBRID_RETRIEVAL_ENABLED is on, "
                "which it is by default) - the mode row is the legacy lane's own: leave it at "
                "'vector' and no hybrid recall is lost, or fix the value the deployment sets."
            )
        search_start = str(source.get("RETRIEVER_ARANGO_SEARCH_START", SEARCH_START))
        if search_start != SEARCH_START:
            raise ValueError(
                f"RETRIEVER_ARANGO_SEARCH_START must be {SEARCH_START!r} (the mode the record "
                f"defines behavior for), got {search_start!r}"
            )
        distance_strategy = str(source.get("RETRIEVER_ARANGO_DISTANCE_STRATEGY", "COSINE"))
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
            # Where the corpus adapters read: the deployment's shared
            # database, named on its own so a deployment that separates the
            # agent's store from the corpus says so once. Unset = the same
            # database the credential lives in (the single-database posture
            # the record's env carries).
            corpus_database=str(source.get("CORPUS_ARANGO_DB") or source.get("ARANGO_DB", "genie-ai")),
            graph_name=str(source.get("ARANGO_GRAPH_NAME", "GRAPH")),
            search_mode=search_mode,
            search_start=search_start,
            distance_strategy=distance_strategy,
            use_approx_search=str(source.get("RETRIEVER_ARANGO_USE_APPROX_SEARCH", "false")).lower() == "true",
            # The record's discrepancy table (deployed 20 / code 4) is
            # closed: the code default is the deployed value, so one
            # number governs both lanes and the parity manifest pins it
            # (tests/config-validator/parity-manifest.json).
            k=int(source.get("RETRIEVER_ARANGO_K", 20)),
            score_threshold=float(source.get("RETRIEVER_ARANGO_SCORE_THRESHOLD", 0.2)),
            num_centroids=int(source.get("RETRIEVER_ARANGO_NUM_CENTROIDS", 1)),
            filter_strategy=filter_strategy,
            # The ONE knob here that is NOT a recorded knob: the deployment's
            # OKF posture. The CAP-1 identity join reads the OKF control
            # plane's collection (``okf_concepts_meta``), so it only makes
            # sense on a deployment that RUNS that pillar — and a deployment
            # that does not run it must not pay for the lookup at all (the
            # operator's ruling, 2026-11-26: with the feature off, the
            # agentic RAG works and the retrieval is NOT degraded).
            #
            # It is the deployment's OWN flag — ``OKF_ENABLED``, the same
            # variable the backend, the frontend and the OKF tier read — not
            # a second one. OFF (the default) = the pillar is not deployed:
            # the identity join is not attempted, the chunks are served
            # unattributed and the retrieval keeps its normal outcome.
            okf_identity_enabled=str(source.get("OKF_ENABLED", "0")).strip() == "1",
        )


@dataclass(frozen=True)
class HybridConfig:
    """The BM25 + RRF lexical channel, as the record measures it."""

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
            # (core/model_http_policy.py): the rerank budget is 300 s total,
            # the connect timeout 30 s, and there is no retry.
            rerank_timeout_seconds=float(source.get("MODEL_RERANK_TIMEOUT_SECONDS", 300.0)),
            connect_timeout_seconds=float(source.get("MODEL_CONNECT_TIMEOUT_SECONDS", 30.0)),
        )

    def resolve_strategy(self, requested: str | None, log=None) -> str:
        """Return the strategy that will actually run, given the request's value.

        Ported from the deployed ``resolve_reranking_strategy``: an unknown or
        empty name resolves to the deployment default; an invalid default
        falls back to ``slice`` with a warning — what the span (and here the
        log) reports is what the code below it does.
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
    """The adaptive selection's utility-cost knobs — the recorded code
    defaults, read once at load (the deployed module reads them at import)."""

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
    embed clients read (``core/model_http_policy.py``): 600 s total for the
    TEI embed calls, the shared 30 s connect timeout."""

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
    is the reranker's TEI base URL — the chart templates it for the deployed
    reranker container, and the port reads the same knob for its ``/rerank``
    call. ``tls_verify`` reads the venue's own TLS convention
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
class RetrievalServiceConfig:
    """The retrieval-service the agent reads the corpus behind (ADR agentic-018 T5).

    ``base_url`` has no default: an unset value is refused at assembly, like
    the other base URLs. ``timeout_seconds`` is the per-call HTTP bound - the
    operation budget still bounds the whole operation around it.
    """

    base_url: str
    timeout_seconds: float

    @classmethod
    def load(cls, env=None) -> "RetrievalServiceConfig":
        source = os.environ if env is None else env
        return cls(
            base_url=str(source.get("AGENT_RETRIEVAL_SERVICE_URL", "")).strip(),
            timeout_seconds=float(source.get("AGENT_RETRIEVAL_TIMEOUT_SECONDS", "120")),
        )
