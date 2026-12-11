# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The retrieval-service adapter: the agent's one door to the corpus.

Reaches retrieval-service's versioned contract (ADR agentic-018 T5) over the
shared HTTP transport seam: ``POST /v1/retrieve`` and ``POST /v1/read``. The
service holds the deployment's corpus credential - this client carries none,
and the caller's derived scope travels only as the ``allowed_repos`` ceiling.
"""

from capabilities.contract import OperationName, TransientError
from capabilities.retrieval import RerankerInputTooLongError, RetrieveAnswer, RetrievedRow

# The service's contract caps graph_names at 64 per request.
GRAPH_BATCH = 64


class RetrievalServiceAdapter:
    def __init__(self, base_url: str, transport, timeout_s: float):
        self._base_url = base_url.rstrip("/")
        self._transport = transport
        self._timeout_s = timeout_s

    async def retrieve(
        self,
        *,
        query: str,
        graph_names: list[str],
        allowed_repos: list[str] | None,
        k: int,
        labels: list[str],
        filter_strategy: str | None = None,
    ) -> RetrieveAnswer:
        payload = {
            "query": query,
            "graph_names": list(graph_names),
            "k": k,
            "labels": list(labels),
            # The service's own default is false; the agent's recorded path
            # always reranked, and the equivalence with it needs the
            # reranked pool.
            "rerank": True,
        }
        if allowed_repos is not None:
            payload["allowed_repos"] = list(allowed_repos)
        if filter_strategy is not None:
            payload["filter_strategy"] = filter_strategy
        rows: list[RetrievedRow] = []
        degraded: set[str] = set()
        # A scope wider than the contract's cap is sliced and the batches
        # merged by descending score (one reranker served them all, so the
        # scores are comparable across batches). A single batch keeps the
        # service's own order untouched.
        graph_list = list(graph_names)
        batches = [graph_list[start : start + GRAPH_BATCH] for start in range(0, len(graph_list), GRAPH_BATCH)]
        for batch_graphs in batches:
            batch = dict(payload, graph_names=batch_graphs)
            status, body = await self._transport.post_json(
                f"{self._base_url}/v1/retrieve", {}, batch, self._timeout_s
            )
            if status == 422 and isinstance(body, dict) and body.get("error") == "reranker_input_too_long":
                raise RerankerInputTooLongError(str(body.get("message", "")))
            if status != 200:
                raise TransientError(
                    f"retrieval-service answered {status}: {body}",
                    operation=OperationName.SEARCH_KNOWLEDGE,
                )
            rows.extend(RetrievedRow(**row) for row in body.get("results", []))
            degraded.update((body.get("degraded") or {}).keys())
        if len(batches) > 1:
            rows.sort(key=lambda row: row.score, reverse=True)
        return RetrieveAnswer(rows=tuple(rows), degraded=tuple(sorted(degraded)))

    async def read(
        self,
        *,
        graph_name: str,
        file_id: str,
        max_chunks: int,
        allowed_repos: list[str] | None = None,
    ) -> tuple[str, bool]:
        payload = {"graph_name": graph_name, "file_id": file_id, "max_chunks": max_chunks}
        if allowed_repos is not None:
            payload["allowed_repos"] = list(allowed_repos)
        status, body = await self._transport.post_json(
            f"{self._base_url}/v1/read", {}, payload, self._timeout_s
        )
        if status == 404:
            # A ceiling refusal is indistinguishable from a missing read
            # (the service's anti-oracle rule): the reader contract answers
            # empty, and the executor's empty_is_degradation decides.
            return "", False
        if status != 200:
            raise TransientError(
                f"retrieval-service read answered {status}: {body}",
                operation=OperationName.READ_SOURCE,
            )
        return str(body.get("content") or ""), bool(body.get("truncated"))

    async def read_chunks(
        self, graph_name: str, file_id: str, max_chunks: int, allowed_repos: list[str] | None = None
    ) -> tuple[str, bool]:
        """The ``ChunkReader`` port spelling of :meth:`read` - the executor's
        legacy read path drives this name."""
        return await self.read(
            graph_name=graph_name, file_id=file_id, max_chunks=max_chunks, allowed_repos=allowed_repos
        )
