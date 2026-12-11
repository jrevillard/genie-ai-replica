# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The env-knob surface that remains with the agent after the corpus split.

The agent's own store (``ArangoConfig``), the model endpoint's shared
transport knobs (``ModelEndpointConfig``) and the retrieval-service client
(``RetrievalServiceConfig``). The ``RETRIEVER_*`` / ``RERANKING_*`` family
the recorded query path lists is retrieval-service's deployment
configuration now (ADR agentic-018 T5): the service owns the corpus
credential and the tuning, and the parity manifest pins the family there.

Two knobs the family carried are read and deliberately unused, because that
is what the record says about them - they travel with the family to the
service: ``RETRIEVER_ARANGO_DISTANCE_THRESHOLD`` (forwarded on the deployed
stack but read by nobody) and ``RETRIEVER_ARANGO_FETCH_K`` (consulted only by
the ``mmr`` search mode, which the deployed search mode never selects).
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
    """The agent's OWN run store (ADR-017 D2): connection, credential, database.

    The corpus reads no longer happen here - they go through
    retrieval-service (``AGENT_RETRIEVAL_SERVICE_URL``), which owns the
    corpus credential and the ``RETRIEVER_*`` knob family. ``graph_name`` is
    not a corpus read: the executor's legacy-corpus rule compares it against
    the authorized set, and the memory scope filters on it.
    """

    url: str
    username: str
    password: str | None
    database: str
    graph_name: str
    okf_identity_enabled: bool

    @classmethod
    def load(cls, env=None) -> "ArangoConfig":
        """Read the store's knobs from the environment.

        ``env`` defaults to ``os.environ``; tests pass a mapping.
        """
        source = os.environ if env is None else env
        return cls(
            url=str(source.get("ARANGO_URL", "http://localhost:8529")),
            username=str(source.get("ARANGO_USERNAME", "root")),
            password=source.get("ARANGO_PASSWORD"),
            database=str(source.get("ARANGO_DB", "genie-ai")),
            graph_name=str(source.get("ARANGO_GRAPH_NAME", "GRAPH")),
            # The deployment's OKF posture - ``OKF_ENABLED``, the same
            # variable the backend, the frontend and the OKF tier read.
            # The scope resolver's mode and the concept read's posture
            # derive from it.
            okf_identity_enabled=str(source.get("OKF_ENABLED", "0")).strip() == "1",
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
