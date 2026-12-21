# Copyright (C) 2025 Intel Corporation
# SPDX-License-Identifier: Apache-2.0

import asyncio
import contextlib
import contextvars
import functools
import inspect
import json
import math
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import suppress
from typing import Any

import openai
from arango import ArangoClient
from arango.database import StandardDatabase
from comps import CustomLogger, EmbedDoc, OpeaComponent, OpeaComponentRegistry, ServiceType
from comps.cores.proto.genieai_api_protocol import ChatCompletionRequest, RetrievalRequest, RetrievalRequestArangoDB
from fastapi import HTTPException
from langchain_arangodb import ArangoVector
from langchain_community.embeddings import HuggingFaceBgeEmbeddings
from langchain_core.documents import Document
from langchain_huggingface import HuggingFaceEndpointEmbeddings
from langchain_openai import ChatOpenAI, OpenAIEmbeddings

from core.embedding_backend import (
    build_vllm_embeddings,
    embeddings_backend_active,
    resolve_embedding_backend,
    resolved_embed_model,
)
from core.label_contract import build_filter_labels
from core.model_cache import ModelDiscoveryError, coerce_int, resolve_model_id
from core.model_http_policy import (
    HUB_EMBED_TIMEOUT_SECONDS,
    LLM_MAX_RETRIES,
    SUMMARIZER_TIMEOUT_SECONDS,
    harden_hub_embed_clients,
    http_timeout,
)
from core.span_attrs import ATTRIBUTE_NAMES as A
from core.span_attrs import QUERY_ID_KEY, label_digest, query_id_from_baggage
from tracing import (
    background_span,
    install_uvicorn_access_logging,
    setup_json_logging,
    setup_trace_logging,
)

from .config import (
    ARANGO_DB,
    ARANGO_DISTANCE_STRATEGY,
    ARANGO_FILTER_STRATEGY,
    ARANGO_GRAPH_NAME,
    ARANGO_NUM_CENTROIDS,
    ARANGO_PASSWORD,
    ARANGO_SEARCH_MODE,
    ARANGO_SEARCH_START,
    ARANGO_TRAVERSAL_CONCURRENT_BATCHES,
    ARANGO_TRAVERSAL_ENABLED,
    ARANGO_TRAVERSAL_MAX_DEPTH,
    ARANGO_TRAVERSAL_MAX_EDGES_PER_NODE,
    ARANGO_TRAVERSAL_MAX_LINKS,
    ARANGO_TRAVERSAL_MAX_RETURNED,
    ARANGO_TRAVERSAL_QUERY,
    ARANGO_TRAVERSAL_SCORE_THRESHOLD,
    ARANGO_URL,
    ARANGO_USE_APPROX_SEARCH,
    ARANGO_USERNAME,
    EMBEDDING_TIMEOUT,
    EMBEDDING_VLLM_ENDPOINT,
    FANOUT_CANDIDATE_CAP_GLOBAL,
    FANOUT_CANDIDATE_CAP_PER_GRAPH,
    FANOUT_ENABLED,
    FANOUT_MAX_GRAPHS,
    FANOUT_PER_GRAPH_TIMEOUT_MS,
    FILTER_STRATEGIES,
    HF_TOKEN,
    HYBRID_BM25_ANALYZER,
    HYBRID_BM25_CANDIDATES,
    HYBRID_DENSE_WEIGHT,
    HYBRID_LEXICAL_WEIGHT,
    HYBRID_RETRIEVAL_ENABLED,
    HYBRID_RRF_K,
    OPENAI_API_KEY,
    OPENAI_CHAT_ENABLED,
    OPENAI_CHAT_MAX_TOKENS,
    OPENAI_CHAT_MODEL,
    OPENAI_CHAT_TEMPERATURE,
    OPENAI_EMBED_ENABLED,
    OPENAI_EMBED_MODEL,
    ROUTE_ENABLED,
    ROUTE_FORBIDDEN_TAG_MAX,
    ROUTE_HEAD_FLOOR,
    ROUTE_HEAD_MARGIN,
    ROUTE_HEAD_WEIGHT,
    ROUTE_HEADS_SUPERSEDE,
    ROUTE_MIN_CHUNKS,
    ROUTE_PROBE_TIMEOUT_MS,
    ROUTE_RETRY,
    ROUTE_TOP_K,
    SUMMARIZER_ENABLED,
    TEI_EMBED_MODEL,
    TEI_EMBEDDING_ENDPOINT,
    VLLM_API_KEY,
    VLLM_ENDPOINT,
    VLLM_MAX_NEW_TOKENS,
    VLLM_TEMPERATURE,
    VLLM_TIMEOUT,
    VLLM_TOP_P,
    get_query_instruction,
)

# 1-8g-l: the graph traversal's share of the per-graph leg budget keeps this
# reserve for result assembly + Level-1 fusion (see _extract_for_graph's
# bounded traversal — an overrun there must never consume the whole leg
# timeout, which used to discard the leg's already-fused vector documents).
TRAVERSAL_BUDGET_RESERVE_S = 0.75

# #1381: the TEI branch builds a fresh HuggingFaceEndpointEmbeddings per graph
# extraction; the "[ embed-budget ] bounded" line logs once per process via
# this flag instead of on every request.
_HUB_EMBED_BUDGET_LOGGED = False

# DW-424 (review 2026-10-29 round 3): a timed-out fan-out leg is ABANDONED
# (Decision E) — the awaiting task returns [] but its worker thread keeps
# running up to ~90s. On the shared default executor (max_workers =
# min(32, cpu+4)) a timeout storm starved every other to_thread user in the
# process. Retrieval-leg work (the leg runner + the routing probes) therefore
# runs on this dedicated bounded pool: abandonment costs retrieval capacity
# only, never the process-wide default pool.
# Sized to the ADMISSION CONTROL, not the core count: legs are gated by
# asyncio.Semaphore(FANOUT_MAX_GRAPHS), and a leg's 8s deadline starts when
# _invoke_leg creates its task — BEFORE the queued job gets a thread. A pool
# smaller than the semaphore let an admitted leg burn its whole budget in the
# queue (DW-424 abandonment holds a thread ~90s) and return zero-hit without
# its extraction ever running — silent recall loss. The leg work is I/O-bound
# (AQL/HTTP); the extra idle threads are cheap.
_EXTRACTION_POOL = ThreadPoolExecutor(
    max_workers=max(FANOUT_MAX_GRAPHS, min(8, os.cpu_count() or 4)), thread_name_prefix="okf-extract"
)


async def _to_thread_on_pool(func, /, *args, **kwargs):
    """`asyncio.to_thread` routed to `_EXTRACTION_POOL` (DW-424).

    asyncio.to_thread takes no executor argument (through py3.12), so this
    replicates its exact semantics — contextvars copied, kwargs forwarded —
    over ``loop.run_in_executor(_EXTRACTION_POOL, ...)``.
    """
    loop = asyncio.get_running_loop()
    ctx = contextvars.copy_context()
    return await loop.run_in_executor(_EXTRACTION_POOL, functools.partial(ctx.run, func, *args, **kwargs))


# Defining a custom data subclass
class GenieEmbedDoc(EmbedDoc):
    search_start: str | None = None
    enable_traversal: str | None = None
    traversal_max_depth: int | None = None
    traversal_max_returned: int | None = None
    traversal_score_threshold: float | None = None


logger = CustomLogger("genieai_retriever_arangodb")

# #2412 (ADR-017 D12) — the CAP-1 identity join rides the okf-server batch
# endpoint (POST /api/okf/concepts/resolve-repos) with the deployment service
# credential (client-credentials grant). The RAW control-plane read this
# module carried before is DELETED: okf-server is the only reader of its
# own control plane, and the root-credential default never touches the
# identity lane again. Every new knob is operator-provisioned (env) — unset means the
# enrichment is SKIPPED with one warn (a config state, not a leg failure),
# matching the graceful-degradation contract the raw read sat behind.
_IDENTITY_JOIN_WARNED = False


def _identity_join_config():
    """The (url, client_id, client_secret, token_url) quadruple, or None when
    the deployment did not wire the service credential."""
    import os

    url = (os.getenv("OKF_IDENTITY_JOIN_URL") or "").strip()
    client_id = (os.getenv("OKF_IDENTITY_CLIENT_ID") or "").strip()
    client_secret = (os.getenv("OKF_IDENTITY_CLIENT_SECRET") or "").strip()
    token_url = (os.getenv("OKF_KEYCLOAK_TOKEN_URL") or "").strip()
    if not (url and client_id and client_secret and token_url):
        return None
    return (url, client_id, client_secret, token_url)


def _post_oauth_token(token_url, form):
    import httpx

    resp = httpx.post(token_url, data=form, timeout=2.0)
    resp.raise_for_status()
    return resp.json()


_token_cache = {"token": None, "expires_at": 0.0}


def _service_token():
    """The deployment service credential's token, minted once and reused
    until 60s before expiry (the join fires per chunk batch — one mint per
    process, not one per batch)."""
    import time

    cfg = _identity_join_config()
    if not cfg:
        raise RuntimeError("identity join not configured")
    now = time.time()
    if _token_cache["token"] and now < _token_cache["expires_at"]:
        return _token_cache["token"]
    fresh = _post_oauth_token(
        cfg[3],
        {"grant_type": "client_credentials", "client_id": cfg[1], "client_secret": cfg[2]},
    )
    _token_cache["token"] = fresh["access_token"]
    _token_cache["expires_at"] = now + max(30.0, float(fresh.get("expires_in", 300)) - 60.0)
    return _token_cache["token"]


def _identity_join_post(url, token, payload):
    import httpx

    resp = httpx.post(
        url,
        json=payload,
        headers={"Authorization": f"Bearer {token}"},
        timeout=2.0,  # 2s each leg; <=4s worst case incl. a cold token mint —
        # inside the DEFAULT 8s leg budget (RETRIEVER_FANOUT_PER_GRAPH_TIMEOUT_MS is
        # operator-tunable; below ~4.5s the join alone can blow the deadline)
    )
    resp.raise_for_status()
    return resp.json()


def _resolve_identity_join(graph_name, file_id_by_key):
    """(graph_name, concept_id) pairs → {chunk_key: {repo_id, bundle_version}}.
    Raises on endpoint failure (the call-site try degrades to untouched
    metadata, the same contract the raw AQL read had); returns {} when the
    deployment never wired the service credential."""
    global _IDENTITY_JOIN_WARNED

    cfg = _identity_join_config()
    if not cfg:
        if not _IDENTITY_JOIN_WARNED:
            _IDENTITY_JOIN_WARNED = True
            logger.warning(
                "OKF identity join not configured (OKF_IDENTITY_JOIN_URL / OKF_IDENTITY_CLIENT_ID / "
                "OKF_IDENTITY_CLIENT_SECRET / OKF_KEYCLOAK_TOKEN_URL) — chunk identity enrichment skipped"
            )
        return {}
    # Unique pairs, deduped per (graph_name, concept_id): the endpoint's
    # per-row gate stack runs once per unique concept, and the response maps
    # back onto EVERY chunk key that carries the same file id.
    seen = []
    seen_set = set()
    for fid in file_id_by_key.values():
        if fid and fid not in seen_set:
            seen_set.add(fid)
            seen.append({"graph_name": graph_name, "concept_id": fid})
    if not seen:
        return {}
    token = _service_token()
    by_concept = {}
    # The endpoint caps a batch at 500 pairs — slice defensively (a chunk
    # batch never approaches it, but a mis-sized caller must not 400).
    for start in range(0, len(seen), 500):
        body = {"pairs": seen[start : start + 500]}
        for row in _identity_join_post(cfg[0], token, body).get("results", []):
            if row.get("resolved"):
                by_concept[row["concept_id"]] = {"repo_id": row["repo_id"], "bundle_version": row["bundle_version"]}
    out = {}
    for key, fid in file_id_by_key.items():
        ident = by_concept.get(fid)
        if ident and ident.get("repo_id"):
            out[key] = ident
    return out


def _apply_identity_enrichment(search_res, identity_by_key):
    """Write repo_id/bundle_version into chunk metadata — the EXACT shape and
    positions the raw AQL join wrote (the migration's round-trip contract)."""
    for r in search_res:
        cid = r["doc"].id
        if cid:
            ident = identity_by_key.get(cid) or {}
            if ident.get("repo_id"):
                r["doc"].metadata["repo_id"] = ident["repo_id"]
            if ident.get("bundle_version") is not None:
                r["doc"].metadata["bundle_version"] = ident["bundle_version"]


def _clamp_carrier(graphs, limit, what):
    "#2081 F5c — labeled clamp; the PARSE lives in core.label_contract beside the carrier codec."
    if len(graphs) > limit:
        logger.warning(
            f"{what} clamped from {len(graphs)} to {limit} graphs — "
            "raise OKF_CARRIER_MAX_GRAPHS if the deployment is larger by design"
        )
        return graphs[:limit]
    return graphs


setup_trace_logging("genieai_retriever_arangodb")
setup_json_logging("genieai_retriever_arangodb")
install_uvicorn_access_logging()
logflag = os.getenv("LOGFLAG", False)

# ARANGO_TEXT_FIELD is the column the retriever reads on every query path
# (BM25 via the ArangoSearch view, dense via the langchain-arangodb vector
# store, and traversal AQL). Deliberately hardcoded (no env override) so
# ingest and read paths cannot drift. It is **NOT** a paraphrase or summary
# of the original chunk. What it contains depends on the
# CONTEXTUAL_RETRIEVAL_ENABLED flag at ingest:
#
#   * `CONTEXTUAL_RETRIEVAL_ENABLED=true` (default since v1.5, MR !199):
#     dataprep populates `text` with `original_chunk + LLM-generated
#     document-context prefix` (Anthropic-style). The verbatim
#     un-contextualized chunk is preserved separately under
#     `metadata.chunk_text` for display/debug and is never read back at
#     query time. Reading the contextualized field is required so dense
#     and lexical channels index against a consistent vector-space.
#
#   * `CONTEXTUAL_RETRIEVAL_ENABLED=false`: `text` is just the verbatim
#     chunk (no prefix); the `metadata.chunk_text` field is **not written**
#     (dataprep only writes it when the flag is on).
#
# In both modes the retriever's read column is `text`. Reranker strategy
# (adaptive, slice, threshold, slice_threshold, knee_threshold) operates
# on the retrieved documents and is independent of which field the
# retriever reads.
ARANGO_TEXT_FIELD = "text"
ARANGO_EMBEDDING_FIELD = "embedding"
ARANGO_FILE_ID_FIELD = "file_id"

# How long a confirmed-good BM25 view link spec is trusted before the
# availability check re-reads the properties (#2420): drift landing AFTER a
# graph was cached good — the OKF retract cascade dropping <graph>_SOURCE, an
# operator re-link — must surface within one TTL, not silently until a
# restart. Observability cadence, not a deployment knob: 60 s costs one
# properties fetch per graph per minute.
BM25_VIEW_SPEC_RECHECK_TTL_S = 60

# CAP-1 (chat-source resolution spec): OKF chunk citations carry repo_id +
# bundle_version as FIRST-CLASS data — resolved through the okf-server batch
# identity endpoint on (graph_name, concept_id), never by parsing OKF_ graph-
# name strings downstream.
# (ADR-017 D12) the raw CAP-1 identity read is GONE from this module — the
# join rides the okf-server batch endpoint (see _resolve_identity_join
# below). No local constant names the control plane any more: the only-reader
# ratchet is pinned by tests/test_retriever_identity_join.py. The meta rows
# carry graph_name server-side (concept-meta-service.js buildMetaDoc), so the
# endpoint's join is exact per repo and NATURALLY EMPTY for legacy graphs —
# no prefix sniffing anywhere.

# Deployment default for the per-request ``fetch_k``. Mirrors the constant
# chatqna builds from the same environment variable (genieai_chatqna.py:503).
DEFAULT_RETRIEVER_FETCH_K = 20

# Ceiling for the per-candidate score vectors on a span. DERIVED FROM THE
# DEPLOYMENT rather than hard-coded: a deployment configured for more candidates
# must not be silently truncated, and one configured for fewer must not carry a
# handful of huge arrays.
#
# The fused candidate set can hold BOTH legs -- every dense candidate plus every
# BM25 candidate -- so the ceiling sums the two configured widths rather than
# reading ``fetch_k`` alone, which would cap the hybrid path below the number of
# candidates it legitimately produces.
#
# The environment variable is ``RETRIEVER_ARANGO_FETCH_K`` (read by
# retriever/config.py consumers and set in docker-compose.yaml). It is NOT
# ``RETRIEVER_FETCH_K``: that name is the chatqna-side Python CONSTANT, and a
# ceiling reading it would be pinned to its default in every deployment.
SCORE_ARRAY_CEILING = max(
    1,
    int(os.getenv("RETRIEVER_ARANGO_FETCH_K", DEFAULT_RETRIEVER_FETCH_K)) + max(0, HYBRID_BM25_CANDIDATES),
)


