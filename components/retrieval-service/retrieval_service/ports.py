# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Driven ports of the hexagonal design: the contracts the core exchanges with
the outside, named by the datum they expose.

Ports declare; they decide nothing about transport. The adapters under
``retrieval_service/adapters/`` implement them; the host assembles the
implementations. The core never imports an adapter, and an adapter never
reaches past the port it implements.
"""

from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Protocol


@dataclass
class RetrievedChunk:
    """One corpus chunk as a retrieval leg returned it.

    ``score`` is the leg's own score (cosine similarity on the dense leg,
    BM25 on the lexical one). ``embedding`` carries the stored chunk vector
    when the leg read it (the dense leg returns it; the adaptive reranking
    consumes it).
    """

    key: str
    text: str
    score: float
    chunk_labels: list[str] = field(default_factory=list)
    file_id: str | None = None
    graph_name: str = ""
    repo_id: str | None = None
    bundle_version: int | str | None = None
    embedding: list[float] | None = None


@dataclass
class EmbeddedQuery:
    """One query embedding: the raw text, the prefixed text actually sent,
    and the vector. ``raw_text`` is what the BM25 leg tokenizes — the
    instruction contract prefixes the QUERY side only."""

    raw_text: str
    prefixed_text: str
    embedding: list[float]


@dataclass(frozen=True)
class ResolvedIdentity:
    """One CAP-1 identity row the okf-server batch endpoint resolved."""

    concept_id: str
    repo_id: str
    bundle_version: int | str | None = None


@dataclass(frozen=True)
class ScoredCandidate:
    """One reranked candidate: the passage text, TEI's score, and the
    position it held in the candidate list (the citation's index)."""

    text: str
    score: float
    position: int


@dataclass
class ReadResult:
    """One corpus read: the chunk texts joined with blank lines, whether the
    cap cut them, and how many chunks were read."""

    content: str
    truncated: bool
    chunk_count: int


class CorpusReader(Protocol):
    """The corpus: dense and BM25 legs, the enrichment, the chunk read.

    Every leg returns the leg's own chunks (never raises for an empty or
    degraded channel — a degraded leg returns ``[]`` and the service reports
    it); the graph-name validation is the contract layer's job, so the
    reader may interpolate the names into backticked AQL.
    """

    async def dense_search(
        self,
        graph_name: str,
        embedding: list[float],
        k: int,
        score_threshold: float | None,
        labels: list[str],
        filter_strategy: str,
    ) -> list[RetrievedChunk]: ...

    async def bm25_search(
        self,
        graph_name: str,
        query: str,
        labels: list[str],
        filter_strategy: str,
        k: int,
        bm25_candidates: int = 50,
    ) -> tuple[list[RetrievedChunk], bool]:
        """The BM25 rows plus the leg's degraded verdict. ``degraded`` is
        True when the lexical channel failed (the view is absent or drifted,
        or the query itself raised) — the rows are ``[]`` then; the service
        reports the channel by name, never silently (the graceful-degradation
        contract above)."""
        ...

    async def enrich(self, graph_name: str, chunks: list[RetrievedChunk]) -> bool:
        """file_id + CAP-1 identity enrichment, in place. Returns False when
        the identity join failed (the chunks keep their unattributed shape —
        the graceful-degradation contract)."""
        ...

    async def read_chunks(self, graph_name: str, file_id: str, max_chunks: int) -> ReadResult: ...

    async def resolve_identity(self, graph_name: str, file_ids: Iterable[str]) -> dict[str, ResolvedIdentity]:
        """(graph_name, concept_id) pairs -> identities, for the ceiling
        check on a read."""
        ...


class EmbeddingSource(Protocol):
    """The query embedding. The instruction contract (query/passage
    asymmetry) is the adapter's business; the port carries the result."""

    async def embed_query(self, text: str) -> EmbeddedQuery: ...


class RerankingSource(Protocol):
    """The TEI rerank call and the selection policy. ``strategy`` is the
    caller's once-resolved value (None = the adapter resolves from its own
    config)."""

    async def rerank(
        self,
        query: str,
        texts: list[str],
        chunk_embeddings: list[list[float]] | None = None,
        query_embedding: list[float] | None = None,
        strategy: str | None = None,
    ) -> list[ScoredCandidate]: ...
