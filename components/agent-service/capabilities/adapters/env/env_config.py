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
    """The model-transport TLS convention, as the venue serves it.

    ``tls_verify`` reads the venue's own TLS convention
    (``MODEL_SSL_SKIP_VERIFY=1`` - the knob every other client of the
    self-signed GPU gateway honors; the retired chart spelling
    ``OPEA_SSL_SKIP_VERIFY`` is honored as dead-name tolerance for stale
    env files — nothing delivers the old name anymore since #3144); the
    verifying default stays the default.
    The endpoints and the bearer this class used to carry belong to the
    services that call the models now (retrieval-service for the corpus
    models, the agent's own ``VllmModelConfig`` for generation).
    """

    tls_verify: bool = True

    @classmethod
    def load(cls, env=None) -> "ModelEndpointConfig":
        source = os.environ if env is None else env
        # OPEA_SSL_SKIP_VERIFY: the chart's retired spelling (#3144 delivered
        # only MODEL_SSL_SKIP_VERIFY) — dead-name tolerance for stale env files.
        ssl_skip = str(source.get("MODEL_SSL_SKIP_VERIFY", ""))
        if not ssl_skip:
            ssl_skip = str(source.get("OPEA_SSL_SKIP_VERIFY", ""))
        return cls(tls_verify=ssl_skip != "1")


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