class QueryInstructionEmbeddingsWrapper:
    """Prefixes queries with a model-specific instruction; passages untouched.

    Covers any contrastive / instruction-tuned embedding model whose model
    card specifies an asymmetric query/passage instruction (BAAI/bge en+zh,
    intfloat/e5, hkunlp/instructor, nomic-ai/nomic-embed, …). Passages
    (``embed_documents``) pass through verbatim so dataprep ingestion via
    the shared TEI service stays prefix-free.

    Apply at the caller (retriever, chatqna) rather than at the TEI service
    layer, because the same TEI is used for ingest (passages) and retrieval
    (queries) — a service-level prefix would invert the asymmetry.
    """

    __slots__ = ("base", "instruction")

    def __init__(self, base, instruction: str):
        self.base = base
        self.instruction = instruction

    def embed_query(self, text: str):
        return self.base.embed_query(self.instruction + text)

    def embed_documents(self, texts):
        return self.base.embed_documents(texts)

    async def aembed_query(self, text: str):
        # Langchain-arangodb currently uses sync embed_query, but a future
        # upgrade could call async. Apply the prefix unconditionally so the
        # contract holds across sync/async paths.
        a = getattr(self.base, "aembed_query", None)
        if callable(a):
            result = a(self.instruction + text)
            if hasattr(result, "__await__"):
                return await result
            return result
        # Base has no async impl — fall back to sync.
        return self.embed_query(text)

    async def aembed_documents(self, texts):
        a = getattr(self.base, "aembed_documents", None)
        if callable(a):
            result = a(texts)
            if hasattr(result, "__await__"):
                return await result
            return result
        return self.embed_documents(texts)

    def __getattr__(self, name):
        # Delegate attribute access (e.g. .model_name, .dimension) to the
        # underlying embeddings so adapters that introspect still work.
        #
        # Guard against the unset-base recursion footgun: `__slots__` makes
        # `self.base` raise AttributeError when the slot is empty (e.g. a
        # subclass forgot `super().__init__(base, instruction)`). Reading
        # `self.base` here would re-enter `__getattr__("base")` and recurse
        # to `RecursionError`. `object.__getattribute__` bypasses our
        # `__getattr__` and lets us detect the missing slot cleanly.
        try:
            base = object.__getattribute__(self, "base")
        except AttributeError as e:
            raise AttributeError(
                "QueryInstructionEmbeddingsWrapper.base is unset; cannot "
                f"resolve {name!r}. A subclass likely forgot to call "
                "super().__init__(base, instruction)."
            ) from e
        try:
            return getattr(base, name)
        except AttributeError as e:
            raise AttributeError(
                f"QueryInstructionEmbeddingsWrapper has no attribute {name!r} "
                f"(wrapped base type {type(base).__name__} also lacks it)"
            ) from e


def _chunk_passes_label_filter(chunk_labels, labels_to_filter, filter_strategy):
    """Replicate the dense-path AQL label filter in Python (Contextual Retrieval Part B).

    A chunk passes when its ``chunk_labels`` satisfies the requested labels under
    the given strategy: ``AND`` = all required labels present, ``OR`` = any one.
    No requested labels (or empty) means "no filter" → always passes.
    """
    if not labels_to_filter:
        return True
    if not chunk_labels:
        return False
    if str(filter_strategy).upper() == "AND":
        return all(label in chunk_labels for label in labels_to_filter)
    return any(label in chunk_labels for label in labels_to_filter)


# Graph/collection names are interpolated into backticked AQL identifiers —
# only the character set ArangoDB itself accepts may reach that text (#501).
_GRAPH_NAME_PATTERN = re.compile(r"^[A-Za-z0-9_\-]+$")


def _validate_graph_name(graph_name, source: str) -> None:
    """Refuse a graph name that would carry AQL metacharacters into the text.

    Every graph-name source — the single-graph constant, a fan-out leg, a
    carrier name the routing probes read — funnels through here before any
    AQL is built (#501).
    """
    if not isinstance(graph_name, str) or not _GRAPH_NAME_PATTERN.fullmatch(graph_name):
        raise HTTPException(
            status_code=400,
            detail=f"Invalid graph name ({source}): {graph_name!r}. Graph names may only "
            "contain letters, digits, underscores and hyphens.",
        )


@functools.lru_cache(maxsize=1)
def _warn_traversal_query_ignored() -> None:
    """One WARN per process when a request tries to supply a traversal template."""
    logger.warning(
        "Request supplied 'traversal_query' — ignored. The traversal template is operator configuration only."
    )


def _coerce_traversal_params(input_dict: dict) -> tuple[int, int, float]:
    """Coerce the traversal parameters of a request to their AQL-safe types.

    They are interpolated into AQL text (LIMIT / FILTER clauses), so a
    request must not be able to smuggle AQL through them (#501):
    ``traversal_max_depth`` and ``traversal_max_returned`` go through the
    shared ``coerce_int`` (digit strings and whole numbers accepted,
    booleans refused) and ``traversal_score_threshold`` must be a finite
    number (booleans refused too). Anything else is a 400, never an
    interpolated clause.
    """
    depth = coerce_int(input_dict.get("traversal_max_depth", ARANGO_TRAVERSAL_MAX_DEPTH))
    returned = coerce_int(input_dict.get("traversal_max_returned", ARANGO_TRAVERSAL_MAX_RETURNED))
    if depth is None or returned is None:
        raise HTTPException(
            status_code=400,
            detail=(
                "Invalid traversal parameters: traversal_max_depth and traversal_max_returned must be "
                "integers (digit strings and whole numbers accepted)."
            ),
        )
    threshold_value = input_dict.get("traversal_score_threshold", ARANGO_TRAVERSAL_SCORE_THRESHOLD)
    if isinstance(threshold_value, bool):
        threshold = None
    else:
        try:
            threshold = float(threshold_value)
        except (TypeError, ValueError):
            threshold = None
    if threshold is None:
        raise HTTPException(
            status_code=400,
            detail="Invalid traversal parameters: traversal_score_threshold must be a finite number.",
        )
    # float() accepts NaN and ±Inf (JSON 1e999 → inf); either would be
    # interpolated into a FILTER comparison and error every traversal query
    # at runtime.
    if not math.isfinite(threshold):
        raise HTTPException(
            status_code=400,
            detail="Invalid traversal parameters: traversal_score_threshold must be a finite number.",
        )
    return depth, returned, threshold


def _escape_aql_string(value) -> str:
    """Escape a value for interpolation into an AQL string literal.

    A label is DATA, but it is interpolated into AQL TEXT: a double quote in a
    label would close the string literal and the rest of the label would be
    read as AQL. The backslash is escaped FIRST because it is AQL's own escape
    character — doubling it before the quote keeps the two escapes
    independent.
    """
    escaped = str(value).replace("\\", "\\\\").replace('"', '\\"')
    # A raw newline, CR or tab breaks the AQL string literal the same way
    # a quote does: the query errors, the except swallows it, and every
    # query scoped by the label abstains looking like an empty corpus.
    return escaped.replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t")


def _build_aql_filter_clause(labels_to_filter, filter_strategy):
    """Build the AQL ``FILTER`` clause for the given labels + strategy.

    Extracted from ``invoke`` (the consolidated ``labels_to_filter`` construction
    stays there) so the contract suite can assert the REAL clause-construction
    path — the langchain-arangodb 0.0.4 failure class was a silently-ignored
    ``filter_clause``, and this is the surface that must keep producing a real
    ``FILTER``. Returns ``""`` when no labels are requested.
    """
    if not labels_to_filter:
        return ""
    labels_array = "[" + ", ".join(f'"{_escape_aql_string(label)}"' for label in labels_to_filter) + "]"
    if filter_strategy == "AND":
        return f"FILTER (doc.chunk_labels != null) AND ({labels_array} ALL IN doc.chunk_labels)"
    if filter_strategy == "OR":
        return f"FILTER (doc.chunk_labels != null) AND ({labels_array} ANY IN doc.chunk_labels)"
    raise HTTPException(
        status_code=400,
        detail=f"Invalid filter_strategy: {filter_strategy}. Expected one of {', '.join(FILTER_STRATEGIES)}.",
    )


def _normalize_chunk_id(doc) -> str | None:
    """Normalize a chunk's identity to its bare ArangoDB ``_key``.

    Both the dense channel (langchain-arangodb sets ``Document.id = _key``) and
    the BM25 channel (``Document(id=_key)``) use the bare key, but this defends
    against the ``COLLECTION/_key`` form and a missing id so cross-channel fusion
    never mis-merges or silently drops a document.
    """
    cid = getattr(doc, "id", None)
    if cid is None:
        return None
    cid = str(cid)
    return cid.rsplit("/", 1)[-1]  # COLLECTION/_key -> _key


def _overflow_doc_ids_json(doc_ids: list[str]) -> str:
    """JSON-encode overflow doc ids for OTel span-attribute storage.

    OTel attribute values are strings/numbers/booleans/string-arrays-of-uniform-type;
    nested arrays-of-strings are not preserved consistently across exporters.
    Stable JSON-string form works on every exporter VictoriaTraces uses.
    """
    return json.dumps(doc_ids, ensure_ascii=False)


def _result_key(result: dict):
    """Return the chunk identity a retrieval result carries.

    Both legs key on the raw ``doc.id`` so ``_dense_by_id`` and the fused key
    list are built from the SAME function on the SAME Document objects -- which
    is what makes index alignment a property of the code rather than a
    coincidence. ``None`` (an unkeyable document) stays ``None`` rather than
    becoming a shared placeholder that would merge two distinct documents.

    INVARIANT the callers rely on: at most ONE retrieval result per request has
    no id. Both legs key their documents -- the BM25 leg builds
    ``Document(id=row["key"])`` from an AQL ``RETURN doc._key``, and the dense
    leg comes from langchain-arangodb, which sets ``Document.id`` to the chunk
    key -- so an unkeyable document is not a case either leg produces.

    Where it would break: ``_dense_by_id`` is a plain dict comprehension over
    the dense leg, so ``None`` is a single dict key -- two or more unkeyable
    dense documents would collapse onto it, keeping only the last score, and
    ``key in _dense_by_id`` would report ``dense_present`` true for EVERY
    unkeyable slot in the fused list. ``rrf_fuse`` does not have that hole: it
    gives each unkeyable doc a distinct ``__unkeyed_<n>`` identity, so two of
    them stay two entries there and would disagree with the dense map here.
    Recorded rather than restructured: the stated contract excludes the case, and
    adding a synthetic key to ``_result_key`` would change what
    ``rag.candidate_keys`` reports for every span.
    """
    return getattr(result.get("doc"), "id", None)


def _as_int(value, default: int = 0) -> int:
    """Coerce a request field to ``int``, falling back rather than raising.

    ``model_dump`` hands back whatever the caller serialized, so a numeric
    field can arrive as a string or as junk. Tracing must never be the reason a
    retrieval request fails, so an unparseable value degrades to ``default``.
    """
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _as_float(value, default: float = 0.0) -> float:
    """Coerce a request field to ``float``, falling back rather than raising."""
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _retrieval_parameter_attributes(input_dict: dict, base_mode: str, labels: list[str]) -> dict:
    """Retrieval-parameter half of the retriever span attributes.

    ``base_mode`` and ``labels`` are the DECODED values (post
    ``decode_filter_labels``), so the trace shows the effective search rather
    than the encoded wire form.

    Label values become digests: the taxonomy is fetched from the backend at
    runtime, so no static vocabulary exists to validate them against, and real
    labels contain spaces.

    The traversal INJECTED counters are seeded at zero here and overwritten
    after the traversal loop. A traversal that is off and a traversal that ran
    and injected nothing are therefore both recorded, and both read as zero --
    which is correct, because ``traversal_enabled`` distinguishes them. Without
    this seeding, "off" would be an absent attribute and only "on but found
    nothing" would be zero.
    """
    return {
        A["rag_search_start_base"]: base_mode,
        A["rag_search_type"]: input_dict.get("search_type") or "default",
        A["rag_fetch_k"]: _as_int(input_dict.get("fetch_k")),
        A["rag_filter_labels_enabled"]: bool(labels),
        A["rag_filter_label_count"]: len(labels),
        A["rag_filter_label_digests"]: [label_digest(label) for label in labels],
        A["traversal_enabled"]: str(input_dict.get("enable_traversal") or "").lower() == "true",
        A["traversal_max_depth"]: _as_int(input_dict.get("traversal_max_depth")),
        A["traversal_max_returned"]: _as_int(input_dict.get("traversal_max_returned")),
        A["traversal_score_threshold"]: _as_float(input_dict.get("traversal_score_threshold")),
        A["traversal_injected_docs"]: 0,
        A["traversal_injected_neighbor_items"]: 0,
        **_hybrid_configuration_attributes(base_mode),
    }


def _retrieval_score_attributes(
    keys: list[str],
    dense_by_id: dict,
    dense_present: list[bool],
    bm25_by_id: dict | None = None,
    fused: list | None = None,
) -> dict:
    """Per-candidate half of the retriever span attributes.

    EVERY array is index-aligned to ``keys``, which is the ordering the caller
    reports (the fused ordering on the hybrid path). Each leg is keyed by chunk
    id and re-expanded in that order: a chunk a leg never returned gets ``0.0``
    and ``False`` in the presence mask, never another chunk's score.

    The presence mask is what makes the two distinguishable. Without it a
    BM25-only chunk and a dense chunk that genuinely scored zero would emit the
    same value in the same slot, and a reader would have no way to know which.

    ``rag.scores.capped`` is computed from the PRE-truncation length, so it stays
    truthful after ``keys`` has been sliced.
    """
    present = list(dense_present or [])
    truncated_keys = list(keys)[:SCORE_ARRAY_CEILING]
    dense_by_id = dense_by_id or {}
    attrs = {
        A["rag_candidate_keys"]: truncated_keys,
        A["rag_scores_dense"]: [_as_float(dense_by_id.get(k)) for k in truncated_keys],
        A["rag_scores_dense_present"]: [bool(p) for p in present[:SCORE_ARRAY_CEILING]],
        A["rag_scores_capped"]: len(present) > SCORE_ARRAY_CEILING,
    }
    if bm25_by_id is not None:
        attrs[A["rag_scores_bm25"]] = [_as_float(bm25_by_id.get(k)) for k in truncated_keys]
    if fused is not None:
        attrs[A["rag_scores_fused"]] = [_as_float(s) for s in list(fused)[:SCORE_ARRAY_CEILING]]
    return attrs


def _head_cosine(a, b) -> float | None:
    """Story 1-8 MR-D — cosine(query_embedding, repo head vector).

    None on degenerate input (wrong shape / zero norm) — the caller skips
    that head rather than poisoning the routing pool with a bogus score.
    """
    if not isinstance(a, (list, tuple)) or not isinstance(b, (list, tuple)) or len(a) != len(b):
        return None
    dot = sum(x * y for x, y in zip(a, b, strict=False))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(x * x for x in b))
    if na == 0.0 or nb == 0.0:
        return None
    return dot / (na * nb)


def rrf_fuse(dense, bm25, k=HYBRID_RRF_K, dense_weight=HYBRID_DENSE_WEIGHT, lexical_weight=HYBRID_LEXICAL_WEIGHT):
    """Fuse dense + BM25 result lists via weighted Reciprocal Rank Fusion.

    Pure function — no I/O, no side effects. Each input element is
    ``{"doc": Document, "score": float}``; the chunk identity is the normalized
    ``doc.id`` (ArangoDB ``_key``). A document present in both channels receives
    both rank contributions; a document in only one receives that single
    contribution. Within a channel, duplicate identities are de-duplicated
    (best rank kept). A document whose id cannot be normalized is kept as a
    standalone entry (never dropped, never mis-merged).

    Args:
        dense: dense retrieval results (best-first).
        bm25: BM25 retrieval results (best-first).
        k: RRF ranking constant (default 60, literature standard).
        dense_weight: weight applied to the dense channel contribution.
        lexical_weight: weight applied to the BM25 channel contribution.

    Returns:
        A NEW list of ``{"doc": Document, "score": float}`` sorted by fused
        score descending.
    """
    scores: dict[str, dict] = {}
    none_counter = 0
    for channel, weight in ((dense, dense_weight), (bm25, lexical_weight)):
        seen: set[str] = set()
        rank = 0
        for item in channel:
            chunk_id = _normalize_chunk_id(item["doc"])
            if chunk_id is None:
                # Unkeyable doc: keep it standalone so it is neither dropped nor
                # mis-merged with other unkeyed docs.
                chunk_id = f"__unkeyed_{none_counter}"
                none_counter += 1
            if chunk_id in seen:
                continue  # de-dup within a channel (keep best rank)
            seen.add(chunk_id)
            rank += 1
            entry = scores.setdefault(chunk_id, {"doc": item["doc"], "score": 0.0})
            entry["score"] += weight / (k + rank)
    return sorted(scores.values(), key=lambda x: x["score"], reverse=True)


def _hybrid_configuration_attributes(search_start: str) -> dict:
    """The RRF configuration in force, read off ``rrf_fuse``'s own signature.

    Read from the function rather than re-referenced from ``config.py``:
    ``rrf_fuse`` is called without keyword arguments, so its defaults ARE the
    configuration in force, and a span that quoted the config module could
    disagree with the fusion that actually ran.

    ``rag.hybrid.enabled`` reports whether the lexical channel was ENGAGED for
    this request -- the deploy flag on AND a chunk search start -- which is the
    same condition the fusion block is guarded by. The deploy flag alone is not
    it: on an ``edge`` or ``node`` search the span would say ``true`` while no
    fusion ran at all, and one attribute is what an operator reads. The search
    start itself is recorded alongside as ``rag.search_start_base``.

    ``true`` means the channel was engaged, not that it returned anything: a
    BM25 search that found nothing, or that failed and degraded to dense-only,
    still reports ``true`` and shows up as the ABSENCE of ``rag.scores.bm25``.
    That is the distinction the flag exists to preserve -- "on, no lexical hit"
    versus "off" -- and both are recorded as an explicit boolean, never omitted.
    """
    parameters = inspect.signature(rrf_fuse).parameters
    return {
        A["rag_hybrid_enabled"]: bool(HYBRID_RETRIEVAL_ENABLED and search_start == "chunk"),
        A["rag_hybrid_dense_weight"]: float(parameters["dense_weight"].default),
        A["rag_hybrid_lexical_weight"]: float(parameters["lexical_weight"].default),
        A["rag_hybrid_rrf_k"]: int(parameters["k"].default),
    }


