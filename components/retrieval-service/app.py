# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""Host infrastructure: the HTTP surface.

FastAPI on :7010 (ADR agentic-018 T5). The contract is versioned:
``POST /v1/retrieve`` and ``POST /v1/read``; ``/healthz`` and ``/ready``
carry the deployment posture. There is NO caller authentication on this
surface: it is an internal data-plane service behind the NetworkPolicy —
the caller-authentication question for the internal data plane is the ADR's
recorded NOT-settled item, and nothing here pre-empts it.

Authorization follows ADR agentic-018 T5: the CALLER derives its scope and
passes the allowed repositories as a filter; the service treats the filter
as a ceiling — it may narrow, never widen.

The service derives no identity from any body (P9): the contract refuses
unknown fields.
"""

import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from assembly import build_assembly
from retrieval_service.adapters.tei.tei_reranking import RerankerInputTooLongError
from tracing import get_meter, setup_tracing

# The telemetry wiring, before the surface builds (the agent-service
# pattern): a no-op unless ENABLE_OBSERVABILITY=1 — the compose rows and
# the chart's OTLP egress row ship for this call.
setup_tracing()
from retrieval_service.config import (
    AdaptiveConfig,
    ArangoConfig,
    EmbeddingConfig,
    HybridConfig,
    IdentityConfig,
    ModelEndpointConfig,
    RerankingConfig,
)
from retrieval_service.contract import ReadRequest, ReadResponse, RetrievedRow, RetrieveRequest, RetrieveResponse
from retrieval_service.core.policy import merge_per_graph_results

logger = logging.getLogger(__name__)

# Cross-graph fusion's global candidate cap (the legacy fan-out's cap; the
# per-request k can never exceed it on the multi-graph path).
FANOUT_CANDIDATE_CAP_GLOBAL = 200

# The concurrent graph legs' bound: the legacy fan-out's FANOUT_MAX_GRAPHS
# default. A constant, not a knob — the fan-out governance knobs stay the
# legacy lane's own, and this service carries only the bound's SHAPE.
MAX_CONCURRENT_GRAPH_LEGS = 5

# One increment per degraded channel per retrieve request, named by the
# ``channel`` attribute (``bm25``, ``identity``, ...) — the metric side of
# the degradation contract ("a channel that degraded is named, never
# silent"): the no-op meter answers before any OTel init, so the emission
# can never be the reason a request fails.
_DEGRADED_CHANNEL = get_meter().create_counter(
    "retrieval.degraded_channel",
    description="Degraded retrieval channels reported on /v1/retrieve, by channel name",
)


def _load_configs():
    """The config classes' refusals fire on the PRODUCTION path only — the
    lifespan loads them, so a mis-configured deployment fails at boot and
    crash-loops (the fleet's convention) while the test paths that inject
    their own assembly never read the process env at all."""
    return (
        ArangoConfig.load(),
        HybridConfig.load(),
        RerankingConfig.load(),
        AdaptiveConfig.load(),
        EmbeddingConfig.load(),
        ModelEndpointConfig.load(),
        IdentityConfig.load(),
    )


def create_app(assembly=None) -> FastAPI:
    """Build the FastAPI surface.

    ``assembly`` injects a ready-made one (the tests); passing nothing
    builds the production assembly from the environment, in the lifespan.
    """

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        resolved = assembly if assembly is not None else build_assembly(*_load_configs())
        app.state.assembly = resolved
        logger.info("retrieval-service assembled — readiness: %s", resolved.unmet_readiness() or "ready")
        yield

    app = FastAPI(title="GENIE.AI retrieval-service", version="1.0.0", lifespan=lifespan)

    @app.get("/healthz")
    async def healthz():
        return {"status": "ok"}

    @app.get("/ready")
    async def ready(request: Request):
        unmet = request.app.state.assembly.unmet_readiness()
        if unmet:
            return JSONResponse(status_code=503, content={"error": "not_ready", "missing": unmet})
        return {"status": "ready"}

    @app.post("/v1/retrieve")
    async def retrieve(body: RetrieveRequest, request: Request):
        asm = request.app.state.assembly
        missing = _retrieve_unmet(asm, body.rerank)
        if missing:
            return JSONResponse(status_code=503, content={"error": "service_unconfigured", "missing": missing})
        if body.embedding is not None:
            query_embedding = body.embedding
            service_computed = False
        else:
            embedded = await asm.embedder.embed_query(body.query)
            query_embedding = embedded.embedding
            service_computed = True

        filter_strategy = body.filter_strategy or asm.arango.filter_strategy
        # The request names them when it wants to; otherwise the deployment's
        # own defaults apply (RETRIEVER_ARANGO_K / _SCORE_THRESHOLD).
        score_threshold = body.score_threshold if body.score_threshold is not None else asm.arango.score_threshold
        k = body.k if "k" in body.model_fields_set else asm.arango.k

        # The per-graph legs run CONCURRENTLY (the legacy fan-out's shape),
        # bounded by the same admission semaphore the record uses
        # (FANOUT_MAX_GRAPHS default 5): a leg is AQL + an HTTP join, and an
        # unbounded gather over 64 carrier graphs would multiply the load on
        # the shared corpus store. Ordered gather preserves the carrier
        # order, and the fusion's ranks are per-graph — byte-identical
        # results to the sequential loop.
        sem = asyncio.Semaphore(MAX_CONCURRENT_GRAPH_LEGS)

        async def _leg(graph_name: str):
            async with sem:
                return await asm.corpus.retrieve(
                    graph_name,
                    body.query,
                    query_embedding,
                    k=k,
                    score_threshold=score_threshold,
                    labels=body.labels,
                    filter_strategy=filter_strategy,
                    hybrid_enabled=asm.hybrid.enabled,
                    rrf_k=asm.hybrid.rrf_k,
                    dense_weight=asm.hybrid.dense_weight,
                    lexical_weight=asm.hybrid.lexical_weight,
                    bm25_candidates=asm.hybrid.bm25_candidates,
                    allowed_repos=body.allowed_repos,
                )

        leg_results = await asyncio.gather(*[_leg(g) for g in body.graph_names])
        per_graph: list[tuple[str, list]] = []
        degraded: dict = {}
        for graph_name, (chunks, graph_degraded) in zip(body.graph_names, leg_results, strict=True):
            per_graph.append((graph_name, [{"chunk": c, "score": c.score} for c in chunks]))
            for key, value in graph_degraded.items():
                if value:
                    degraded.setdefault(key, []).append(graph_name)
        # Single graph: the per-graph result IS the answer (the legacy
        # single-graph path runs no Level-2 fusion). N graphs: the cross-graph
        # Level-2 RRF merge, truncated to min(k, FANOUT_CANDIDATE_CAP_GLOBAL).
        if len(per_graph) == 1:
            merged_items = per_graph[0][1]
        else:
            merged_items = merge_per_graph_results(
                per_graph, k=min(k, FANOUT_CANDIDATE_CAP_GLOBAL), rrf_k=asm.hybrid.rrf_k
            )
        chunks = [entry["chunk"] for entry in merged_items]

        if body.rerank and chunks:
            try:
                chunks = await _rerank(asm, body, chunks, query_embedding)
            except RerankerInputTooLongError as e:
                # The named failure, never an undifferentiated 500: the
                # candidate texts exceed the reranker's window.
                return JSONResponse(
                    status_code=422,
                    content={"error": "reranker_input_too_long", "message": str(e)},
                )

        rows = [_to_row(c) for c in chunks]
        # The embedding round-trip rides the FIRST row only (the legacy rule),
        # and only when the service computed the embedding itself.
        if rows and service_computed:
            rows[0].query_embedding = query_embedding
        # The count rides the DELIVERED report: one increment per degraded
        # channel per answered request. The rerank refusal (422) delivers no
        # degradation report, so it counts none.
        for channel in degraded:
            _DEGRADED_CHANNEL.add(1, {"channel": channel})
        return RetrieveResponse(results=rows, degraded=degraded)

    @app.post("/v1/read")
    async def read(body: ReadRequest, request: Request):
        asm = request.app.state.assembly
        if asm.db is None:
            return JSONResponse(
                status_code=503,
                content={"error": "service_unconfigured", "missing": ["ARANGO connection"]},
            )
        # The ceiling on a read: a RESOLVED repository outside the caller's
        # set refuses. A chunk with NO identity row is unattributable (the
        # legacy free-form corpus — most chunks carry no meta identity), and
        # no fence can be applied to what cannot be attributed: it serves,
        # exactly as apply_ceiling passes repo_id None on retrieve. A
        # refusal is INDISTINGUISHABLE from a missing read — no signal
        # about foreign repos (the per-row fence's anti-oracle rule). The
        # identity credential is the DEPLOYMENT's service credential
        # (never a caller token), so okf-server's answer does not vary
        # with the caller: an identity is withheld from this service only
        # when the concept is genuinely unattributable.
        if body.allowed_repos is not None:
            # An EMPTY set fences to nothing: any resolved repo is outside
            # it, so the read refuses — [] is a fence, never the no-fence
            # None (#2837).
            try:
                identities = await asm.corpus.resolve_identity(body.graph_name, [body.file_id])
            except Exception as e:
                # A read cannot degrade (the fence is fail-closed), so the
                # outage names the leg instead of surfacing as a bare 500.
                logger.error(f"identity resolution failed on read: {e}")
                return JSONResponse(status_code=503, content={"error": "identity_unavailable"})
            resolved = identities.get(body.file_id)
            if resolved is not None and resolved.repo_id not in body.allowed_repos:
                return JSONResponse(status_code=404, content={"error": "read_refused"})
        result = await asm.corpus.read_chunks(body.graph_name, body.file_id, body.max_chunks)
        return ReadResponse(
            graph_name=body.graph_name,
            file_id=body.file_id,
            content=result.content,
            truncated=result.truncated,
            chunk_count=result.chunk_count,
        )

    return app


def _retrieve_unmet(asm, rerank: bool = False) -> list[str]:
    """The knobs THIS request needs: the assembly's own readiness (the
    corpus leg and the embedder — its single owner), plus the reranker
    exactly when the request asks for reranking (a deployment that never
    wired TEI_RERANKING_ENDPOINT answers an un-reranked retrieve normally
    and names the knob on a reranked one)."""
    unmet = asm.unmet_readiness()
    if rerank and asm.reranker is None:
        unmet.append("TEI_RERANKING_ENDPOINT")
    return unmet


async def _rerank(asm, body: RetrieveRequest, chunks, query_embedding):
    """TEI rerank + the selection policy over the fused candidates."""
    texts = [c.text for c in chunks]
    strategy = asm.reranking.resolve_strategy(None, log=logger)
    chunk_embeddings = None
    if strategy == "adaptive":
        # The dense rows carry no stored vector (the empty-metadata shape):
        # the adaptive vectors arrive through the corpus's batched AQL
        # fallback, exactly as the legacy's adaptive branch fetches them —
        # per graph, since each chunk's collection is its leg's own.
        by_graph: dict[str, list] = {}
        for c in chunks:
            by_graph.setdefault(c.graph_name, []).append(c)
        for graph_name, graph_chunks in by_graph.items():
            await asm.corpus.fetch_chunk_embeddings(graph_name, graph_chunks)
        chunk_embeddings = [c.embedding if c.embedding is not None else [] for c in chunks]
    selected = await asm.reranker.rerank(
        body.query,
        texts,
        chunk_embeddings=chunk_embeddings,
        query_embedding=query_embedding,
        strategy=strategy,
    )
    # The selected candidates keep TEI's score-descending order; a selected
    # position indexes the candidate list the texts were built from.
    out = []
    for candidate in selected:
        if candidate.position < len(chunks):
            chunk = chunks[candidate.position]
            chunk.score = candidate.score
            if strategy == "adaptive" and chunk.embedding is None:
                chunk.embedding = chunk_embeddings[candidate.position] or None
            out.append(chunk)
    return out


def _to_row(chunk) -> RetrievedRow:
    return RetrievedRow(
        chunk_key=chunk.key,
        text=chunk.text,
        score=chunk.score,
        chunk_labels=chunk.chunk_labels or [],
        file_ids=[chunk.file_id] if chunk.file_id else [],
        graph_name=chunk.graph_name,
        concept_id=chunk.file_id,
        repo_id=chunk.repo_id,
        bundle_version=chunk.bundle_version,
        chunk_embedding=chunk.embedding,
        query_embedding=None,
    )


app = create_app()
