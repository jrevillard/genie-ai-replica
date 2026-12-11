# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The port the search capability reads the corpus through.

The retrieval side of the hexagonal design: retrieval-service's versioned
contract (ADR agentic-018 T5), declared as a Protocol and satisfied
structurally by the adapter in ``capabilities.adapters``. The capability
names this and no adapter, so the code that DECIDES never builds the
connector that REACHES the corpus (ADR agentic-009, F2): the host injects
the connector the capability drives.

The shapes the port exchanges are declared HERE, not in the adapter: a port
owns the shape it exchanges, so the adapter that fills it and the capability
that reads it agree on one definition. The service's own contract is
``components/retrieval-service/retrieval_service/contract.py``; the subset
mirrored here is what the agent consumes, and every field the service may
send is carried so a response never fails on a field the agent ignores.
"""

from dataclasses import dataclass, field
from typing import Protocol, TypedDict, runtime_checkable


class RerankerInputTooLongError(Exception):
    """The reranker refused the input as too long.

    The recorded outcome is an ABSTENTION (``reranker_input_too_long``), not
    a failure: the caller maps this type onto an insufficiency answer. The
    port owns the vocabulary of the failure it declares - the class the
    adapter raises and the class the capability catches are ONE class,
    declared by the port that stands between them.
    """


@dataclass(frozen=True)
class RetrievedRow:
    """One retrieved row, as retrieval-service serves it.

    ``file_ids`` is the row's resolvable source identities (empty when the
    enrichment found none - the caller skips such a row, it never cites it
    with an empty identity). ``repo_id`` set means the row is an OKF concept;
    unset means a legacy file. ``concept_id`` mirrors the service's field
    (it equals the chunk's file id today) and is carried so the shape matches
    the contract.
    """

    chunk_key: str
    text: str
    score: float
    chunk_labels: list = field(default_factory=list)
    file_ids: list = field(default_factory=list)
    graph_name: str = ""
    concept_id: str | None = None
    repo_id: str | None = None
    bundle_version: int | None = None
    chunk_embedding: list | None = None
    query_embedding: list | None = None


@dataclass(frozen=True)
class RetrieveAnswer:
    """One retrieve call's answer: the rows and the degraded channels.

    ``degraded`` names the channels the service could not fully serve
    (``"bm25"`` ...), deduplicated and sorted. It says a dependency was
    degraded, never that the rows are wrong: the caller decides which
    outcome a degraded answer with hits gets.
    """

    rows: tuple[RetrievedRow, ...]
    degraded: tuple[str, ...] = ()


@runtime_checkable
class RetrievalServiceSource(Protocol):
    """The corpus reads the capability drives, behind one versioned door.

    ``retrieve`` is the search: the query, the authorized graphs, the
    caller's repository ceiling (``allowed_repos``; None = no ceiling to
    send), the result count and the label narrowing. ``read`` is the legacy
    source read: one file's chunks, under the same ceiling, answering
    ``(content, truncated)`` - an empty content means the read refused or
    found nothing (the executor's empty_is_degradation decides).
    """

    async def retrieve(
        self,
        *,
        query: str,
        graph_names: list[str],
        allowed_repos: list[str] | None,
        k: int,
        labels: list[str],
        filter_strategy: str | None = None,
    ) -> RetrieveAnswer: ...

    async def read(
        self,
        *,
        graph_name: str,
        file_id: str,
        max_chunks: int,
        allowed_repos: list[str] | None = None,
    ) -> tuple[str, bool]: ...


# --- The legacy shapes, still read by the corpus adapters Task 4 deletes. ---
# (arango_retrieval, tei_reranking, tei_embedding and chunks keep importing
# these until they go; the final tree carries none of them.)


@dataclass(frozen=True)
class EmbeddedQuery:
    """The prefixed query, its embedding, and the raw text the BM25 leg needs."""

    raw_text: str
    prefixed_text: str
    embedding: list[float]


@dataclass(frozen=True)
class ScoredCandidate:
    """One candidate text with its reranker score, in selection order."""

    text: str
    score: float
    position: int


@dataclass(frozen=True)
class RerankOutcome:
    """The selection result, with the empty-selection outcome kept distinct."""

    selection: tuple[ScoredCandidate, ...]

    @property
    def selected_nothing(self) -> bool:
        return not self.selection


@dataclass
class RetrievedChunk:
    """One retrieval candidate as the corpus serves it."""

    key: str
    text: str
    score: float
    chunk_labels: list | None = None
    file_ids: list = field(default_factory=list)
    repo_id: str | None = None
    bundle_version: int | None = None
    graph_name: str | None = None
    embedding: list | None = None


class RetrievedCandidate(TypedDict):
    """One fused candidate: the chunk, and the score the fusion gave it."""

    doc: RetrievedChunk
    score: float


@runtime_checkable
class EmbeddingSource(Protocol):
    """Turns a prepared query into the vector the corpus is searched with."""

    async def embed(self, text: str) -> EmbeddedQuery: ...


@runtime_checkable
class RerankingSource(Protocol):
    """Ranks the retrieved passages against the query."""

    def calibrate(self, score: float) -> float: ...

    async def rerank(
        self,
        query: str,
        texts: list[str],
        chunk_embeddings: list | None = None,
        query_embedding: list | None = None,
    ) -> RerankOutcome: ...


@runtime_checkable
class LegRetriever(Protocol):
    """The retrieval driver that serves ONE corpus leg."""

    @property
    def bm25_degraded(self) -> bool: ...

    @property
    def cap1_degraded(self) -> bool: ...

    async def fused_candidates(
        self, embedding: list[float], raw_query: str, labels_to_filter: list
    ) -> list[RetrievedCandidate]: ...


@runtime_checkable
class LegRetrieverFactory(Protocol):
    """Hands the capability the retriever that serves one corpus leg."""

    def for_leg(self, leg: str) -> LegRetriever: ...