@OpeaComponentRegistry.register("GENIE_RETRIEVER_ARANGODB")
class GenieaiArangoRetriever(OpeaComponent):
    """A specialized retriever component derived from OpeaComponent for ArangoDB retriever services.

    Attributes:
        client (ArangoDB): An instance of the ArangoDB client for vector database operations.
    """

    def __init__(self, name: str, description: str, config: dict = None):
        super().__init__(name, ServiceType.RETRIEVER.name.lower(), description, config)

        # Cache of graph_names whose BM25 ArangoSearch view spec was confirmed
        # good (Contextual Retrieval Part B): graph_name -> the monotonic time
        # of the last spec verification. Trusted for BM25_VIEW_SPEC_RECHECK_TTL_S,
        # then re-read — drift landing after a graph was cached good surfaces
        # within one TTL.
        self._bm25_views_ensured: dict[str, float] = {}
        # graph_name -> the reported failure SIGNATURE ('missing' /
        # 'check_error', or 'drift: <reason>'); popped on a good check — a
        # recovery closes the episode, a changed signature re-fires, an
        # unchanged state never spams per request.
        self._bm25_views_warned: dict[str, str] = {}

        self._initialize_client()

        if SUMMARIZER_ENABLED:
            self._initialize_llm()

    def _initialize_llm(self):
        """Initialize the language model for summarization if enabled.

        The VLLM_MODEL_ID env wins as-is; without it, the model id is
        discovered at VLLM_ENDPOINT (with TTL cache, see core/model_cache.py)
        and fails loudly when nothing answers — never a compiled-in default.
        """
        with background_span("retriever.initialize_llm"):
            if OPENAI_API_KEY and OPENAI_CHAT_ENABLED:
                if logflag:
                    logger.debug("OpenAI API Key is set. Verifying its validity...")

                openai.api_key = OPENAI_API_KEY

                try:
                    # The probe is bounded by a client scoped to this one call,
                    # so the budget cannot reach anything built later off the
                    # same module state — the module-level ``openai.api_key``
                    # assigned just above is process-wide, and this way only the
                    # timeout stays local.
                    #
                    # Closed explicitly: the client owns an httpx connection pool
                    # that would otherwise live until the GC finaliser runs.
                    with openai.OpenAI(api_key=OPENAI_API_KEY, timeout=http_timeout(VLLM_TIMEOUT)) as probe:
                        probe.models.list()
                    if logflag:
                        logger.debug("OpenAI API Key is valid.")
                    # Budgeted but not retry-capped: this is a third-party
                    # endpoint, and MODEL_LLM_MAX_RETRIES is the shared GPU's
                    # knob, not this one's.
                    #
                    # The LLM budget, not the summarizer budget, and the two
                    # differ in what a timeout costs. That depends on the except
                    # clause below being reachable: it once read
                    # `openai.error.AuthenticationError`, and openai has no
                    # `error` attribute, so the AttributeError fired while
                    # Python was still matching and escaped instead of the
                    # `except Exception` that makes this degradation story true.
                    # This probe sits inside the
                    # `except Exception` below, so exhausting the budget leaves
                    # the summarizer uninitialised and documents come back
                    # unsummarised — degraded, not failed, which is why the
                    # shorter LLM budget is the right one here. The ChatOpenAI
                    # built just below re-raises anything but vLLM input
                    # overflow, so ITS timeout becomes a 500 on the chat
                    # request; that call takes SUMMARIZER_TIMEOUT_SECONDS.
                    self.llm = ChatOpenAI(
                        temperature=OPENAI_CHAT_TEMPERATURE,
                        model=OPENAI_CHAT_MODEL,
                        max_tokens=OPENAI_CHAT_MAX_TOKENS,
                        timeout=http_timeout(SUMMARIZER_TIMEOUT_SECONDS),
                    )
                    self._llm_model_id = OPENAI_CHAT_MODEL
                    self._llm_backend = "openai"
                except openai.AuthenticationError:
                    logger.error("OpenAI API Key is invalid.")
                except Exception as e:
                    logger.error(f"An error occurred while verifying the API Key: {e}")

            elif VLLM_ENDPOINT:
                self._init_vllm_summarizer(self._resolve_vllm_model_id())
            else:
                raise HTTPException(
                    status_code=400, detail="No LLM environment variables are set, cannot generate graphs."
                )

    def _resolve_vllm_model_id(self) -> str:
        """Return the vLLM model ID for summarization (env wins, else the
        discovered id — see core.model_cache.resolve_model_id).

        Logging is deferred to _get_llm() which logs only on model change.
        """
        return resolve_model_id(VLLM_ENDPOINT)

    def _create_vllm_client(self, model_id: str) -> ChatOpenAI:
        """Create a ChatOpenAI client targeting the vLLM endpoint."""
        return ChatOpenAI(
            openai_api_key=VLLM_API_KEY,
            openai_api_base=f"{VLLM_ENDPOINT}/v1",
            model=model_id,
            temperature=VLLM_TEMPERATURE,
            max_tokens=VLLM_MAX_NEW_TOKENS,
            top_p=VLLM_TOP_P,
            # Not LLM_TIMEOUT_SECONDS: no degradation route on this call, so
            # the ceiling stays at the openai default. See
            # core/model_http_policy.py SUMMARIZER_TIMEOUT_SECONDS.
            #
            # Imported unaliased on purpose: the AST call-site guard resolves a
            # client's timeout back to the policy constant by name, and an
            # `as` clause hides the constant from it.
            timeout=http_timeout(SUMMARIZER_TIMEOUT_SECONDS),
            max_retries=LLM_MAX_RETRIES,
        )

    def _get_llm(self) -> ChatOpenAI:
        """Return the summarizer LLM, recreating it if the auto-detected model changed.

        On each call the TTL-cached model ID is re-checked. If it differs from the
        model baked into the current client (e.g. the GPU node changed models), the
        ChatOpenAI client is recreated.
        """
        # One resolution, one degradation policy: a failed probe DEGRADES the
        # auxiliary summarizer (None → the caller skips summarization);
        # retrieval itself must never fail for it. The OpenAI-configured
        # client (different endpoint, different id) survives untouched.
        if not VLLM_ENDPOINT:
            return getattr(self, "llm", None)
        if getattr(self, "_llm_backend", None) != "vllm" and getattr(self, "llm", None) is not None:
            # OpenAI-configured client: different endpoint, different id —
            # untouched, and never probed.
            return self.llm
        try:
            current_id = self._resolve_vllm_model_id()
        except ModelDiscoveryError:
            logger.warning("Summarizer model id undiscovered — skipping summarization this call")
            return None
        if getattr(self, "_llm_backend", None) == "vllm" and current_id != getattr(self, "_llm_model_id", None):
            logger.info(f"Summarizer model changed: {self._llm_model_id} -> {current_id}, recreating client")
            self._init_vllm_summarizer(current_id)
        elif getattr(self, "llm", None) is None:
            # OpenAI init failed at boot (transient key/probe error leaves llm
            # unset): degrade to the vLLM summarizer instead of AttributeError-
            # ing on every retrieve.
            self._init_vllm_summarizer(current_id)
        return getattr(self, "llm", None)

    def _init_vllm_summarizer(self, model_id: str) -> None:
        self._llm_model_id = model_id
        self._llm_backend = "vllm"
        self.llm = self._create_vllm_client(model_id)

    def _initialize_client(self):
        """Initialize the ArangoDB connection."""
        with background_span("retriever.initialize_client"):
            self.client = ArangoClient(hosts=ARANGO_URL)
            sys_db = self.client.db(name="_system", username=ARANGO_USERNAME, password=ARANGO_PASSWORD, verify=True)

            if not sys_db.has_database(ARANGO_DB):
                sys_db.create_database(ARANGO_DB)

            self.db = self.client.db(name=ARANGO_DB, username=ARANGO_USERNAME, password=ARANGO_PASSWORD, verify=True)
            if logflag:
                logger.debug(f"Connected to ArangoDB {self.db.version()}.")

            # Verify the BM25 ArangoSearch view for the default graph (Contextual
            # Retrieval Part B). The view's single creator is dataprep, at
            # ingest — a missing view degrades dense-only, warned by the check
            # itself. Other graph_names are checked lazily in _bm25_search.
            if HYBRID_RETRIEVAL_ENABLED:
                self._check_bm25_view(ARANGO_GRAPH_NAME)

    def _check_bm25_view(self, graph_name: str) -> bool:
        """Verify the ArangoSearch BM25 view over <graph_name>_SOURCE is usable.

        The view has ONE creator — dataprep, at ingest (see ADR-017, D13);
        the retriever never writes schema. A missing view degrades the BM25
        channel fail-soft to dense-only. Missing views are re-checked on
        every request (no negative caching), so a view dataprep creates at
        its next ingest is picked up without a restart. Returns True when
        the view is available. Never raises.

        Availability is the LINK SPEC, not just the name (#2420): a view
        linked without the configured analyzer, missing fields (absent entries
        are covered by ``includeAllFields``, but an EXPLICIT per-field entry
        overrides even then), or
        standing WITHOUT its link (the debris a dropped <graph>_SOURCE leaves
        behind) answers _bm25_search with zero rows — indistinguishable from
        "no lexical hits" when only the name is checked. The spec verified
        here is what the BM25 queries need: the <graph_name>_SOURCE
        collection, the shared HYBRID_BM25_ANALYZER analyzer (env
        RETRIEVER_HYBRID_BM25_ANALYZER; extra analyzers or extra fields are
        harmless, a wrong per-field override is not), and the ``text`` +
        ``chunk_labels`` fields. A drifted view degrades dense-only with the
        same warning discipline and is never cached as good — once the view
        is dropped or re-linked to the expected spec it is picked up without
        a restart. Drift is observability, not repair: dataprep is the
        single writer and SKIPS an existing view, so it never repairs drift
        on its own (D13) — dropping the view is the operator's move.

        A confirmed-good spec is trusted for BM25_VIEW_SPEC_RECHECK_TTL_S and
        re-read after that: drift landing AFTER a graph was cached good
        surfaces within one TTL, not silently until a restart. Each verdict
        KIND ('missing' / 'drift' / 'check_error') is reported once per
        EPISODE — a good check closes the episode, so a same-kind failure
        after a recovery re-announces — and a changed drift reason re-fires
        within an episode (a different diagnosis for the operator); an
        unchanged state never spams per request.
        """
        verified_at = self._bm25_views_ensured.get(graph_name)
        if verified_at is not None and (time.monotonic() - verified_at) < BM25_VIEW_SPEC_RECHECK_TTL_S:
            return True

        view_name = f"{graph_name}_BM25_VIEW"
        collection = f"{graph_name}_SOURCE"
        try:
            # ONE fetch answers existence AND spec (#2420): db.view() returns
            # the view's properties and raises ViewGetError (HTTP 404) when
            # the view is absent — no separate views() listing round trip.
            properties = self.db.view(view_name) or {}
            link = (properties.get("links") or {}).get(collection)
            drift = None
            if not link:
                drift = f"no link on '{collection}'"
            elif HYBRID_BM25_ANALYZER not in (link.get("analyzers") or []):
                # Membership, not list equality: extra analyzers (or another
                # order) still answer every query with the required one —
                # drift is the analyzer's ABSENCE, like the fields below.
                drift = f"required analyzer '{HYBRID_BM25_ANALYZER}' not in analyzers {link.get('analyzers')}"
            else:
                # One loop over the queried fields, two halves of different
                # reach. The OVERRIDE half runs ALWAYS (#2475): an EXPLICIT
                # field entry wins over the link's analyzers even under
                # includeAllFields — the shortcut covers only ABSENT entries
                # — so a wrong override zeroes BM25 rows just the same. An
                # entry carrying no analyzers of its own (an EMPTY dict {},
                # the exact shape dataprep writes) links the field with the
                # link's analyzers — kept safe by the membership check above.
                # The MISSING-ENTRY half stays behind the includeAllFields
                # gate: behind the flag the shortcut genuinely covers absent
                # entries; without it an absent entry leaves the field
                # UNINDEXED — zero BM25 rows — and is drift.
                for _field in (ARANGO_TEXT_FIELD, "chunk_labels"):
                    _entry = (link.get("fields") or {}).get(_field)
                    if _entry is None:
                        if not link.get("includeAllFields"):
                            drift = f"missing fields [{_field}]"
                            break
                        continue
                    _override = _entry.get("analyzers") if isinstance(_entry, dict) else None
                    if _override and HYBRID_BM25_ANALYZER not in _override:
                        drift = f"field '{_field}' overrides its analyzers to {_override}"
                        break
            if drift:
                # The memory holds the reported SIGNATURE (kind + drift
                # reason): a changed reason is a different diagnosis for the
                # operator and re-fires.
                _signature = f"drift: {drift}"
                if self._bm25_views_warned.get(graph_name) != _signature:
                    self._bm25_views_warned[graph_name] = _signature
                    logger.warning(
                        f"BM25 view '{view_name}' is linked with a drifted spec ({drift}) — "
                        f"degrading to dense-only for '{collection}'. Dataprep skips an existing "
                        f"view (the single writer, ADR-017 D13): drop or re-link the view to "
                        f"restore the channel — the retriever never writes schema."
                    )
                return False
            # Cache on success only (timestamped: re-read after the TTL). A
            # failure leaves the graph uncached so the next request retries
            # instead of dying silently.
            self._bm25_views_ensured[graph_name] = time.monotonic()
            # A recovery closes the episode: the next failure re-announces
            # instead of being suppressed by the stale first-episode memory.
            self._bm25_views_warned.pop(graph_name, None)
            return True
        except Exception as e:
            # ViewGetError (HTTP 404) = the view is absent — the "missing"
            # verdict (dataprep creates it at ingest), not a check failure:
            # same once-per-episode WARNING as before, re-checked per request.
            if getattr(getattr(e, "response", None), "status_code", None) == 404:
                if self._bm25_views_warned.get(graph_name) != "missing":
                    self._bm25_views_warned[graph_name] = "missing"
                    logger.warning(
                        f"BM25 view '{view_name}' does not exist yet (dataprep creates it at ingest) — "
                        f"degrading to dense-only for '{collection}'."
                    )
                return False
            # Same once-per-episode reporting discipline as the missing-view
            # warning: an ArangoDB outage must not log one ERROR per hybrid
            # request. The check itself keeps re-running (not cached).
            if self._bm25_views_warned.get(graph_name) != "check_error":
                self._bm25_views_warned[graph_name] = "check_error"
                logger.error(f"Failed to check BM25 view '{view_name}': {e}")
            return False

    def _bm25_search(
        self,
        query: str,
        graph_name: str,
        n: int,
        labels_to_filter: list,
        filter_strategy: str,
        aql_filter_clause: str = "",
    ) -> list:
        """Run a BM25 lexical search over the chunk view (Contextual Retrieval Part B).

        Returns the same shape as the dense search: ``[{"doc": Document, "score": float}]``.
        Candidates are filtered by the same ``chunk_labels`` clause as the dense
        path (``aql_filter_clause``, injected pre-``LIMIT`` to preserve in-category
        recall); the Python ``_chunk_passes_label_filter`` is a defense-in-depth
        safety net on the already-filtered rows. ``doc.id`` is the chunk ``_key`` so RRF can
        match identities across channels. Never raises — logs and returns [].
        """
        if not self._check_bm25_view(graph_name):
            # View absent or drifted — dense-only, without querying a broken
            # view; the availability check reported which verdict, once.
            return []
        view_name = f"{graph_name}_BM25_VIEW"

        aql = f"""
            FOR doc IN `{view_name}`
                SEARCH ANALYZER(doc.{ARANGO_TEXT_FIELD} IN TOKENS(@query, @analyzer), @analyzer)
                {aql_filter_clause}
                LET _bm25_score = BM25(doc)
                SORT _bm25_score DESC
                LIMIT @n
                RETURN {{
                    "key": doc._key,
                    "text": doc.{ARANGO_TEXT_FIELD},
                    "chunk_labels": doc.chunk_labels,
                    "score": _bm25_score
                }}
        """
        bind_vars = {"query": query, "analyzer": HYBRID_BM25_ANALYZER, "n": n}

        results = []
        try:
            cursor = self.db.aql.execute(aql, bind_vars=bind_vars)
            for row in cursor:
                chunk_labels = row.get("chunk_labels")
                if not _chunk_passes_label_filter(chunk_labels, labels_to_filter, filter_strategy):
                    continue
                doc = Document(
                    id=row.get("key"),
                    page_content=row.get("text") or "",
                    # chunk_key preserved in metadata so it survives the
                    # retriever->chatqna handoff (langchain mangles Document.id
                    # to a UUID). chatqna's reranker_selection span reads it for
                    # retrieval eval. file_ids is resolved uniformly downstream.
                    metadata={"chunk_labels": chunk_labels or [], "chunk_key": row.get("key")},
                )
                results.append({"doc": doc, "score": float(row.get("score") or 0.0)})
        except Exception as e:
            logger.error(f"BM25 search failed on view '{view_name}': {e}")
        return results

    def check_health(self) -> bool:
        """Checks the health of the retriever service."""
        with background_span("retriever.check_health"):
            if logflag:
                logger.debug("[ check health ] start to check health of ArangoDB")
            try:
                version = self.db.version()
                if logflag:
                    logger.debug(f"[ check health ] Successfully connected to ArangoDB {version}!")
                return True
            except Exception as e:
                logger.error(f"[ check health ] Failed to connect to ArangoDB: {e}")
                return False

    def fetch_neighborhoods(
        self,
        db: StandardDatabase,
        keys: list[str],
        graph_name: str,
        search_start: str,
        query_embedding: list[float],
        collection_name: str,
        traversal_max_depth: int,
        traversal_max_returned: int,
        traversal_score_threshold: float,
        traversal_query: str,
        distance_strategy: str,
    ) -> dict[str, Any]:
        """Fetch the neighborhoods of matched documents from an ArangoDB graph.
        This method retrieves neighborhoods of documents based on a specified graph traversal
        strategy, distance scoring, and other parameters. It supports different starting points
        for the traversal, such as "chunk", "edge", or "node".

        If `traversal_query` is provided, it will override the default traversal behavior.

        Args:
            db (StandardDatabase): The ArangoDB database instance.
            keys (list[str]): A list of document keys to search for.
            graph_name (str): The name of the graph to traverse.
            search_start (str): The starting point for the traversal. Options are "chunk", "edge", or "node".
            query_embedding (list[float]): The embedding vector used for similarity scoring.
            collection_name (str): The name of the collection containing the documents.
            traversal_max_depth (int): The maximum depth for the graph traversal.
            traversal_max_returned (int): The maximum number of results to return per traversal.
            traversal_score_threshold (float): The minimum score threshold for including results.
            traversal_query (str): A custom traversal query to override the default behavior.
            distance_strategy (str): The distance scoring strategy. Options are "COSINE" or "EUCLIDEAN_DISTANCE".
        Returns:
            dict[str, Any]: A dictionary where keys are document keys and values are their neighborhoods.
        Raises:
            HTTPException: If an invalid distance strategy is provided.
        Notes:
            - The function dynamically constructs an AQL query based on the input parameters.
            - If `logflag` is enabled, the constructed query and bind variables are logged.
        """

        traversal_start = time.time()

        if traversal_max_depth < 1:
            traversal_max_depth = 1

        if traversal_max_returned < 1:
            traversal_max_returned = 1

        score_func = ""
        sort_order = ""

        if distance_strategy == "COSINE":
            score_func = "COSINE_SIMILARITY"
            sort_order = "DESC"
        elif distance_strategy == "EUCLIDEAN_DISTANCE":
            score_func = "L2_DISTANCE"
            sort_order = "ASC"
        else:
            raise HTTPException(
                status_code=400,
                detail=f"Invalid distance strategy: {distance_strategy}. Expected 'COSINE' or 'EUCLIDEAN_DISTANCE'.",
            )

        # sub_query = ""
        neighborhoods = {}

        # Configure threading #

        max_workers = ARANGO_TRAVERSAL_CONCURRENT_BATCHES

        if max_workers > 4:
            logger.error(
                f"[Arango Traversal] ARANGO_TRAVERSAL_CONCURRENT_BATCHES={max_workers} "
                f"is above the safe cap (4). Capping to 4."
            )
            max_workers = 4

        if max_workers < 1:
            logger.error(
                f"[Arango Traversal] ARANGO_TRAVERSAL_CONCURRENT_BATCHES={max_workers} is invalid. Defaulting to 1."
            )
            max_workers = 1

        if max_workers == 1:
            logger.info("[Arango Traversal] Running in single-query mode (no threading).")

            bind_vars = {
                "@collection": collection_name,
                "keys": keys,
            }

            sub_query = self._build_subquery(
                graph_name=graph_name,
                search_start=search_start,
                query_embedding=query_embedding,
                traversal_max_depth=traversal_max_depth,
                traversal_max_returned=traversal_max_returned,
                traversal_score_threshold=traversal_score_threshold,
                traversal_query=traversal_query,
                distance_strategy=distance_strategy,
                score_func=score_func,
                sort_order=sort_order,
                bind_vars=bind_vars,
                collection_name=collection_name,
            )

            query = f"""
                FOR key IN @keys
                    LET doc = DOCUMENT(@@collection, key)

                    LET neighborhood = (
                        {sub_query}
                    )

                    RETURN {{[doc._key]: neighborhood}}
            """

            cursor = db.aql.execute(query, bind_vars=bind_vars)

            for doc in cursor:
                neighborhoods.update(doc)

            traversal_finish = time.time()

            if logflag:
                logger.info(f"Graph traversal completion time: {traversal_finish - traversal_start:4f} seconds")

            return neighborhoods

        logger.info(f"[Arango Traversal] Running threaded mode with {max_workers} workers for {len(keys)} keys.")

        def run_for_single_key(single_key: str):

            bind_vars = {
                "@collection": collection_name,
                "keys": [single_key],  # ONLY one key
            }

            # Subquery for single key
            sub_query = self._build_subquery(
                graph_name=graph_name,
                search_start=search_start,
                query_embedding=query_embedding,
                traversal_max_depth=traversal_max_depth,
                traversal_max_returned=traversal_max_returned,
                traversal_score_threshold=traversal_score_threshold,
                traversal_query=traversal_query,
                distance_strategy=distance_strategy,
                score_func=score_func,
                sort_order=sort_order,
                bind_vars=bind_vars,
                collection_name=collection_name,
            )

            # Query for 1 key
            query = f"""
                LET key = @keys[0]
                LET doc = DOCUMENT(@@collection, key)

                LET neighborhood = (
                    {sub_query}
                )

                RETURN {{[doc._key]: neighborhood}}
            """

            cursor = db.aql.execute(query, bind_vars=bind_vars)
            return next(cursor)

        with ThreadPoolExecutor(max_workers=max_workers) as executor:
            futures = {executor.submit(run_for_single_key, k): k for k in keys}

            for future in as_completed(futures):
                key = futures[future]
                try:
                    result = future.result()
                    neighborhoods.update(result)
                except Exception as e:
                    logger.error(f"[Threaded Traversal] Error for key {key}: {e}")

        traversal_finish = time.time()

        if logflag:
            logger.info(f"Graph traversal completion time: {traversal_finish - traversal_start:4f} seconds")

        return neighborhoods

    def _build_subquery(
        self,
        graph_name,
        search_start,
        query_embedding,
        traversal_max_depth,
        traversal_max_returned,
        traversal_score_threshold,
        traversal_query,
        distance_strategy,
        score_func,
        sort_order,
        bind_vars,
        collection_name,
    ):
        """
        Builds the AQL sub-query exactly as your original code did.
        Moved into a helper to reuse it for threading.
        """

        if traversal_query:
            sub_query = traversal_query.format(
                graph_name=graph_name,
                traversal_max_depth=traversal_max_depth,
                traversal_max_returned=traversal_max_returned,
                traversal_score_threshold=traversal_score_threshold,
                ARANGO_EMBEDDING_FIELD=ARANGO_EMBEDDING_FIELD,
                ARANGO_TEXT_FIELD=ARANGO_TEXT_FIELD,
            )

            if "@query_embedding" in sub_query:
                bind_vars["query_embedding"] = query_embedding

            return sub_query

        # ----------------------------
        # search_start == "chunk"
        # ----------------------------
        if search_start == "chunk":
            bind_vars["query_embedding"] = query_embedding

            # 1-8g-l: bound the worst case. The legacy query scored a
            # 1024-dim cosine on EVERY depth-1 LINKS_TO edge of every seed
            # entity (indonesia: 1,046,217 edges → >60s, leg abandoned) and
            # materialized edge.text for EVERY passing candidate before the
            # final LIMIT 3. The per-hop LIMIT caps edge visits per seed
            # entity; the post-FILTER LIMIT caps text materialization.
            edge_cap_clause = (
                f"\n                            LIMIT {ARANGO_TRAVERSAL_MAX_EDGES_PER_NODE}"
                if ARANGO_TRAVERSAL_MAX_EDGES_PER_NODE and ARANGO_TRAVERSAL_MAX_EDGES_PER_NODE > 0
                else ""
            )

            return f"""
                LET raw = (
                    FOR node IN 1..1 INBOUND doc `{graph_name}_HAS_SOURCE`
                        FOR node2, edge IN 1..{traversal_max_depth} ANY node `{graph_name}_LINKS_TO`{edge_cap_clause}
                            LET score = {score_func}(edge.{ARANGO_EMBEDDING_FIELD}, @query_embedding)
                            FILTER score >= {traversal_score_threshold}

                            RETURN {{
                                score: score,
                                text: edge.{ARANGO_TEXT_FIELD}
                            }}
                )

                FOR item IN raw
                    SORT item.score {sort_order}
                    LIMIT {traversal_max_returned}
                    RETURN item.text
            """

        # ----------------------------
        # search_start == "edge"
        # ----------------------------
        elif search_start == "edge":
            return f"""
                LET chunk = DOCUMENT(`{graph_name}_SOURCE`, doc.source_id)

                RETURN {{
                    "chunk_text": (chunk ? chunk.{ARANGO_TEXT_FIELD} : null),
                    "file_id": (chunk ? chunk.{ARANGO_FILE_ID_FIELD} : null)
                }}
            """

        # ----------------------------
        # search_start == "node"
        # ----------------------------
        elif search_start == "node":
            bind_vars["query_embedding"] = query_embedding

            # 1-8g-l: same per-hop edge cap as the chunk mode above.
            node_cap_clause = (
                f"\n                    LIMIT {ARANGO_TRAVERSAL_MAX_EDGES_PER_NODE}"
                if ARANGO_TRAVERSAL_MAX_EDGES_PER_NODE and ARANGO_TRAVERSAL_MAX_EDGES_PER_NODE > 0
                else ""
            )

            return f"""
                FOR node, edge IN 1..{traversal_max_depth} ANY doc `{graph_name}_LINKS_TO`
                    OPTIONS {{ bfs: true, uniqueVertices: "global" }}{node_cap_clause}

                    LET score = {score_func}(edge.{ARANGO_EMBEDDING_FIELD}, @query_embedding)

                    FILTER score >= {traversal_score_threshold}

                    SORT score {sort_order}
                    LIMIT {traversal_max_returned}

                    LET chunk = DOCUMENT(`{graph_name}_SOURCE`, edge.source_id)

                    RETURN MERGE(
                        {{}},
                        {{
                            [ edge.{ARANGO_TEXT_FIELD} ] : {{
                                "chunk_text": (chunk ? chunk.{ARANGO_TEXT_FIELD} : null),
                                "file_id": (chunk ? chunk.{ARANGO_FILE_ID_FIELD} : null)
                            }}
                        }}
                    )
            """

        # Fallback
        return ""

    def generate_summarization_prompt(self, query: str, text: str) -> str:
        """Generate a summarization prompt based on the provided query and text.
        This method creates a structured prompt to summarize a document retrieved
        through vector similarity matching. The summarization is guided by the
        provided query and optionally leverages a 'RELATED INFORMATION' section
        within the document to enhance relevance.

        Args:
            query (str): The query string used as the foundation for the summary.
            text (str): The document text to be summarized.
        Returns:
            str: A formatted prompt string instructing how to summarize the document.
        """

        return f"""
            I've performed vector similarity on the following
            query to retrieve most relevant documents: '{query}'

            Each Document retrieved may have a 'RELATED INFORMATION' section.

            Summarize the Document below using the query as the foundation to your summary.

            Discard any unrelated information that is not relevant to the query.

            If the Document has a 'RELATED INFORMATION' section, use it to help you summarize the Document.

            The document is as follows:

            ------
            {text}
            ------

            Provide a summary to include all content relevant to the query, using the
            RELATED INFORMATION section (if provided) as needed.

            Your summary:
        """

    async def invoke(
        self, input: ChatCompletionRequest | RetrievalRequest | RetrievalRequestArangoDB | GenieEmbedDoc
    ) -> list:
        """Process the retrieval request and return relevant documents.

        This is the legacy single-graph entry point. The actual extraction
        lives in `_extract_for_graph` so the fan-out orchestrator (Story 1.1)
        can call it once per authorized graph with the per-leg `graph_name`
        passed explicitly — no Pydantic mutation, no behavioral change to
        this path (ADR-039 D8: legacy byte-identical).
        """
        if logflag:
            logger.debug(input)

        start = time.time()

        from tracing import get_tracer

        tracer = get_tracer("retriever.arangodb")
        span = tracer.start_span("retriever.hybrid_search")
        span.set_attribute("rag.search_mode", ARANGO_SEARCH_MODE)
        span.set_attribute("rag.top_k", input.k if hasattr(input, "k") else 0)
        # embedding.backend (vocabulary-registered; code review 2026-11-18):
        # the span names the ACTIVE backend — the backend that will actually
        # serve this query, not the requested one. In the vllm-without-endpoint
        # misconfiguration embeddings_backend_active() fails soft to TEI, and
        # stamping the requested name here would make every trace lie about
        # which embedder ran (verification round-2 N3; the reranker fix has
        # the same ordering: fail-soft first, then stamp).
        span.set_attribute(
            A["embedding_backend"],
            resolve_embedding_backend() if embeddings_backend_active() else "tei",
        )
        _query_id = query_id_from_baggage()
        if _query_id:
            span.set_attribute(QUERY_ID_KEY, _query_id)

        try:
            #################
            # Process Input #
            #################

            input_dict = input.model_dump(exclude_none=True)

            # DATA CONTRACT: decode filter labels AND authorized graph set
            # from search_start BEFORE any search_start reads. chatqna encodes
            # both segments in search_start because the OPEA framework drops
            # custom fields between mega-service nodes. Story 1.0b
            # (LG-5 launch gate) proves graph_names survives this boundary.
            # See core/label_contract.py for the format + full documentation.
            from core.label_contract import decode, decode_no_legacy

            _search_start_raw = str(input_dict.get("search_start", "chunk"))
            _base_mode, _encoded_labels, _encoded_graphs = decode(_search_start_raw)
            # Raw carrier stashed BEFORE the restore: invoke_fanout decodes the
            # ::sticky: segment from THIS key — reading search_start after the
            # restore below would always see the bare mode and drop the
            # conversation's continuity set (review 2026-10-29, round 3).
            input_dict["_search_start_raw"] = _search_start_raw
            input_dict["search_start"] = _base_mode  # restore base mode
            if _encoded_labels:
                input_dict["_encoded_filter_labels"] = _encoded_labels
            # graph_names (Story 1.0b/1.1): default [] = single-graph legacy
            # behavior; when chatqna encodes a non-empty set, the fan-out path
            # traverses exactly those graphs.
            input_dict["_encoded_graph_names"] = _encoded_graphs
            # no_legacy (Story 1.1): the okf_only signal — when True the
            # legacy ARANGO_GRAPH_NAME fallback is REFUSED (okf_only means OKF
            # only; the resolved Open Question, 2026-10-06). Default False =
            # byte-identical legacy behavior.
            _exclude_legacy = decode_no_legacy(_search_start_raw)
            input_dict["_exclude_legacy"] = _exclude_legacy
            span.set_attribute("okf.fanout.exclude_legacy", _exclude_legacy)

            # Request-scoped validation at the INGRESS, before either path
            # dispatches (#501): the fan-out legs wrap every extraction in an
            # except-Exception → zero-hit-leg, so a 400 raised inside a leg
            # would surface as a 200 with empty results, not the refusal the
            # contract promises. Both the carrier graph names and the numeric
            # traversal parameters are validated here once; the downstream
            # checks (_extract_for_graph, invoke_fanout) stay as
            # defense-in-depth for direct callers.
            for _carrier_graph in _encoded_graphs:
                _validate_graph_name(_carrier_graph, "request carrier")
            _coerce_traversal_params(input_dict)

            # Emitted UNCONDITIONALLY, above the `if _encoded_labels:` branch
            # below. Putting it inside that branch would set nothing at all on
            # every label-free query -- most production traffic, and precisely
            # the case where "did the filter silently not apply?" is the
            # question being asked of the trace.
            for _key, _value in _retrieval_parameter_attributes(input_dict, _base_mode, _encoded_labels).items():
                span.set_attribute(_key, _value)

            query = input_dict.get("input", input_dict.get("text"))
            if logflag:
                logger.info(f"Retriever Input Dict: {input_dict}")

            if not query:
                logger.error("Query is empty. Please provide a valid query.")
                return []

            # STORY 1.1/1.4/1.5 — additive fan-out branch.
            #
            # Two shapes the retriever must handle smoothly (David, 2026-09-21):
            #   A: legacy single graph only (no carrier) — the carrier-decoded
            #      list is empty, fan-out does NOT engage, the legacy
            #      single-graph path runs unchanged against ARANGO_GRAPH_NAME.
            #   B: legacy graph PLUS one or more OKF graphs (the fan-out shape)
            #      — the carrier carries the legacy graph as the first element +
            #      N OKF graph names (Wave R5 chatqna forwards
            #      GRAPH + OKF_<repo>_v<N>). Fan-out engages with the FULL set,
            #      including the legacy graph as one leg. Every entry is
            #      treated equally — the carrier is the single source of truth.
            #
            # Empty carrier → legacy single-graph (case A).
            # ≥1 graph → fan-out engages (case B).
            if _fanout_should_engage(_encoded_graphs, fanout_enabled=FANOUT_ENABLED):
                try:
                    # `invoke_fanout` is a MODULE-level orchestrator taking the
                    # retriever explicitly (shipped that way in 18b34cd13; the
                    # internal `_invoke_leg(self, ...)` call is module-style
                    # too). The former `self.invoke_fanout(...)` raised
                    # AttributeError on the first-ever live fan-out (2026-10-06
                    # local build smoke) — no test exercised this branch with a
                    # carrier, which is why it stayed latent. Fixed at the call
                    # site; the pinned orchestrator body is untouched.
                    return await invoke_fanout(
                        self,
                        input=input,
                        input_dict=input_dict,
                        encoded_graph_names=_encoded_graphs,
                    )
                except Exception:
                    span.end()
                    raise
            # No carrier → legacy single-graph default (case A) — or the
            # okf_only refusal (Story 1.1). The tail is extracted so the
            # refusal contract is unit-testable without a live DB.
            # NOTE: `graph_name = ARANGO_GRAPH_NAME` here is the legacy
            # free-form-only contract; case B always hits the fan-out branch
            # above because `_encoded_graphs` is non-empty. The chatqna
            # forwarder MUST send `[ARANGO_GRAPH_NAME, OKF_<repo>_v<N>, ...]`
            # in its carrier whenever it wants the legacy graph included; the
            # retriever never falls back to ARANGO_GRAPH_NAME when ≥1 graph is
            # encoded.
            return await _legacy_single_graph_or_refuse(
                self,
                input_dict=input_dict,
                input=input,
                query=query,
                start_time=start,
                span=span,
                exclude_legacy=_exclude_legacy,
            )
        except Exception:
            span.end()
            raise

    @staticmethod
    def _traversal_skip_reason(graph_name, vector_db, elapsed_s, budget_s):
        """1-8g-l — decide whether the graph traversal must sit this leg out.

        Returns None when the traversal may run, else a human-readable reason:
        the graph-size gate (LINKS_TO edges above ARANGO_TRAVERSAL_MAX_LINKS —
        live: indonesia 1,046,217 edges could not finish inside the 8s leg
        budget, ever) or an exhausted leg budget. A count failure is NOT a
        skip (legacy behavior: traverse and let the budget bound it).
        """
        links_cap = ARANGO_TRAVERSAL_MAX_LINKS
        if links_cap and links_cap > 0:
            try:
                links_count = vector_db.db.collection(f"{graph_name}_LINKS_TO").count()
            except Exception as e:
                logger.info(
                    f"Traversal size-gate count failed (continuing with traversal) — graph={graph_name}, error={e}"
                )
                links_count = None
            if links_count is not None and links_count > links_cap:
                return f"<GRAPH>_LINKS_TO count {links_count} > ARANGO_TRAVERSAL_MAX_LINKS {links_cap}"
        if budget_s < 0.5:
            return f"leg budget exhausted (elapsed {elapsed_s:.2f}s, remaining {budget_s:.2f}s)"
        return None

    async def _extract_for_graph(
        self,
        *,
        graph_name: str,
        input_dict: dict,
        input,
        query: str,
        start_time: float,
        span,
        legacy_unbounded: bool = False,
    ) -> list:
        """Run the full extraction body (vector search → BM25 hybrid →
        traversal → final response assembly) against a SPECIFIC graph.

        Extracted from `invoke()` (Story 1.0/1.1) so the fan-out orchestrator
        can call it once per authorized graph without mutating Pydantic models.
        The single-graph legacy path passes `graph_name = input.graph_name or
        ARANGO_GRAPH_NAME`; the per-leg path passes the leg's resolved name.
        Behavior is byte-identical between the two call sites (the per-leg
        site simply substitutes the graph_name argument the legacy path derived
        from the request).
        """
        try:
            embedding = input.embedding if isinstance(input.embedding, list) else None
            search_start = input_dict.get("search_start", ARANGO_SEARCH_START)
            search_mode = input_dict.get("search_mode", ARANGO_SEARCH_MODE)
            enable_traversal = input_dict.get("enable_traversal", ARANGO_TRAVERSAL_ENABLED)
            enable_summarizer = input_dict.get("enable_summarizer", SUMMARIZER_ENABLED)
            distance_strategy = input_dict.get("distance_strategy", ARANGO_DISTANCE_STRATEGY)
            use_approx_search = input_dict.get("use_approx_search", ARANGO_USE_APPROX_SEARCH)
            num_centroids = input_dict.get("num_centroids", ARANGO_NUM_CENTROIDS)
            traversal_max_depth, traversal_max_returned, traversal_score_threshold = _coerce_traversal_params(
                input_dict
            )
            # The traversal TEMPLATE is operator configuration
            # (ARANGO_TRAVERSAL_QUERY). Never accept one from the request: the
            # template is interpolated into AQL text, so a caller-supplied
            # value is an AQL injection surface (#501).
            traversal_query = ARANGO_TRAVERSAL_QUERY
            if input_dict.get("traversal_query"):
                # Log ONCE per process: a client that always sends the field
                # would otherwise emit one WARN per retrieval request.
                _warn_traversal_query_ignored()

            filter_data = input_dict.get("context", {})
            # Same normalization as the deployment value, so both paths accept
            # the same spellings.
            filter_strategy = input_dict.get("filter_strategy", ARANGO_FILTER_STRATEGY).strip().upper()

            # The scope of the request. The labels encoded in search_start
            # (parsed at the top of invoke, stored in
            # input_dict["_encoded_filter_labels"]) are the scope the chatqna
            # resolved against the live hierarchy — see the DATA CONTRACT
            # comment near model_dump() above. When they are present they ARE
            # the request's scope; the context is the fallback for a caller
            # that encodes nothing.
            _encoded_labels = input_dict.pop("_encoded_filter_labels", [])
            # Built by the SAME rule the chatqna applies: the service labels are
            # the filter when they exist, the category filters on its own. A
            # union of both would widen the service scope to the whole
            # category.
            labels_to_filter = list(_encoded_labels) if _encoded_labels else build_filter_labels(filter_data)

            # CONSTRUCT THE AQL FILTER CLAUSE
            aql_filter_clause = _build_aql_filter_clause(labels_to_filter, filter_strategy)

            if labels_to_filter and logflag:
                logger.debug(f"Applying filter strategy '{filter_strategy}' with labels: {labels_to_filter}")

            if not graph_name:
                raise HTTPException(
                    status_code=400,
                    detail="Graph name is empty. Please provide a valid graph name.",
                )

            # graph_name is interpolated into backticked collection names in
            # AQL text — accept only the character set ArangoDB itself allows
            # for graph/collection names, so no AQL metacharacter can ride in
            # on it (#501).
            _validate_graph_name(graph_name, "extraction")

            if search_start == "node":
                collection_name = f"{graph_name}_ENTITY"
            elif search_start == "edge":
                collection_name = f"{graph_name}_LINKS_TO"
            elif search_start == "chunk":
                collection_name = f"{graph_name}_SOURCE"
            else:
                raise HTTPException(
                    status_code=400,
                    detail=f"Invalid search_start value: {search_start}. Expected 'node', 'edge', or 'chunk'.",
                )

            if logflag:
                logger.debug(
                    f"Graph name: {graph_name}, Start Collection name: "
                    f"{collection_name}, label filter clause: {aql_filter_clause}"
                )

            #################
            # Validate Data #
            #################

            if not self.db.has_graph(graph_name):
                # #2081 F5c — name the COUNT, never the inventory: the full
                # graph list is a deployment fingerprint an error log must not
                # carry. (The count still walks the graph list — the win here
                # is the echo, not the traversal.)
                graphs_on_server = len(self.db.graphs())
                logger.error(f"Graph '{graph_name}' does not exist in ArangoDB. Graphs on server: {graphs_on_server}")
                return []

            v_col_exists = self.db.graph(graph_name).has_vertex_collection(collection_name)
            e_col_exists = self.db.graph(graph_name).has_edge_collection(collection_name)

            if not (v_col_exists or e_col_exists):
                collection_names = set()
                for e_d in self.db.graph(graph_name).edge_definitions():
                    collection_names.add(e_d["edge_collection"])
                    collection_names.update(e_d["from_vertex_collections"])  # list of source vertex collections
                    collection_names.update(e_d["to_vertex_collections"])  # list of destination vertex collections

                m = (
                    f"Collection '{collection_name}' does not exist in graph "
                    f"'{graph_name}'. Collections: {collection_names}"
                )
                logger.error(m)
                return []

            collection = self.db.collection(collection_name)
            collection_count = collection.count()

            if collection_count == 0:
                logger.error(f"Collection '{collection_name}' is empty.")
                return []

            if collection_count < num_centroids:
                m = (
                    f"Collection '{collection_name}' has fewer documents "
                    f"({collection_count}) than the number of centroids "
                    f"({num_centroids}). Please adjust the number of centroids."
                )
                logger.error(m)
                return []

            ################################
            # Retrieve Embedding Dimension #
            ################################

            if isinstance(embedding, (list, tuple)) and len(embedding) > 0:
                # The query embedding is already in scope — derive the dimension
                # from it and skip the collection.random() probe entirely (the
                # probe reads an arbitrary document on every request otherwise).
                dimension = len(embedding)
                logger.debug(
                    f"Embedding dimension derived from the query embedding — dimension={dimension}, "
                    f"collection={collection_name}"
                )
            else:
                # Legacy no-embedding path: probe a stored document to learn the
                # collection's embedding dimension.
                random_doc = collection.random()
                random_doc_id = random_doc["_id"]
                sample_embedding = random_doc.get(ARANGO_EMBEDDING_FIELD)

                if not sample_embedding:
                    logger.error(f"Document '{random_doc_id}' is missing field '{ARANGO_EMBEDDING_FIELD}'.")
                    return []

                if not isinstance(sample_embedding, list):
                    logger.error(f"Document '{random_doc_id}' has a non-list embedding field, found {type(embedding)}.")
                    return []

                dimension = len(sample_embedding)

                if dimension == 0:
                    logger.error(f"Document '{random_doc_id}' has an empty embedding field.")
                    return []

            if embeddings_backend_active():
                # GPU vLLM embeddings (Task-14 mirror; ROCm path) — FIRST in
                # the ladder, ahead of the OpenAI-API and TEI branches. The
                # vLLM pooling endpoint is OpenAI-compatible
                # (POST /v1/embeddings {model, input} → data[].embedding;
                # spike-verified on the ROCm venue), so the client shape is
                # the same OpenAIEmbeddings the OpenAI-API branch below
                # builds. check_embedding_ctx_length=False is REQUIRED:
                # bge-large is not tiktoken-tokenizable and langchain's
                # default tokenization path silently mangles the input.
                #
                # Query instruction (MR !968 review): the previous comment
                # here claimed get_query_instruction() "returns None for
                # bge" — it does NOT. The built-in table in
                # core/embedding_query_prefix.py carries
                # "BAAI/bge-large-en-v1.5" ->
                # "Represent this sentence for searching relevant passages: ",
                # so the query was encoded RAW here while the TEI branch
                # below installed the prefix. bge is contrastive: the QUERY
                # side must carry the instruction, the PASSAGE side must not
                # (dataprep writes the passages raw). A raw query lands in
                # the wrong half of the embedding space — silent retrieval
                # quality loss on the ROCm venue, where this branch is the
                # live one. Mirror the TEI branch: the wrapper prefixes
                # embed_query and passes embed_documents through verbatim.
                embeddings = build_vllm_embeddings("BAAI/bge-large-en-v1.5")
                _query_instruction = get_query_instruction(resolved_embed_model("BAAI/bge-large-en-v1.5"))
                if _query_instruction:
                    embeddings = QueryInstructionEmbeddingsWrapper(embeddings, _query_instruction)
                logger.info(
                    f"[ embed-backend ] retriever embeddings → vLLM "
                    f"({EMBEDDING_VLLM_ENDPOINT}, model {resolved_embed_model('BAAI/bge-large-en-v1.5')})"
                )
            elif OPENAI_API_KEY and OPENAI_EMBED_MODEL and OPENAI_EMBED_ENABLED:
                # OpenAI embeddings are not contrastive / instruction-tuned —
                # get_query_instruction(OPENAI_EMBED_MODEL) returns None for
                # any OpenAI model id, so the wrapper is never installed here.
                # Shared embedding budget: this client is otherwise unbounded,
                # and the retrieval request it serves has no deadline of its own.
                #
                # No max_retries here on purpose. MODEL_LLM_MAX_RETRIES exists to
                # cap the retry ladder of a contended shared GPU, and this
                # branch talks to the OpenAI API instead, where the dominant
                # transient failure is a 429 that the SDK's own retry handling
                # exists to absorb. An operator setting the knob to 0 for a busy
                # vLLM node would silently turn that off here as well.
                embeddings = OpenAIEmbeddings(
                    model=OPENAI_EMBED_MODEL,
                    dimensions=dimension,
                    timeout=http_timeout(EMBEDDING_TIMEOUT),
                )
            elif TEI_EMBEDDING_ENDPOINT and HF_TOKEN:
                # #1381: bounded at the hub client underneath, NOT via a
                # constructor kwarg. langchain_huggingface's
                # HuggingFaceEndpointEmbeddings is a pydantic model whose
                # accepted field set depends on the pinned version; an
                # unrecognised ``timeout`` kwarg raises ValidationError at
                # construction — which, on the remote-GPU path this branch
                # selects, would 500 every retrieval request. The clients the
                # class builds for itself (huggingface_hub InferenceClient /
                # AsyncInferenceClient) default to timeout=None — requests
                # then waits forever on a wedged /embed connection behind the
                # shared gateway — and both re-read their ``timeout``
                # attribute per request, so harden_hub_embed_clients can set
                # the deadline post-construction on those objects. Before
                # #1381 this branch was the last unbounded model call in the
                # overlay (recorded as vendored-client debt in
                # OVERRIDES.yaml / build-patches/comps_http_budget_debt.py).
                embeddings = HuggingFaceEndpointEmbeddings(
                    model=TEI_EMBEDDING_ENDPOINT,
                    task="feature-extraction",
                    huggingfacehub_api_token=HF_TOKEN,
                )
                hardened = harden_hub_embed_clients(embeddings)
                # The TEI branch builds a fresh client per graph extraction, so
                # the bound-applied line is logged ONCE per process — a
                # per-request info line for a static attribute assignment would
                # flood the log on the default topology.
                global _HUB_EMBED_BUDGET_LOGGED
                if hardened and not _HUB_EMBED_BUDGET_LOGGED:
                    _HUB_EMBED_BUDGET_LOGGED = True
                    logger.info(
                        f"[ embed-budget ] retriever TEI embed clients bounded at "
                        f"{HUB_EMBED_TIMEOUT_SECONDS:.0f}s per call ({', '.join(hardened)}) "
                        f"— was unbounded (#1381)"
                    )
                # Issue #1035 (generalized): contrastive / instruction-tuned
                # embedding models expect a query-side prefix at inference
                # (per their model card) to preserve the query/passage
                # asymmetry. Apply at the caller (here + chatqna) rather than
                # at the shared TEI service so dataprep ingestion (passages)
                # stays prefix-free.
                _query_instruction = get_query_instruction(TEI_EMBED_MODEL)
                if _query_instruction:
                    embeddings = QueryInstructionEmbeddingsWrapper(embeddings, _query_instruction)
            else:
                embeddings = HuggingFaceBgeEmbeddings(model_name=TEI_EMBED_MODEL)
                # Issue #1035: HuggingFaceBgeEmbeddings already prepends its
                # own query_instruction (default: "Represent this question
                # for searching relevant passages: ") inside embed_query().
                # Clear it so the wrapper's instruction is the sole prefix
                # applied — otherwise the local-fallback path double-prefixes.
                # Duck-type via attribute presence (conftest replaces the
                # langchain class with a MagicMock instance, so isinstance
                # checks are unreliable in tests).
                _query_instruction = get_query_instruction(TEI_EMBED_MODEL)
                if _query_instruction:
                    # Order matters: clear the langchain default BEFORE
                    # wrapping. Reordering these two lines hits the
                    # QueryInstructionEmbeddingsWrapper.__slots__ guard
                    # (wrapper has only `base` and `instruction`; setting
                    # `query_instruction` post-wrap raises AttributeError).
                    if hasattr(embeddings, "query_instruction"):
                        embeddings.query_instruction = ""
                    embeddings = QueryInstructionEmbeddingsWrapper(embeddings, _query_instruction)

            try:
                vector_db = ArangoVector(
                    embedding=embeddings,
                    embedding_dimension=dimension,
                    database=self.db,
                    collection_name=collection_name,
                    embedding_field=ARANGO_EMBEDDING_FIELD,
                    text_field=ARANGO_TEXT_FIELD,
                    distance_strategy=distance_strategy,
                    num_centroids=num_centroids,
                    search_type=search_mode,
                )
            except Exception as e:
                logger.error(f"Error during ArangoVector initialization: {e}")

                return []

            ######################
            # Compute Similarity #
            ######################

            if embedding is None:
                try:
                    embedding = embeddings.embed_query(query)
                except Exception as e:
                    logger.error(f"Failed to embed query text: {e}")
                    return []

            try:
                if input.search_type == "similarity_score_threshold":
                    # Find documents whose vector embeddings are similar to a query
                    # embedding and also return how similar they are.
                    # Returns a list like: [(doc1, 0.92), (doc2, 0.89), ...]
                    docs_and_similarities = await vector_db.asimilarity_search_with_relevance_scores(
                        query=query,
                        embedding=embedding,
                        k=input.k,
                        score_threshold=input.score_threshold,
                        use_approx=use_approx_search,
                        filter_clause=aql_filter_clause if search_start == "chunk" else "",
                    )
                    search_res = [{"doc": doc, "score": score} for doc, score in docs_and_similarities]
                elif input.search_type == "mmr":
                    # Find diverse but still relevant documents — useful when you want
                    # the results to not just be similar, but also not all the same.
                    # Balances similarity to the query and diversity between results.
                    # k: how many results to return
                    # fetch_k: how many top candidates to consider
                    # lambda_mult: the balance between similarity (high relevance) and novelty (diversity)
                    results = await vector_db.amax_marginal_relevance_search(
                        query=query,
                        embedding=embedding,
                        k=input.k,
                        fetch_k=input.fetch_k,
                        lambda_mult=input.lambda_mult,
                        use_approx=use_approx_search,
                        filter_clause=aql_filter_clause if search_start == "chunk" else "",
                    )
                    # MMR doesn't return scores — use relevance scores as fallback
                    docs_and_scores = await vector_db.asimilarity_search_with_relevance_scores(
                        query=query,
                        embedding=embedding,
                        k=input.k,
                        use_approx=use_approx_search,
                        filter_clause=aql_filter_clause if search_start == "chunk" else "",
                    )
                    score_map = {id(doc): score for doc, score in docs_and_scores}
                    search_res = [{"doc": doc, "score": score_map.get(id(doc), 0.0)} for doc in results]

                else:
                    # Default vector search — use relevance scores variant to get scores
                    docs_and_scores = await vector_db.asimilarity_search_with_relevance_scores(
                        query=query,
                        embedding=embedding,
                        k=input.k,
                        use_approx=use_approx_search,
                        filter_clause=aql_filter_clause if search_start == "chunk" else "",
                    )
                    search_res = [{"doc": doc, "score": score} for doc, score in docs_and_scores]

            except Exception as e:
                logger.error(f"Error during similarity search: {e}")
                return []

            # Defense-in-depth label filter on the DENSE results.
            # langchain-arangodb's filter_clause can be silently ignored in some
            # versions, letting wrong-label chunks through the dense path.
            # chunk_labels is stored in langchain Document metadata at ingest,
            # so dense docs carry it — re-apply _chunk_passes_label_filter.
            if labels_to_filter and search_res:
                search_res = [
                    r
                    for r in search_res
                    if _chunk_passes_label_filter(
                        (r["doc"].metadata or {}).get("chunk_labels", []),
                        labels_to_filter,
                        filter_strategy,
                    )
                ]

            # Snapshot the DENSE leg unconditionally, once the dense search and
            # the label filter have both settled. Deliberately ABOVE the hybrid
            # block: when HYBRID_RETRIEVAL_ENABLED is off, a snapshot
            # taken inside it would leave the variable undefined on every
            # non-hybrid request.
            _dense_by_id = {_result_key(r): _as_float(r.get("score")) for r in search_res}
            _scores_emitted = False

            # Hybrid BM25 + RRF fusion (Contextual Retrieval Part B)
            # Opt-in lexical (BM25) channel over <GRAPH>_SOURCE.text fused with
            # the dense results via weighted Reciprocal Rank Fusion. Runs BEFORE
            # the empty-check so a BM25 hit can rescue a dense-empty result (the
            # exact case lexical search excels at). OFF is a true no-op (the
            # whole block is skipped). Only applies to a chunk search start.
            dense_count = len(search_res) if search_start == "chunk" else None
            bm25_count = None
            if HYBRID_RETRIEVAL_ENABLED and search_start == "chunk":
                try:
                    bm25_n = max(int(input.k), HYBRID_BM25_CANDIDATES)
                    bm25_res = self._bm25_search(
                        query=query,
                        graph_name=graph_name,
                        n=bm25_n,
                        labels_to_filter=labels_to_filter,
                        filter_strategy=filter_strategy,
                        # The clause is CHUNK-scoped (it filters chunk
                        # labels): the whole BM25 leg is chunk-gated
                        # above, and the dense legs carry the same gate.
                        # Widening one without the others would feed a
                        # chunk-level clause to a view that has no
                        # chunks — silently empty, not loudly wrong.
                        aql_filter_clause=aql_filter_clause,
                    )
                    bm25_count = len(bm25_res)
                    if bm25_res:
                        _fused_all = rrf_fuse(search_res, bm25_res)
                        # The fused order drives EVERY array. rrf_fuse returns a
                        # new, de-duplicated, re-sorted list that can contain
                        # BM25-only chunks the dense leg never saw, so emitting
                        # the pre-fusion dense list beside it would make index i
                        # of two attributes describe different chunks.
                        _fused_keys = [_result_key(r) for r in _fused_all]
                        _bm25_by_id = {_result_key(r): _as_float(r.get("score")) for r in bm25_res}
                        for _key, _value in _retrieval_score_attributes(
                            keys=_fused_keys,
                            dense_by_id=_dense_by_id,
                            dense_present=[key in _dense_by_id for key in _fused_keys],
                            bm25_by_id=_bm25_by_id,
                            fused=[_as_float(r.get("score")) for r in _fused_all],
                        ).items():
                            span.set_attribute(_key, _value)
                        _scores_emitted = True
                        search_res = _fused_all[: int(input.k)]
                        logger.info(f"Hybrid RRF fusion: {len(search_res)} documents after fusing dense + BM25.")
                except Exception as e:
                    # Graceful degradation: never let the hybrid channel break the request.
                    logger.error(f"Hybrid BM25+RRF fusion failed, falling back to dense-only: {e}")

            if search_start == "chunk":
                # 1-8f3 instrumentation (the asthma-query mystery, David
                # 2026-10-10): a leg returned 0 documents at default log level
                # with NO signal why — the per-request filter inputs and
                # per-channel row counts were debug-only. Log both at INFO.
                logger.info(
                    f"Extraction summary — graph={graph_name}, dense={dense_count}, "
                    f"bm25={bm25_count}, fused={len(search_res)}, "
                    f"labels={labels_to_filter or []}, filter_strategy={filter_strategy}"
                )

            if not search_res:
                logger.info("No documents found.")
                return []

            if not _scores_emitted:
                _dense_keys = [_result_key(r) for r in search_res]
                for _key, _value in _retrieval_score_attributes(
                    keys=_dense_keys,
                    dense_by_id=_dense_by_id,
                    dense_present=[True] * len(_dense_keys),
                ).items():
                    span.set_attribute(_key, _value)

            logger.info(f"Found {len(search_res)} documents.")
            logger.info(f"Search results after similarity search: {search_res}")

            # Retrieve file_id for each chunk using AQL (search_start == 'chunk')
            if search_start == "chunk":
                # ONE batched AQL for all chunks (was: one round-trip PER chunk
                # — 20 sequential queries per leg, x9 fan-out legs; measured as
                # a real share of per-leg latency 2026-10-06).
                chunk_ids = [r["doc"].id for r in search_res if r["doc"].id]
                if chunk_ids:
                    aql = f"""
                        FOR doc IN `{collection_name}`
                            FILTER doc._key IN @chunk_ids
                            RETURN {{key: doc._key, file_id: doc.{ARANGO_FILE_ID_FIELD}}}
                    """
                    file_id_by_key = {
                        row["key"]: row["file_id"]
                        for row in self.db.aql.execute(aql, bind_vars={"chunk_ids": chunk_ids})
                    }
                    for r in search_res:
                        cid = r["doc"].id
                        if cid:
                            fid = file_id_by_key.get(cid)
                            r["doc"].metadata["file_ids"] = [fid] if fid else []
                    # CAP-1 identity enrichment (#2412, ADR-017 D12): resolve
                    # repo_id + bundle_version through the okf-server batch
                    # identity endpoint (join on graph_name + concept_id —
                    # first-class data, no graph-name parsing). Additive and
                    # failure-isolated: an endpoint problem leaves the chunk's
                    # metadata untouched exactly as before — the same
                    # graceful-degradation contract as the hybrid channel
                    # above; it never breaks the leg.
                    try:
                        # #2412 (ADR-017 D12) — the identity join rides the
                        # okf-server batch endpoint (the per-row fenced gate
                        # stack, per-row anti-oracle); the raw AQL join is
                        # gone. An endpoint failure lands in the SAME except
                        # the raw read sat behind — chunk identity left
                        # as-is, the leg never breaks.
                        identity_by_key = _resolve_identity_join(graph_name, file_id_by_key)
                        _apply_identity_enrichment(search_res, identity_by_key)
                    except Exception as e:
                        logger.error(f"OKF identity enrichment failed (chunk identity left as-is): {e}")
                logger.info(f"Adding file id metadata after similarity search: {search_res}")

            #######################################################################
            # Traverse Source Documents (based on ARANGO_TRAVERSAL_ENABLED value) #
            #######################################################################

            if enable_traversal:
                # 1-8g-l: the traversal must never starve the leg. Two bounds
                # replace the old fire-and-pray call (whose overruns let
                # _invoke_leg abandon the WHOLE leg — discarding its already-
                # fused vector documents; live 2026-10-11 that starved 9/9
                # chat answers on the Indonesia graph):
                #   (a) the SIZE GATE — graphs above ARANGO_TRAVERSAL_MAX_LINKS
                #       skip the traversal entirely (their fused vector results
                #       stand alone; healthy graphs keep graph enrichment);
                #   (b) the SUB-BUDGET — the traversal gets the leg's remaining
                #       time minus a reserve, runs on its own thread, and an
                #       overrun CONTINUES without enrichment instead of
                #       poisoning the leg.
                keys = [r["doc"].id for r in search_res]
                if legacy_unbounded:
                    # D8 byte-identical tail: the LEGACY single-graph path
                    # predates the fan-out bounds and must not inherit them —
                    # a dark-mode citizen query against a large legacy corpus
                    # would silently lose graph enrichment to a per-leg budget
                    # that was never its contract (review 2026-10-29). The
                    # size gate + sub-budget are a fan-out PER-LEG contract.
                    skip_reason = None
                    budget_s = None
                else:
                    elapsed_s = time.time() - start_time
                    budget_s = FANOUT_PER_GRAPH_TIMEOUT_MS / 1000.0 - elapsed_s - TRAVERSAL_BUDGET_RESERVE_S
                    skip_reason = self._traversal_skip_reason(
                        graph_name=graph_name, vector_db=vector_db, elapsed_s=elapsed_s, budget_s=budget_s
                    )
                neighborhoods = None
                if skip_reason:
                    logger.info(
                        f"Fan-out traversal skipped — graph={graph_name}: {skip_reason}; "
                        f"the fused vector results stand alone"
                    )
                else:
                    try:
                        # DW-424: deliberately NOT _EXTRACTION_POOL. This runs
                        # on the running loop's default executor — a per-leg
                        # loop here (the legacy path's main loop runs it to
                        # completion, no abandonment) — and nesting it on the
                        # bounded pool would let concurrent leg threads crowd
                        # traversals out (enrichment lost to the budget).
                        neighborhoods = await asyncio.wait_for(
                            asyncio.to_thread(
                                self.fetch_neighborhoods,
                                db=vector_db.db,
                                keys=keys,  # A list of ids
                                graph_name=graph_name,
                                search_start=search_start,
                                query_embedding=embedding,
                                collection_name=collection_name,
                                traversal_max_depth=traversal_max_depth,
                                traversal_max_returned=traversal_max_returned,
                                traversal_score_threshold=traversal_score_threshold,
                                traversal_query=traversal_query,
                                distance_strategy=distance_strategy,
                            ),
                            timeout=budget_s,
                        )
                    except TimeoutError:  # py3.11: asyncio.TimeoutError IS builtin TimeoutError
                        neighborhoods = None
                        logger.warning(
                            f"Fan-out traversal exceeded its leg budget ({budget_s:.2f}s) — "
                            f"continuing WITHOUT graph enrichment; graph={graph_name}"
                        )
                    except Exception as e:
                        neighborhoods = None
                        logger.warning(
                            f"Fan-out traversal failed — continuing WITHOUT graph "
                            f"enrichment; graph={graph_name}, error={e}"
                        )

                _injected_docs = 0
                _injected_neighbor_items = 0
                if neighborhoods:
                    logger.info(f"Results after fetching neighborhood: {neighborhoods}")
                    for r in search_res:
                        neighborhood = neighborhoods.get(r["doc"].id)

                        if not neighborhood:
                            continue

                        # Counted AFTER the empty-neighborhood guard, so these are
                        # documents that actually received injected content -- not
                        # documents the traversal was merely asked about.
                        # (merge note: kept at the guarded loop's level from
                        # 1-8g-l so a failed traversal stays zeros — main's
                        # tracing contract — without the None.get crash.)
                        _injected_docs += 1
                        _injected_neighbor_items += len(neighborhood) if isinstance(neighborhood, (list, tuple)) else 1

                        # Common header for added related info
                        r["doc"].page_content += "\n------\nRELATED INFORMATION:\n------\n"

                        if search_start == "chunk":
                            # neighborhood may be a list or other structure
                            r["doc"].page_content += str(neighborhood)

                        elif search_start == "edge":
                            # neighborhood is expected to be a list with one
                            # dict: [{ "chunk_text": ..., "file_id": ... }]

                            first = neighborhood[0] if isinstance(neighborhood, list) and neighborhood else None
                            if isinstance(first, dict):
                                # first may contain 'chunk_text' and 'file_id' keys directly
                                chunk_text = first.get("chunk_text")
                                file_id = first.get("file_id")
                            else:
                                # fallback: if it's nested like { edge_text: { "chunk_text": ..., "file_id": ... } }
                                chunk_text = None
                                file_id = None
                                if isinstance(first, dict):
                                    inner = next(iter(first.values()), None)
                                    if isinstance(inner, dict):
                                        chunk_text = inner.get("chunk_text")
                                        file_id = inner.get("file_id")

                            if chunk_text:
                                r["doc"].page_content += str(chunk_text)
                            if file_id:
                                r["doc"].metadata["file_ids"] = r["doc"].metadata.get("file_ids", []) + [file_id]

                        else:
                            # search_start == 'node'
                            # neighborhood: list of dicts, each with single key mapping to inner dict:
                            # e.g. [{ edge_text: { "chunk_text": ..., "file_id": ... } }, ...]
                            first_item = neighborhood[0] if isinstance(neighborhood, list) and neighborhood else None
                            inner = None

                            if isinstance(first_item, dict):
                                # normally it's a dict mapping edge_text -> {...}
                                inner = next(iter(first_item.values()), None)
                            elif isinstance(first_item, list):
                                # defensive: if it's a nested list (older bug) take first element
                                maybe = first_item[0] if first_item else None
                                if isinstance(maybe, dict):
                                    inner = next(iter(maybe.values()), None)

                            if isinstance(inner, dict):
                                chunk_text = inner.get("chunk_text")
                                file_id = inner.get("file_id")
                                if chunk_text:
                                    r["doc"].page_content += str(chunk_text)
                                if file_id:
                                    r["doc"].metadata["file_ids"] = r["doc"].metadata.get("file_ids", []) + [file_id]

                span.set_attribute(A["traversal_injected_docs"], _injected_docs)
                span.set_attribute(A["traversal_injected_neighbor_items"], _injected_neighbor_items)
                logger.info(f"Added neighborhoods to {len(search_res)} documents.")

            ################################
            # Summarize Results (optional) #
            ################################

            if enable_summarizer:
                # Track overflow attribution across the per-chunk loop so a
                # single ingest with N overflows surfaces N+ids, not a single
                # boolean. Operators triage via VictoriaTraces; count + ids let
                # them pick the right docs to re-ingest with chunk-size overrides.
                overflow_count = 0
                overflow_doc_ids: list[str] = []
                for r in search_res:
                    prompt = self.generate_summarization_prompt(query, r["doc"].page_content)
                    try:
                        res = self._get_llm().invoke(prompt)
                        summarized_text = res.content
                    except Exception as _e_sum:
                        # Fail-loud on vLLM context overflow: skip summarization
                        # rather than bubble a 500 to the chatqna orchestrator.
                        # Shared classifier lives in dataprep (aggregates str(),
                        # openai body dict, httpx response body, aiohttp message).
                        # "string too long" was removed (over-broad — fires on
                        # tool_calls[id] oversize, not just context overflow).
                        from dataprep.genieai_dataprep_arangodb import _is_vllm_input_overflow

                        if _is_vllm_input_overflow(_e_sum):
                            logger.warning(
                                f"Summarizer skipped: vLLM context overflow for {r['doc'].id!r}: "
                                f"{type(_e_sum).__name__}: {str(_e_sum)[:200]}"
                            )
                            overflow_count += 1
                            # The chunk identity contract: prefer `metadata["chunk_key"]`
                            # which the code at L~1387 ensures is populated for EVERY
                            # doc (dense + BM25 channels). Falls back to `doc.id`
                            # (langchain raw id which may be a UUID), then to a
                            # stable "unknown" sentinel — never `str(None)` which
                            # would surface as the literal string "None" in the
                            # OTel attribute and mislead operator triage.
                            _chunk_key = (
                                (r["doc"].metadata.get("chunk_key") if r["doc"].metadata else None)
                                or getattr(r["doc"], "id", None)
                                or "unknown"
                            )
                            overflow_doc_ids.append(str(_chunk_key))
                            continue
                        raise
                    logger.info(f"Summarized {r['doc'].id}")

                    r["doc"].page_content = summarized_text
                # Emit cumulative attribution ONCE per ingest (cheap; one OTel
                # attribute write per ingest instead of N per overflow).
                if overflow_count:
                    with suppress(Exception):
                        span.set_attribute("retriever.summarizer.input_too_long", True)
                        span.set_attribute("retriever.summarizer.overflow_count", overflow_count)
                        span.set_attribute(
                            "retriever.summarizer.overflow_doc_ids",
                            _overflow_doc_ids_json(overflow_doc_ids),
                        )

            ##################################################################
            # Attach Chunk Embeddings (for adaptive reranking)                #
            ##################################################################
            # When adaptive reranking is requested, expose each chunk's stored
            # embedding. langchain already returns the embedding field in the
            # search-result metadata, so read it directly — no extra ArangoDB
            # round-trip and no chunk-key matching. The retriever microservice
            # assembles these into an ordered chunk_embeddings list for the reranker.
            reranking_strategy = input_dict.get("reranking_strategy", os.getenv("RERANKING_STRATEGY", "adaptive"))
            # Preserve chunk_key in metadata for ALL docs (dense + BM25) so it
            # survives the retriever->chatqna handoff (langchain mangles
            # Document.id to a UUID). BM25 sets it at construction; dense
            # (langchain) may expose it via metadata["_key"]; else fallback to
            # the (possibly mangled) .id. chatqna's reranker_selection span reads
            # this for retrieval eval (see _emit_reranker_selection_span).
            if search_res:
                for r in search_res:
                    md = r["doc"].metadata or {}
                    if not md.get("chunk_key"):
                        md["chunk_key"] = md.get("_key") or r["doc"].id
                    r["doc"].metadata = md

            if reranking_strategy == "adaptive" and search_res:
                for r in search_res:
                    metadata = r["doc"].metadata or {}
                    # The chunk embedding is in the search-result metadata (langchain
                    # returns it via embedding_field). Read it directly; fall back to an
                    # AQL lookup by _key if it is absent.
                    emb = metadata.pop(ARANGO_EMBEDDING_FIELD, None)
                    if not (isinstance(emb, list) and emb):
                        chunk_key = r["doc"].id
                        if chunk_key and "/" in str(chunk_key):
                            chunk_key = str(chunk_key).rsplit("/", 1)[-1]
                        if chunk_key:
                            try:
                                aql = (
                                    f"FOR doc IN `{collection_name}` FILTER doc._key == @k"
                                    f" RETURN doc.{ARANGO_EMBEDDING_FIELD}"
                                )
                                emb = next(iter(self.db.aql.execute(aql, bind_vars={"k": chunk_key})), [])
                            except Exception as e:
                                logger.error(f"[ADAPTIVE] AQL fetch failed for {chunk_key}: {e}")
                                emb = []
                    r["doc"].metadata["chunk_embedding"] = emb if isinstance(emb, list) and emb else []
                    logger.info(
                        f"[ADAPTIVE] doc_id={r['doc'].id!r} meta_keys={list(metadata.keys())} "
                        f"chunk_emb_len={len(r['doc'].metadata['chunk_embedding'])}"
                    )
                logger.info(f"Attached chunk embeddings for {len(search_res)} chunks (adaptive reranking)")

            # Echo the query embedding via metadata so the microservice propagates
            # it to the reranker (adaptive novelty scoring needs the query vector).
            if search_res:
                search_res[0]["doc"].metadata["query_embedding"] = embedding

            if logflag:
                logger.debug(f"Final results of retrievers/src/integrations/arangodb_genieai.py: {search_res}")

            ################################
            #  Returning Powerful Results  #
            ################################

            finish = time.time()
            if logflag:
                logger.info(f"Retreiver logic completion time: {finish - start_time:.4f} seconds")

            span.set_attribute("rag.chunk_count", len(search_res))
            return search_res
        finally:
            span.end()


