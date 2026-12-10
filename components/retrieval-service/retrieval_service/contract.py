# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The versioned request/response contract of the retrieval service.

ADR agentic-018 T5: ``POST /v1/retrieve`` and ``POST /v1/read``. The result
rows carry the shape ADR agentic-017 D11 preserves: the dense row fields,
the embedding round-trip, the ``file_id`` enrichment and the ``chunk_labels``
projection, plus the CAP-1 identity fields the okf-server batch endpoint
resolves (``repo_id``, ``bundle_version``).

The contract refuses unknown fields (``extra="forbid"``): a body that tries
to carry an identity-shaped field is refused, never compared — the service
derives nothing from the body (P9).
"""

import re

from pydantic import BaseModel, ConfigDict, Field, field_validator

from retrieval_service.config import FILTER_STRATEGIES

# Graph/collection names are interpolated into backticked AQL identifiers —
# only the character set ArangoDB itself accepts may reach that text (the
# legacy retriever's #501 rule).
GRAPH_NAME_PATTERN = re.compile(r"^[A-Za-z0-9_\-]+$")


def validate_graph_name(graph_name: str, source: str) -> str:
    """Refuse a graph name that would carry AQL metacharacters into the text."""
    if not isinstance(graph_name, str) or not GRAPH_NAME_PATTERN.fullmatch(graph_name):
        raise ValueError(
            f"Invalid graph name ({source}): {graph_name!r}. Graph names may only "
            "contain letters, digits, underscores and hyphens."
        )
    return graph_name


class RetrieveRequest(BaseModel):
    """One retrieval request: 1..N corpus graphs, one query, an optional ceiling."""

    model_config = ConfigDict(extra="forbid")

    query: str = Field(min_length=1)
    graph_names: list[str] = Field(min_length=1, max_length=64)
    # The ceiling the CALLER's derived scope names (ADR agentic-018 T5): the
    # service may narrow to it, never widen past it. Rows whose resolved
    # repository sits outside the set are dropped.
    allowed_repos: list[str] | None = None
    k: int = Field(default=10, ge=1, le=100)
    score_threshold: float | None = None
    labels: list[str] = Field(default_factory=list)
    # None = the deployment's RETRIEVER_ARANGO_FILTER_STRATEGY default.
    filter_strategy: str | None = None
    # The caller MAY present its own computed query embedding (ADR agentic-017
    # D11 leaves the choice to the implementation slice); None = the service
    # computes it through the EmbeddingSource port.
    embedding: list[float] | None = None
    rerank: bool = False

    @field_validator("graph_names")
    @classmethod
    def _graph_names_are_safe(cls, value: list[str]) -> list[str]:
        for name in value:
            validate_graph_name(name, "request")
        return value

    @field_validator("filter_strategy")
    @classmethod
    def _filter_strategy_is_served(cls, value: str | None) -> str | None:
        """The per-request override rides the same closed set the deployment
        default validates at load: an unknown value is a 422, never a
        request-time ValueError from the AQL clause builder."""
        if value is None:
            return None
        normalized = value.strip().upper()
        if normalized not in FILTER_STRATEGIES:
            raise ValueError(f"filter_strategy must be one of {', '.join(FILTER_STRATEGIES)}, got {value!r}")
        return normalized

    @field_validator("allowed_repos")
    @classmethod
    def _allowed_repos_are_nonempty_strings(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        cleaned = [repo.strip() for repo in value if isinstance(repo, str) and repo.strip()]
        if len(cleaned) != len(value):
            raise ValueError("allowed_repos entries must be non-empty strings")
        return cleaned


class ReadRequest(BaseModel):
    """One corpus read: the chunk texts of one file, capped."""

    model_config = ConfigDict(extra="forbid")

    graph_name: str
    file_id: str = Field(min_length=1)
    max_chunks: int = Field(default=40, ge=1, le=500)
    allowed_repos: list[str] | None = None

    @field_validator("graph_name")
    @classmethod
    def _graph_name_is_safe(cls, value: str) -> str:
        return validate_graph_name(value, "request")


class RetrievedRow(BaseModel):
    """One result row: the D11 result shape."""

    model_config = ConfigDict(extra="forbid")

    chunk_key: str
    text: str
    score: float
    chunk_labels: list[str] = Field(default_factory=list)
    file_ids: list[str] = Field(default_factory=list)
    graph_name: str
    concept_id: str | None = None
    repo_id: str | None = None
    bundle_version: int | str | None = None
    # The embedding round-trip: chunk_embedding is present only when the
    # adaptive reranking ran (the legacy rule); query_embedding rides the
    # first row only, when the service computed it.
    chunk_embedding: list[float] | None = None
    query_embedding: list[float] | None = None


class RetrieveResponse(BaseModel):
    """The retrieval answer: the rows plus the partial-channel report."""

    model_config = ConfigDict(extra="forbid")

    results: list[RetrievedRow] = Field(default_factory=list)
    # Per-graph degradation report: every value is the LIST of graphs whose
    # channel degraded, e.g. {"bm25": ["GRAPH_A"], "identity": ["GRAPH_B"]}.
    # A channel that degraded is named, never silent.
    degraded: dict = Field(default_factory=dict)


class ReadResponse(BaseModel):
    """The corpus read answer: the joined chunk texts and whether the cap cut them."""

    model_config = ConfigDict(extra="forbid")

    graph_name: str
    file_id: str
    content: str
    truncated: bool
    chunk_count: int
