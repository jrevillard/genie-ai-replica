# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The retrieval-service adapter: the agent's one door to the corpus.

Reaches retrieval-service's versioned contract (ADR agentic-018 T5) over the
shared HTTP transport seam: ``POST /v1/retrieve`` and ``POST /v1/read``. The
service holds the deployment's corpus credential - this client carries none,
and the caller's derived scope travels only as the ``allowed_repos`` ceiling.

Every failure on the door is the contract's: a transport error (connection
refused, DNS, the per-call timeout), a non-200 status, or a 200 whose body is
not the JSON object the contract promises all surface as ``TransientError``
(the 422 reranker refusal as its own abstention type) - never a raw driver
exception, which the dispatcher does not map and the run would die of.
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

    async def _post(self, path: str, payload: dict, operation: OperationName) -> tuple[int, object]:
        """One POST: the transport's failure and a non-object body are the
        contract's transient failure, with the cause kept."""
        try:
            status, body = await self._transport.post_json(
                f"{self._base_url}{path}", {}, payload, self._timeout_s
            )
        except Exception as e:
            raise TransientError(
                f"retrieval-service {path} failed: {e}", operation=operation
            ) from e
        return status, body

    async def retrieve(
        self,
        *,
        query: str,
        graph_names: list[str],
        allowed_repos: list[str] | None,
        k: int | None,
        labels: list[str],
        filter_strategy: str | None = None,
    ) -> RetrieveAnswer:
        payload = {
            "query": query,
            "graph_names": list(graph_names),
            "labels": list(labels),
            # The service's own default is false; the agent's recorded path
            # always reranked, and the equivalence with it needs the
            # reranked pool.
            "rerank": True,
        }
        # ``k`` is the service's candidate-pool size (the dense top-k, the
        # fusion cut, the rerank input), NOT the caller's hit cap: the
        # operation budget caps the RESULT, which the capability applies
        # after the answer. Omitted, the service's deployment value applies
        # (RETRIEVER_ARANGO_K, the recorded 20).
        if k is not None:
            payload["k"] = k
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
            status, body = await self._post("/v1/retrieve", batch, OperationName.SEARCH_KNOWLEDGE)
            if status == 422 and isinstance(body, dict) and body.get("error") == "reranker_input_too_long":
                raise RerankerInputTooLongError(str(body.get("message", "")))
            if status != 200:
                raise TransientError(
                    f"retrieval-service answered {status}: {body}",
                    operation=OperationName.SEARCH_KNOWLEDGE,
                )
            if not isinstance(body, dict):
                raise TransientError(
                    f"retrieval-service answered 200 with a non-object body: {body!r}",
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
        status, body = await self._post("/v1/read", payload, OperationName.READ_SOURCE)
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
        if not isinstance(body, dict):
            raise TransientError(
                f"retrieval-service read answered 200 with a non-object body: {body!r}",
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