# ─── Story 1.0/1.1/1.4/1.5 — additive multi-graph fan-out ─────────────────────────
# EVERY helper below is ADDITIVE — the single-graph legacy path (invoke +
# _extract_for_graph above) runs byte-identical when _encoded_graph_names is
# empty or single-element (Decision D: graceful bypass of the zero-OKF-graph
# case; ADR-039 D8 invariant).
#
# The graph name maintains parity AND RELATIONSHIP with the ingested OKF repo
# (David, 2026-09-20): the retriever's "graph exists" check is the lens through
# which the chat path knows the repo's current serving reality — workingGraphName
# on the okf-server side names the graph BORN for the version being built, and
# versioned serving names (OKF_<slug>_v<N>) are the FKs the fan-out carries.


async def _legacy_single_graph_or_refuse(self, *, input_dict, input, query, start_time, span, exclude_legacy):
    """Tail of `invoke()` (Story 1.1): the fan-out did NOT engage (empty
    carrier) — either run the legacy single-graph extraction against
    ARANGO_GRAPH_NAME (case A, byte-identical), or REFUSE it when the carrier
    carries the `::no_legacy:` signal (okf_only literally means OKF only — the
    resolved Open Question, 2026-10-06).

    The refusal returns [] (zero hits from any graph) with an INFO log naming
    the reason — fail-closed, never a silent legacy fallback. The span is
    ended here on the refusal path (the extraction path ends it in
    `_extract_for_graph`'s finally block, byte-identical to pre-1.1).
    """
    if exclude_legacy:
        # CustomLogger.log_message(level, msg) — NO extra=/structured kwargs
        # (live-caught 2026-10-06: extra= raised TypeError out of a handler).
        # Context goes inline in the message, house f-string style.
        logger.info(
            f"retriever.legacy.excluded — okf_only refuses the legacy free-form corpus "
            f"(exclude_legacy=True, refused_graph_name={ARANGO_GRAPH_NAME})"
        )
        span.end()
        return []
    results = await self._extract_for_graph(
        graph_name=ARANGO_GRAPH_NAME,
        input_dict=input_dict,
        input=input,
        query=query,
        start_time=start_time,
        span=span,
        legacy_unbounded=True,  # D8: the legacy tail keeps its pre-fan-out behavior
    )
    # Story 1.0 provenance contract — "EVERY retrieval hit must carry
    # graph_name, repo_id, concept_id". The fan-out path attaches at fusion;
    # the legacy tail never did (live-probed 2026-10-06: legacy hits came
    # back with graph_name=None). Additive metadata only — the extraction
    # itself (search behavior, ordering, shapes) is untouched.
    return _attach_provenance(results, ARANGO_GRAPH_NAME)


