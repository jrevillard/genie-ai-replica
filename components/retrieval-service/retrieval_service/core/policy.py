# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The pure retrieval policy: fusion, filtering decisions, the ceiling.

Nothing here performs I/O and nothing here imports an I/O library — the
architecture test enforces it. Every function ports the legacy retriever's
semantics verbatim (``genieai_retriever_arangodb.py`` — that module was
deleted with the legacy-query family, #3143; the git history keeps it, and
the parity harness that pinned these against it was retired with it).
"""

from typing import Any

from retrieval_service.ports import RetrievedChunk


def normalize_chunk_id(chunk_id) -> str | None:
    """Normalize a chunk's identity to its bare ArangoDB ``_key``.

    Both channels key on the bare key; this defends against the
    ``COLLECTION/_key`` form and a missing id so cross-channel fusion never
    mis-merges or silently drops a document.
    """
    if chunk_id is None:
        return None
    return str(chunk_id).rsplit("/", 1)[-1]


def chunk_passes_label_filter(chunk_labels, labels_to_filter, filter_strategy) -> bool:
    """Replicate the dense-path AQL label filter in Python (defense in depth).

    A chunk passes when its ``chunk_labels`` satisfies the requested labels
    under the given strategy: ``AND`` = all required labels present, ``OR`` =
    any one. No requested labels (or empty) means "no filter" -> always
    passes; a chunk with no labels is dropped whenever a filter is active.
    """
    if not labels_to_filter:
        return True
    if not chunk_labels:
        return False
    if str(filter_strategy).upper() == "AND":
        return all(label in chunk_labels for label in labels_to_filter)
    return any(label in chunk_labels for label in labels_to_filter)


def _chunk_id_or_unkeyed(chunk: RetrievedChunk, counter: list[int]) -> str:
    cid = normalize_chunk_id(chunk.key)
    if cid is None:
        # Unkeyable chunk: keep it standalone so it is neither dropped nor
        # mis-merged with other unkeyed chunks (each gets a distinct identity).
        cid = f"__unkeyed_{counter[0]}"
        counter[0] += 1
    return cid


def rrf_fuse(
    dense: list[dict[str, Any]],
    bm25: list[dict[str, Any]],
    k: int = 60,
    dense_weight: float = 1.0,
    lexical_weight: float = 1.0,
) -> list[dict[str, Any]]:
    """Fuse dense + BM25 result lists via weighted Reciprocal Rank Fusion.

    Ported from the legacy retriever's ``rrf_fuse``. Pure function — no I/O,
    no side effects. Each input element is ``{"chunk": RetrievedChunk,
    "score": float}``; the chunk identity is the normalized ``key``. A chunk
    present in both channels receives both rank contributions; a chunk in
    only one receives that single contribution. Within a channel, duplicate
    identities are de-duplicated (best rank kept). A chunk whose key cannot
    be normalized is kept standalone (never dropped, never mis-merged).

    Returns a NEW list of ``{"chunk": ..., "score": float}`` sorted by fused
    score descending; Python's stable sort keeps the dense channel's
    insertion order on ties.
    """
    scores: dict[str, dict] = {}
    none_counter = [0]
    for channel, weight in ((dense, dense_weight), (bm25, lexical_weight)):
        seen: set[str] = set()
        rank = 0
        for item in channel:
            chunk_id = _chunk_id_or_unkeyed(item["chunk"], none_counter)
            if chunk_id in seen:
                continue  # de-dup within a channel (keep best rank)
            seen.add(chunk_id)
            rank += 1
            entry = scores.setdefault(chunk_id, {"chunk": item["chunk"], "score": 0.0})
            entry["score"] += weight / (k + rank)
    return sorted(scores.values(), key=lambda x: x["score"], reverse=True)


def merge_per_graph_results(per_graph_results: list[tuple[str, list]], k: int, rrf_k: int = 60) -> list[dict]:
    """Cross-graph Level-2 RRF (the legacy fan-out's ``_merge_per_graph_results``).

    Pure function. Re-keys by ``(graph_name, chunk_key)`` — the canonical
    citation handle, since a chunk key can exist in two graphs (cloned
    repos). Missing / empty per-graph lists are skipped. Ties keep the
    first-listed graph's insertion order.
    """
    fused: dict[tuple[str, str], dict] = {}
    for graph_name, items in per_graph_results:
        rank = 0
        seen: set[str] = set()
        for item in items or []:
            chunk_id = normalize_chunk_id(item["chunk"].key)
            if chunk_id is None:
                chunk_id = f"__unkeyed_{len(fused)}"
            key = (graph_name, chunk_id)
            if key in seen:
                continue
            seen.add(key)
            rank += 1
            entry = fused.setdefault(key, {"chunk": item["chunk"], "score": 0.0})
            entry["score"] += 1.0 / (rrf_k + rank)
    return sorted(fused.values(), key=lambda x: x["score"], reverse=True)[: int(k)]


def apply_ceiling(chunks: list[RetrievedChunk], allowed_repos: list[str] | None) -> list[RetrievedChunk]:
    """Narrow the results to the caller's ceiling (ADR agentic-018 T5).

    The ceiling may narrow, never widen: a chunk whose resolved repository
    sits outside ``allowed_repos`` is DROPPED — never served unattributed,
    which would leak the row's existence to a caller the repo fences out.
    A chunk with no resolved repository has nothing to narrow against and
    passes (the legacy free-form corpus is not a repository; the deployment
    credential's own serving-set scope governs it).

    ``None`` and ``[]`` are distinct requests: ``None`` names NO fence (the
    deployment credential's own serving set governs), while ``[]`` fences out
    EVERY attributed chunk — the caller was authorized for no repository. The
    two were conflated here (#2837) and an empty fence served everything. An
    unattributable chunk still passes under ``[]``, exactly as under any other
    fence and exactly as ``/v1/read`` serves it: it belongs to no repository,
    so there is nothing the fence can narrow it against.
    """
    if allowed_repos is None:
        return chunks
    allowed = set(allowed_repos)
    return [c for c in chunks if c.repo_id is None or c.repo_id in allowed]