def _fanout_should_engage(encoded_graph_names, fanout_enabled: bool = True) -> bool:
    """Decide whether the additive fan-out path engages (Decision D).

    David, 2026-09-21: the retriever must work smoothly in BOTH shapes —
    A: legacy single graph only (no carrier, default ARANGO_GRAPH_NAME),
       → the carrier-decoded list is empty, fan-out does not engage,
       → legacy single-graph path runs unchanged against ARANGO_GRAPH_NAME.
    B: legacy graph PLUS one or more OKF graphs (the fan-out shape),
       → the carrier carries the legacy graph as the first element +
         N OKF graph names (Wave R5 chatqna forwards GRAPH + OKF_<repo>_v<N>),
       → fan-out engages with the FULL set (including the legacy graph as
         one leg). The legacy graph contributes its hits through the same
         fan-out pipeline — the chatqna doesn't have to think about which
         graph is "default" vs "OKF"; the carrier is the single source of
         truth and the retriever treats every entry equally.

    Empty list → legacy single-graph (case A). Anything ≥1 → fan-out
    engages (case B). The chat-side `fanout_enabled` flag lets Wave R4
    keep the feature off in places where it hasn't been validated
    end-to-end yet (matches RETRIEVER_FANOUT_ENABLED default).
    """
    if not fanout_enabled:
        return False
    if not encoded_graph_names:
        return False
    return len(encoded_graph_names) >= 1


def _attach_provenance(items, graph_name, repo_id=None):
    """Attach per-leg provenance to each result item (Story 1.0 — fusion-time).

    Pure function — no I/O. `concept_id` is the chunk's `file_id` (the
    content-only-chunking invariant — chunk `file_id == concept_id`, see
    ingest-service.js:1109) and is preserved verbatim from chunk metadata.
    `repo_id` and `bundle_version` (CAP-1) arrive as chunk metadata from the
    leg's identity enrichment join (the okf-server batch endpoint) — the wholesale `dict(metadata)`
    copy carries them without this attacher knowing their names. The legacy
    `repo_id` parameter stays for the Story 1.2 chat-side resolver path;
    nothing passes it today. Missing items are skipped
    silently (zero-hit per missing graph is the orchestrator's job, not
    this attacher's).
    """
    out = []
    for item in items or []:
        doc = item.get("doc") if isinstance(item, dict) else None
        metadata = getattr(doc, "metadata", None) if doc is not None else None
        metadata = metadata or {}
        concept_id = metadata.get("file_id") or metadata.get("concept_id")
        prov = dict(metadata)
        prov["graph_name"] = graph_name
        if repo_id is not None:
            prov["repo_id"] = repo_id
        if concept_id is not None and "concept_id" not in prov:
            prov["concept_id"] = concept_id
        if doc is not None and hasattr(doc, "metadata"):
            with contextlib.suppress(Exception):
                # pydantic models may be frozen; the enriched item still
                # carries the provenance dict.
                doc.metadata = prov
        out.append(item)
    return out


def _merge_per_graph_results(per_graph_results, k: int) -> list:
    """Cross-graph 2-level RRF (Story 1.5 — Level-2 only; Level-1 is
    per-graph rrf_fuse inside each leg's _extract_for_graph call).

    Pure function — no I/O, no DB. Re-keys by `(graph_name, chunk_id)`
    rather than `(chunk_id)` alone: a chunk_id can theoretically exist in
    two graphs (cloned repos); the (graph_name, chunk_id) pair is the
    canonical citation handle. Provenance (`graph_name`, `repo_id`,
    `concept_id`) survives fusion because each fused entry keeps the per-leg
    doc reference.

    Missing / empty per-graph lists are skipped (zero-hit per missing graph
    is the orchestrator's job).
    """
    fused: dict[tuple[str, str], dict] = {}
    for graph_name, items in per_graph_results:
        rank = 0
        seen: set[str] = set()
        for item in items or []:
            doc = item.get("doc") if isinstance(item, dict) else None
            chunk_id = _normalize_chunk_id(doc) if doc is not None else None
            if chunk_id is None:
                chunk_id = f"__unkeyed_{len(fused)}"
            key = (graph_name, chunk_id)
            if key in seen:
                continue
            seen.add(key)
            rank += 1
            entry = fused.setdefault(key, {"doc": item.get("doc"), "score": 0.0})
            entry["score"] += 1.0 / (HYBRID_RRF_K + rank)
    return [sorted_items for sorted_items in sorted(fused.values(), key=lambda x: x["score"], reverse=True)][: int(k)]


async def _invoke_leg(self, graph_name, input_dict, input, query):
    """Single fan-out leg — the SAME extraction as the legacy single-graph
    path, driven by `_extract_for_graph` with the per-leg `graph_name`.

    No Pydantic mutation. The per-leg call passes the resolved graph name
    explicitly; the helper does not need to read or mutate `input.graph_name`.
    Per-leg exceptions and timeouts return [] (Decision E: zero-hit per
    missing graph, ADR-039 D8).

    Each leg gets its OWN span: `_extract_for_graph` unconditionally sets
    attributes on and ends the span it is given (its contract since the
    extraction was pulled out of `invoke()`), so passing `span=None` crashed
    EVERY leg with `'NoneType' object has no attribute 'end'` — after the
    search had already found hits (live-caught 2026-10-06: legs=9,
    succeeded=0, fused=0). The legacy single-graph path is untouched — it
    still passes `invoke()`'s real span.
    """
    import asyncio

    from tracing import get_tracer

    span = get_tracer("retriever.fanout").start_span("retriever.fanout.leg")
    span.set_attribute("okf.fanout.leg.graph_name", graph_name)
    leg_started = time.time()
    logger.info(f"Fan-out leg start — graph_name={graph_name}")

    # The extraction is SYNCHRONOUS-blocking work (python-arango calls) inside
    # an async wrapper. Awaited directly, one big repo stalled the ENTIRE event
    # loop — every other leg, the timeout, and health checks queued behind it,
    # and `wait_for(2s)` could never fire (live 2026-10-06: legs ran 46-94s
    # under a 2000ms timeout). Run the coroutine on its OWN thread/loop so the
    # main loop stays responsive; on timeout the awaiting task returns at the
    # deadline and the worker thread is abandoned in the background (its result
    # is discarded — the leg counts as zero-hit per Decision E). DW-424: the
    # abandoned thread occupies the dedicated extraction pool, NOT the shared
    # default executor it starved under a timeout storm.
    coro = self._extract_for_graph(
        graph_name=graph_name,
        input_dict=input_dict,
        input=input,
        query=query,
        start_time=time.time(),
        span=span,
    )
    leg_task = asyncio.create_task(_to_thread_on_pool(asyncio.run, coro))
    done, pending = await asyncio.wait({leg_task}, timeout=FANOUT_PER_GRAPH_TIMEOUT_MS / 1000.0)
    if pending:
        logger.info(
            f"Fan-out leg TIMED OUT after {time.time() - leg_started:.2f}s "
            f"(limit {FANOUT_PER_GRAPH_TIMEOUT_MS}ms) — graph_name={graph_name}; "
            f"worker thread abandoned in background"
        )
        return []
    result = leg_task.result()
    logger.info(
        f"Fan-out leg done — graph_name={graph_name}, "
        f"hits={len(result or [])}, elapsed={time.time() - leg_started:.2f}s"
    )
    # Story 1.5 (ADR-039 D4): tiered option-(d) caps — pre-cap this leg's
    # candidate list per graph BEFORE cross-graph fusion (Level-2). Without
    # the per-graph tier one large graph floods fusion up to the global cap
    # and crowds every other graph out (the config knob existed but was wired
    # nowhere — review 2026-10-29 round 3). The global cap still applies
    # afterwards, in invoke_fanout's target_k.
    if result and len(result) > FANOUT_CANDIDATE_CAP_PER_GRAPH:
        logger.info(
            f"Fan-out leg candidates pre-capped per graph — graph_name={graph_name}, "
            f"{len(result)} -> {FANOUT_CANDIDATE_CAP_PER_GRAPH}"
        )
        result = result[:FANOUT_CANDIDATE_CAP_PER_GRAPH]
    return result


async def _route_graphs(self, encoded_graph_names, query_embedding):
    """Story 1.3 — query-affinity graph selection (global chunk competition).

    One k=ROUTE_TOP_K approximate-NN probe per OKF carrier graph (parallel
    worker threads, per-probe timeout), all rows merged into a single global
    ranking; a graph qualifies iff it contributes >= ROUTE_MIN_CHUNKS of the
    global top-K. Floor: the single best graph when nothing qualifies (routing
    NEVER selects zero). The legacy ``GRAPH`` leg is excluded from routing by
    the caller (always searched in hybrid — D8).

    Returns ``(routed_graphs_in_carrier_order, degraded)``. Any infra failure
    after ROUTE_RETRY attempts degrades to ALL carrier graphs with a loud log
    + span attribute — the only sanctioned all-graph path.

    Calibration (2026-10-06, 8 repos incl. bali 116k / indonesia 144k chunks):
    ALPHABET-pure → {alphabet 38/40}; "Alphabet in the UK" → {uk 30, alphabet
    6, bali 4}; KENYA-pure → {kenya 21, uk 18}; INDO-pure → {indonesia 31,
    bali 9}. Probe wall ~0.4s (parallel, big repos dominate).
    """
    import asyncio

    from tracing import get_tracer

    route_span = get_tracer("retriever.route").start_span("retriever.route")
    t0 = time.time()
    okf_graphs = [g for g in encoded_graph_names if g != "GRAPH"]

    # Story 1-8 MR-D + 1-8f3 — heads are fetched and gated FIRST. A
    # gate-passing head (FLOOR/VETO/MARGIN, 1-8b) is an AFFIRMATIVE claim,
    # and under ROUTE_HEADS_SUPERSEDE claims are DECISIVE (David,
    # 2026-10-10: "CLEARLY IT SHOULD HAVE HIT THE NCD Information graph
    # (only)"): when any head claims, ONLY claimed graphs route and the
    # chunk probe is SKIPPED — headless bulk corpora (untagged, ungatable)
    # must not pollute the rerank pool, and probing them was the latency
    # (live: a 4-graph probe across ~100k-chunk graphs cost 78s of a 122s
    # answer). With no claims the legacy chunk competition runs unchanged.
    head_pass = []  # gate-passing (graph, score) — claims + pool pseudo-rows
    heads_gated = 0
    heads_floored = 0
    heads_vetoed = 0
    if ROUTE_HEAD_WEIGHT > 0 and okf_graphs:
        try:
            head_rows = list(
                self.db.aql.execute(
                    "FOR r IN okf_repositories FILTER r.deleted_at == null "
                    "FILTER r.ingested_graph_name != null FILTER r.head != null "
                    "FILTER r.ingested_graph_name IN @okf_graphs "
                    "RETURN {g: r.ingested_graph_name, v: r.head.vector, "
                    "fv: (r.head.per_field || {}).forbidden || null, "
                    "fvs: (r.head.per_field || {}).forbidden_vectors || [], "
                    "dim: r.head.dim, model: r.head.model}",
                    bind_vars={"okf_graphs": sorted(okf_graphs)},
                )
            )
            qdim = len(query_embedding)
            for row in head_rows:
                g, v = row.get("g"), row.get("v")
                # The IN @okf_graphs bind above is the transfer-volume fix
                # (the server only ships authorized repos' heads); this
                # Python-side check stays as belt-and-braces defence in depth.
                if g not in okf_graphs or not isinstance(v, (list, tuple)) or len(v) != qdim:
                    continue
                hmodel = row.get("model") or ""
                if hmodel and TEI_EMBED_MODEL and hmodel not in TEI_EMBED_MODEL and TEI_EMBED_MODEL not in hmodel:
                    logger.info(
                        f"Routing head skipped (model mismatch) — graph={g}, "
                        f"head_model={hmodel}, service_model={TEI_EMBED_MODEL}"
                    )
                    continue
                score = _head_cosine(query_embedding, v)
                if score is None:
                    continue
                # Story 1-8b (David 2026-10-09: "forbidden is forbidden — a
                # hard contract, it should immediately score zero") — the
                # head CLAIMS the query only when ALL of: FLOOR, VETO, and
                # the 1-8a MARGIN over the forbidden centroid. Degradation:
                # heads without per-tag vectors skip the veto; heads without
                # a forbidden centroid skip margin.
                if score < ROUTE_HEAD_FLOOR:
                    heads_floored += 1
                    continue
                fvs = row.get("fvs")
                vetoed = False
                if isinstance(fvs, list):
                    for fv in fvs:
                        if not isinstance(fv, dict):
                            continue
                        tv = fv.get("vector")
                        if not isinstance(tv, (list, tuple)) or len(tv) != qdim:
                            continue
                        tscore = _head_cosine(query_embedding, tv)
                        if tscore is not None and tscore >= ROUTE_FORBIDDEN_TAG_MAX:
                            heads_vetoed += 1
                            vetoed = True
                            break
                if vetoed:
                    continue
                fv = row.get("fv")
                if isinstance(fv, (list, tuple)) and len(fv) == qdim:
                    fscore = _head_cosine(query_embedding, fv)
                    if fscore is not None and score - fscore <= ROUTE_HEAD_MARGIN:
                        heads_gated += 1
                        continue
                head_pass.append((g, score))
        except Exception as e:
            logger.info(f"Routing head fetch failed (continuing without head signal) — error={e}")

    if ROUTE_HEADS_SUPERSEDE and head_pass:
        # 1-8f3: the claim is decisive for the WHOLE search set — including
        # the legacy GRAPH leg. Live 2026-10-10: an asthma query routed to
        # NCD, the NCD leg returned 0 documents, and the only content that
        # reached the reranker was 20 unrelated legacy-Kenya GRAPH chunks —
        # the reranker rightly rejected them all → grounding verdict 0 →
        # general-knowledge fallback. Under an active claim the legacy leg
        # (D8's "always searched") is excluded with the headless OKF graphs;
        # no-claim paths keep it (recall-maximizing degradation untouched).
        claimed = sorted(g for g, _s in head_pass)
        selected = set(claimed)
        routed = [g for g in encoded_graph_names if g in selected]
        route_span.set_attribute("rag.route.mode", "heads-supersede")
        route_span.set_attribute("rag.route.selected", ",".join(claimed))
        route_span.set_attribute("rag.route.dropped", ",".join(g for g in okf_graphs if g not in selected))
        route_span.set_attribute("rag.route.probed", 0)
        route_span.set_attribute("rag.route.head_weight", ROUTE_HEAD_WEIGHT)
        route_span.set_attribute("rag.route.head_rows", len(head_pass))
        route_span.set_attribute("rag.route.heads_gated", heads_gated)
        route_span.set_attribute("rag.route.heads_floored", heads_floored)
        route_span.set_attribute("rag.route.heads_vetoed", heads_vetoed)
        route_span.set_attribute("rag.route.wall_ms", int((time.time() - t0) * 1000))
        logger.info(
            f"Graph routing (heads supersede — probe skipped) — claimed={claimed}, "
            f"head_rows={len(head_pass)}, heads_gated={heads_gated}, "
            f"heads_floored={heads_floored}, heads_vetoed={heads_vetoed}, "
            f"routed={len(routed)}/{len(encoded_graph_names)}, "
            f"wall={(time.time() - t0):.2f}s"
        )
        route_span.end()
        return routed, False

    async def _probe(graph_name):
        aql = (
            f"FOR doc IN `{graph_name}_SOURCE` "
            f"LET s = APPROX_NEAR_COSINE(doc.{ARANGO_EMBEDDING_FIELD}, @emb) "
            "SORT s DESC LIMIT @k RETURN s"
        )
        # The AQL client is SYNCHRONOUS — awaiting it inline in an async def
        # would serialize the whole _probe_batch fan-out on the event loop and
        # let asyncio.wait's timeout fire only BETWEEN probes, never during
        # one (the exact defect _invoke_leg documents fixing for the legs).
        # The query runs on a worker thread so the probes genuinely race.
        # DW-424: on the dedicated extraction pool, not the shared default
        # executor (the same pool abandoned legs occupy).
        rows = await _to_thread_on_pool(self.db.aql.execute, aql, bind_vars={"emb": query_embedding, "k": ROUTE_TOP_K})
        return graph_name, list(rows)

    async def _probe_batch(graphs):
        tasks = {asyncio.create_task(_probe(g)): g for g in graphs}
        graph_to_task = {t: g for t, g in tasks.items()}
        done, _pending = await asyncio.wait(tasks, timeout=ROUTE_PROBE_TIMEOUT_MS / 1000.0)
        results, failed = {}, list(graphs)
        for t in done:
            try:
                name, rows = t.result()
                results[name] = rows
                failed.remove(graph_to_task[t])
            except Exception as e:
                logger.info(f"Routing probe failed — graph_name={graph_to_task[t]}, error={e}")
        return results, failed

    all_rows = []
    failed = list(okf_graphs)
    for _attempt in range(ROUTE_RETRY + 1):
        results, failed = await _probe_batch(failed)
        for name, rows in results.items():
            all_rows.extend((name, s) for s in rows)
        if not failed:
            break
    if failed:
        logger.error(
            f"ROUTING DEGRADED — {len(failed)} probe(s) failed after {ROUTE_RETRY + 1} "
            f"attempt(s): {failed}; searching ALL carrier graphs (infra fallback)"
        )
        route_span.set_attribute("rag.route.degraded", True)
        route_span.set_attribute("rag.route.failed_probes", len(failed))
        route_span.end()
        return list(encoded_graph_names), True

    # Global chunk-level competition (size-fair): every probed chunk competes on
    # cosine regardless of corpus size; qualification is by chunk COUNT.
    # Story 1-8 MR-D — the heads gated ABOVE (head_pass) contribute their ONE
    # weighted pseudo-row each to this same pool (RETRIEVER_ROUTE_HEAD_WEIGHT,
    # default 1.0, 0.0 = rollback — weight 0 skips the whole head pass).
    for g, score in head_pass:
        all_rows.append((g, ROUTE_HEAD_WEIGHT * score))
    head_rows_injected = len(head_pass)
    all_rows.sort(key=lambda r: r[1], reverse=True)
    top = all_rows[:ROUTE_TOP_K]
    counts: dict[str, int] = {}
    for name, _s in top:
        counts[name] = counts.get(name, 0) + 1
    qualified = sorted(g for g, n in counts.items() if n >= ROUTE_MIN_CHUNKS)
    floor_note = ""
    if not qualified and top:
        best = max(counts, key=lambda g: counts[g])
        qualified = [best]
        floor_note = f" (floor: top-1 → {best})"
    selected = set(qualified)
    routed = [g for g in encoded_graph_names if g == "GRAPH" or g in selected]
    route_span.set_attribute("rag.route.mode", "chunk-competition")
    route_span.set_attribute("rag.route.selected", ",".join(qualified))
    route_span.set_attribute("rag.route.dropped", ",".join(g for g in okf_graphs if g not in selected))
    route_span.set_attribute("rag.route.probed", len(okf_graphs))
    route_span.set_attribute("rag.route.head_weight", ROUTE_HEAD_WEIGHT)
    route_span.set_attribute("rag.route.head_rows", head_rows_injected)
    route_span.set_attribute("rag.route.heads_gated", heads_gated)
    route_span.set_attribute("rag.route.heads_floored", heads_floored)
    route_span.set_attribute("rag.route.heads_vetoed", heads_vetoed)
    route_span.set_attribute("rag.route.wall_ms", int((time.time() - t0) * 1000))
    logger.info(
        f"Graph routing — probed={len(okf_graphs)}, global_top={len(top)}, "
        f"head_rows={head_rows_injected}, heads_gated={heads_gated}, "
        f"heads_floored={heads_floored}, heads_vetoed={heads_vetoed}, "
        f"counts={ {g: counts.get(g, 0) for g in okf_graphs} }, "
        f"qualified={qualified}{floor_note}, routed={len(routed)}/{len(encoded_graph_names)}, "
        f"wall={(time.time() - t0):.2f}s"
    )
    route_span.end()
    return routed, False


async def invoke_fanout(self, input, input_dict, encoded_graph_names):
    """Additive multi-graph fan-out orchestrator (Story 1.1/1.4/1.5).

    Called when `_encoded_graph_names` carries ≥1 graph (the engagement
    predicate, `_fanout_should_engage` — only the EMPTY carrier takes the
    legacy single-graph path; a single-graph OKF carrier deliberately runs
    through here too). Runs the legacy
    extraction ONCE per authorized graph (Decision B: full extraction —
    vector + BM25 hybrid + traversal + response, per leg) and fuses via
    2-level cross-graph RRF (Level-2 only; Level-1 is per-leg). Per-leg
    timeout (Decision E, ADR-039 D8) — a slow/sick graph contributes zero
    hits, NEVER a 500. Concurrency bounded by FANOUT_MAX_GRAPHS via
    `asyncio.Semaphore` (Decision F).
    """
    import asyncio

    from tracing import get_tracer

    # Carrier graph names are interpolated into AQL text by the routing
    # probes (backticked collection names) BEFORE any leg runs — validate
    # them at the fan-out entry so a crafted carrier cannot inject AQL
    # through the probe queries (#501). Same character set as
    # _extract_for_graph enforces.
    for _graph in encoded_graph_names:
        _validate_graph_name(_graph, "request carrier")

    from core.label_contract import carrier_max_graphs, decode_sticky

    # #2081 F5c — clamp the carrier (env OKF_CARRIER_MAX_GRAPHS, default
    # 4096): an oversized carrier never multiplies into oversized legs.
    _carrier_limit = carrier_max_graphs()
    encoded_graph_names = _clamp_carrier(encoded_graph_names, _carrier_limit, "Carrier")

    tracer = get_tracer("retriever.fanout")
    span = tracer.start_span("retriever.fanout")
    span.set_attribute("okf.fanout.engaged", True)
    span.set_attribute("okf.fanout.carrier_graph_count", len(encoded_graph_names))
    span.set_attribute("okf.fanout.timeout_ms", FANOUT_PER_GRAPH_TIMEOUT_MS)

    # Story 1.3 — query-affinity routing: prune OKF legs before extraction.
    # The legacy GRAPH leg is always searched (hybrid) and never routed (D8)
    # — EXCEPT under heads-supersede (1-8f3): _route_graphs encodes an active
    # claim by OMITTING GRAPH from `routed`, and the search set below trusts
    # `routed` verbatim. Sticky conversation graphs bypass qualification
    # (continuity contract; GRAPH can never be sticky). Failure modes still
    # degrade towards MORE recall, never less: no embedding, routing disabled,
    # single-OKF-graph carriers, or degraded probes all fall back to the full
    # carrier.
    search_set = list(encoded_graph_names)
    query_embedding = input.embedding if isinstance(input.embedding, list) and input.embedding else None
    # The sticky segment lives on the RAW carrier — invoke() stashes it as
    # _search_start_raw before restoring search_start to the base mode; direct
    # callers (tests, the framework path) may still carry it on search_start.
    _sticky = decode_sticky(str(input_dict.get("_search_start_raw") or input_dict.get("search_start") or ""))
    # #2081 F5c — the sticky clamp is a ROUTING clamp, not just diagnostics:
    # _sticky feeds sticky_valid → sticky_set → search_set, so a set past the
    # cap changes which legs are searched. The BFF caps sticky first, so this
    # firing means non-BFF-shaped input reached the retriever. The span echo
    # is bounded to a count + head — a crawl-scale sticky set must not ride a
    # span attribute as a deployment fingerprint.
    _sticky = _clamp_carrier(_sticky, _carrier_limit, "Sticky set")
    span.set_attribute("rag.route.sticky", f"n={len(_sticky)};head={','.join(_sticky[:25])}")
    if not ROUTE_ENABLED:
        logger.info("Graph routing disabled (RETRIEVER_ROUTE_ENABLED=false) — full carrier fan-out")
    elif not query_embedding:
        logger.info("Graph routing skipped — no query embedding on the request")
    elif len([g for g in encoded_graph_names if g != "GRAPH"]) < 2:
        logger.info("Graph routing skipped — fewer than two OKF graphs on the carrier")
    else:
        try:
            _authorized = set(encoded_graph_names)
            sticky_valid = [g for g in _sticky if g in _authorized and g != "GRAPH"]
            if len(sticky_valid) != len(_sticky):
                logger.info(
                    f"Sticky graphs dropped (not in authorized set): "
                    f"{[g for g in _sticky if g not in _authorized or g == 'GRAPH']}"
                )
            routed, degraded = await _route_graphs(self, encoded_graph_names, query_embedding)
            routed_set = set(routed)
            sticky_set = set(sticky_valid)
            # `routed` is the single source of truth for the search set: it
            # carries GRAPH on every path EXCEPT the heads-supersede claim
            # (1-8f3 — the legacy leg is intentionally dropped there). Sticky
            # graphs restore OKF legs exactly as before.
            search_set = [g for g in encoded_graph_names if g in routed_set or g in sticky_set]
            span.set_attribute("rag.route.applied", True)
            span.set_attribute("rag.route.degraded", degraded)
            span.set_attribute("rag.route.search_set", ",".join(search_set))
        except Exception as e:
            # Routing must never break retrieval — degrade to the full carrier.
            logger.error(f"Graph routing crashed — degrading to full carrier fan-out: {e}")
            span.set_attribute("rag.route.applied", False)
    span.set_attribute("okf.fanout.graph_count", len(search_set))
    sem = asyncio.Semaphore(FANOUT_MAX_GRAPHS)

    async def _leg(graph_name, idict=None):
        async with sem:
            try:
                return await _invoke_leg(
                    self, graph_name, idict or input_dict, input, query=input_dict.get("input", input_dict.get("text"))
                )
            except TimeoutError:
                logger.info(
                    f"Fan-out leg timed out (skip-on-timeout, ADR-039 D8) — "
                    f"graph_name={graph_name}, timeout_ms={FANOUT_PER_GRAPH_TIMEOUT_MS}"
                )
                return []
            except Exception as e:
                logger.info(f"Fan-out leg failed (zero-hit, ADR-039 D8) — graph_name={graph_name}, error={e}")
                return []

    try:
        leg_results = await asyncio.gather(*[_leg(g) for g in search_set])
    except Exception:
        span.end()
        raise
    per_graph = []
    for graph_name, items in zip(search_set, leg_results, strict=True):
        enriched = _attach_provenance(items, graph_name)
        per_graph.append((graph_name, enriched))
    target_k = min(int(input.k) if input.k else 10, FANOUT_CANDIDATE_CAP_GLOBAL)
    fused = _merge_per_graph_results(per_graph, k=target_k)

    # 1-8g-l — claimed-leg-empty fallback. Under heads-supersede the claim is
    # DECISIVE: the chunk competition is skipped AND the legacy GRAPH leg is
    # dropped, so a claimed graph whose leg died (traversal starvation, a db
    # hiccup) used to ship fused=0 to the LLM → a guaranteed ungrounded
    # answer (live 2026-10-11: 9/9 chat answers starved exactly this way —
    # each leg had already fused 20 on-point documents before its traversal
    # overran). One vector-only retry (traversal force-disabled; the vector
    # legs complete in ~0.5s live) rescues the answer; if it ALSO returns
    # nothing, the abstention is honest. Sets shaped like the legacy
    # competition (GRAPH present) don't retry: fused=0 there means the
    # competition itself found nothing, and probing again finds the same.
    if not fused and search_set and "GRAPH" not in search_set:
        logger.warning(
            f"Fan-out fused 0 from {len(search_set)} claimed/sticky leg(s) — "
            f"retrying vector-only (traversal disabled): {search_set}"
        )
        span.set_attribute("okf.fanout.leg_empty_fallback", True)
        retry_dict = dict(input_dict)
        retry_dict["enable_traversal"] = False
        retry_results = await asyncio.gather(*[_leg(g, retry_dict) for g in search_set])
        retry_per_graph = [
            (graph_name, _attach_provenance(items, graph_name))
            for graph_name, items in zip(search_set, retry_results, strict=True)
        ]
        fused = _merge_per_graph_results(retry_per_graph, k=target_k)
        if fused:
            logger.info(f"Claimed-leg fallback recovered {len(fused)} document(s) (vector-only retry)")

    # Span attributes (Story 1.6 + ADR-039 D5 — for the Studio card).
    span.set_attribute("okf.fanout.legs_succeeded", sum(1 for r in leg_results if r))
    span.set_attribute("okf.fanout.legs_failed", sum(1 for r in leg_results if not r))
    span.set_attribute("okf.fanout.fused_count", len(fused))
    # 1-8g-l: legs= printed the CARRIER size, not the actual search set —
    # live "legs=5, failed=1" was ONE claimed leg timing out, not five.
    logger.info(
        f"Fan-out complete — legs={len(search_set)}, fused={len(fused)}, "
        f"succeeded={sum(1 for r in leg_results if r)}, failed={sum(1 for r in leg_results if not r)}"
    )
    span.end()
    return fused
