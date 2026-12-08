# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The ArangoDB retrieval adapter: the dense/BM25/fusion/enrichment stages.

Ports the recorded retrieval stages of the query path:

* **Dense retrieval** — brute-force cosine over ``<GRAPH>_SOURCE`` (the
  deployed ``use_approx_search=false`` makes it an exact scan: the vector
  index dataprep builds is not consulted on the query path). The recorded
  call is ``asimilarity_search_with_relevance_scores`` (langchain-arangodb
  1.2.0, COSINE, relevance = identity): the AQL takes the top ``k`` by
  ``COSINE_SIMILARITY`` descending — the label clause applies BEFORE the
  ``LIMIT`` — and the ``score_threshold`` filters the top-``k`` AFTER the
  cut, in Python. Reordering those two steps would change the result set.
* **BM25 leg** — an ArangoSearch view ``<GRAPH>_BM25_VIEW`` over the chunk
  ``text`` (+ ``chunk_labels``), created lazily on first use and cached on
  success only. The view tokenizes the RAW query (never the prefixed one).
  Any leg error is logged and the leg returns ``[]`` — never raised.
* **RRF fusion** — weighted Reciprocal Rank Fusion over the chunk ``_key``,
  per-channel de-duplication keeping the best rank, insertion-order ties
  (favouring the dense channel), fused list truncated to ``k``. A fusion
  error falls back to the dense-only list.
* **Label filter + post-filter** — the same AND/OR strategy applied twice:
  as an AQL clause inside both legs, and again in Python per result row
  (defense in depth; the database-side filter is not trusted on its own).
  NOTE the recorded quirk: the deployed dense results carry NO
  ``chunk_labels`` (langchain-arangodb returns empty metadata for them), so
  the dense-leg post-filter drops EVERY dense result when a label filter is
  active — reproduced faithfully, not fixed.
* **file_id enrichment** — ONE batched AQL for all surviving chunks;
  ``file_ids`` is ``[file_id]`` or ``[]``, never null and never missing.
* **CAP-1 identity join** — ``okf_concepts_meta`` joined on
  ``(graph_name, concept_id = chunk file_id)``; an absent identity document
  leaves the chunk unattributed with no warning; a failing join skips the
  whole enrichment with an ERROR log and never breaks the leg.
  The join is an OKF-pillar ENRICHMENT: on a deployment that does not run
  the pillar (``okf.enabled=false`` — the laptop, the compose default) the
  collection is not there at all, which the recorded contract calls the
  "collection-level tolerated absence" (V02 §4.7 and its live observation).
  That absence is NOT a degradation: the chunks are served unattributed and
  the retrieval keeps its normal outcome. Every OTHER join failure is one.

Graph traversal, multi-graph fan-out and the routing gate are recorded in
the recorded traversal/fan-out/routing stages are NOT part of this port (the frozen enumeration
stops at the stages above).
"""

import asyncio
import logging
from functools import cache

from ..retrieval import RetrievedChunk
from .env_config import ArangoConfig, HybridConfig

logger = logging.getLogger(__name__)

ARANGO_TEXT_FIELD = "text"
ARANGO_EMBEDDING_FIELD = "embedding"
ARANGO_FILE_ID_FIELD = "file_id"
OKF_CONCEPTS_META_COLLECTION = "okf_concepts_meta"
# ArangoDB's "collection or view not found" (ERROR_ARANGO_DATA_SOURCE_NOT_FOUND).
ARANGO_ERROR_DATA_SOURCE_NOT_FOUND = 1203


@cache
def _report_fence_skipped(graph_name: str) -> None:
    """Warn ONCE per graph per process that the interim fence did not apply.

    The fence runs per leg per request, so an undeduped warning would be log
    noise rather than signal (the retriever's discipline for its degraded
    channels). ``cache`` is the dedup: the key is the graph, the cached
    answer is "already reported". Bounded by the deployment's graph count.
    """
    logger.warning(f"OKF graph '{graph_name}' queried with OKF_ENABLED off: the interim content fence is NOT applied")


def _is_missing_okf_collection(error) -> bool:
    """Is this failure the "the OKF control-plane collection is not there" one?

    A deployment that does not run the OKF pillar (``okf.enabled=false``)
    has no ``okf_concepts_meta`` collection: the recorded contract calls that
    the *collection-level tolerated absence* — the identity join has nothing
    to join, the chunks are served unattributed and the leg is NOT broken.
    Every OTHER join failure is a real degradation.

    The ERROR CODE is the whole test. This query reads ONE collection — the
    OKF control-plane's — so "data source not found" on it IS the tolerated
    absence, whatever the server's wording. Matching the message as well
    made the decision depend on a phrase the server chooses ("collection or
    view not found: okf_concepts_meta"), and a different wording turned the
    tolerated absence into a degradation: every answer replaced by the
    insufficiency message, on a deployment that never ran the pillar.
    """

    if getattr(error, "error_code", None) != ARANGO_ERROR_DATA_SOURCE_NOT_FOUND:
        return False
    logger.debug("the OKF control-plane collection is absent: %s", error)
    return True


def _materialized_rows(db, aql, bind_vars) -> list:
    """Run one AQL and return its rows as a plain list.

    Runs inside an ``asyncio.to_thread`` worker: python-arango answers with a
    lazy Cursor, so draining it on the event loop would turn every batch past
    the first into a blocking network call on the loop. Every AQL read in
    this module materializes through this helper (the chunks.py ``_run``
    idiom).
    """
    return list(db.aql.execute(aql, bind_vars=bind_vars))


def _escape_aql_string(value) -> str:
    """Escape a value for interpolation into an AQL string literal.

    A label is DATA, but it is interpolated into AQL TEXT: a double quote in a
    label would close the string literal and the rest of the label would be
    read as AQL. The backslash is escaped FIRST because it is AQL's own escape
    character — doubling it before the quote keeps the two escapes
    independent. A raw newline, CR or tab breaks the AQL string literal the
    same way a quote does.
    """
    escaped = str(value).replace("\\", "\\\\").replace('"', '\\"')
    return escaped.replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t")


def build_aql_filter_clause(labels_to_filter, filter_strategy) -> str:
    """Build the AQL ``FILTER`` clause for the given labels + strategy.

    Returns ``""`` when no labels are requested — no clause is emitted at all.
    """
    if not labels_to_filter:
        return ""
    labels_array = "[" + ", ".join(f'"{_escape_aql_string(label)}"' for label in labels_to_filter) + "]"
    if filter_strategy == "AND":
        return f"FILTER (doc.chunk_labels != null) AND ({labels_array} ALL IN doc.chunk_labels)"
    if filter_strategy == "OR":
        return f"FILTER (doc.chunk_labels != null) AND ({labels_array} ANY IN doc.chunk_labels)"
    raise ValueError(f"Invalid filter_strategy: {filter_strategy}. Expected one of AND, OR.")


def build_aql_repo_fence_clause() -> str:
    """The INTERIM per-repository content fence (ADR-017 D10) as an AQL clause.

    Until slice 11 moves the corpus reads behind the retriever, the chunk
    query itself honours the rule the metadata card path enforces inside
    okf-server: a chunk of a RESTRICTED or UNPUBLISHED repository is
    excluded. The chunk's repository is resolved through its meta identity
    row — ``(graph_name, concept_id = chunk file_id)``, the same join the
    CAP-1 enrichment performs, then the row's ``repo_id`` to the registry doc
    (the registry's own ``graph_name`` stays ``OKF_{repo_id}``; the meta row
    names the versioned serving graph) — and the repository doc must pass the
    same gates the card path stacks (``resolveConceptRepo``):

    * the serving gate: ``lifecycle_state == 'publish'`` AND
      ``ingested_at != null`` (``isServingRepo``);
    * the 6-1c restriction fence: ``acl.restricted`` is not true. This
      interim has no per-caller scope, so a restricted repo is excluded for
      every caller rather than admitted for a privileged one it cannot
      identify (the card path's steward/superadmin grants have no equivalent
      here);
    * the live-doc rule: ``deleted_at == null``.

    Fail-closed by construction, in two clauses:

    * a chunk with NO meta identity row is excluded (the first clause
      requires one), and a chunk the control plane cannot attribute is
      treated as not readable;
    * EVERY meta row naming the chunk must pass, not just one: the
      ``(graph_name, concept_id)`` pair is not repository-unique, so a
      first match could be a permitted twin's row while another names a
      restricted repository (the second clause counts rows with no
      permitted repository doc and requires zero).

    It is a query-side predicate placed BEFORE the ``LIMIT`` so a fenced
    row never consumes a top-k slot, and it binds ``@fence_graph`` (the
    leg's graph name). DELETED BY SLICE 11, not kept: nothing may build on
    it.
    """
    permitted_repo = """FOR fence IN okf_repositories
                                FILTER fence._key == m.repo_id
                                FILTER fence.lifecycle_state == 'publish'
                                FILTER fence.ingested_at != null
                                FILTER fence.deleted_at == null
                                FILTER fence.acl.restricted != true
                                LIMIT 1
                                RETURN 1"""
    return f"""FILTER LENGTH(
                    FOR m IN {OKF_CONCEPTS_META_COLLECTION}
                        FILTER m.graph_name == @fence_graph
                        FILTER m.concept_id == doc.file_id
                        LIMIT 1
                        RETURN 1
                ) > 0 AND LENGTH(
                    FOR m IN {OKF_CONCEPTS_META_COLLECTION}
                        FILTER m.graph_name == @fence_graph
                        FILTER m.concept_id == doc.file_id
                        FILTER LENGTH(
                            {permitted_repo}
                        ) == 0
                        LIMIT 1
                        RETURN 1
                ) == 0"""


def chunk_passes_label_filter(chunk_labels, labels_to_filter, filter_strategy) -> bool:
    """Replicate the dense-path AQL label filter in Python (defense in depth).

    A chunk passes when its ``chunk_labels`` satisfies the requested labels
    under the given strategy: ``AND`` = all required labels present, ``OR`` =
    any one. No requested labels (or empty) means "no filter" → always
    passes; a chunk with no labels is dropped whenever a filter is active.
    """
    if not labels_to_filter:
        return True
    if not chunk_labels:
        return False
    if str(filter_strategy).upper() == "AND":
        return all(label in chunk_labels for label in labels_to_filter)
    return any(label in chunk_labels for label in labels_to_filter)


def normalize_chunk_id(chunk_id) -> str | None:
    """Normalize a chunk's identity to its bare ArangoDB ``_key``.

    The dense channel returns bare keys; this defends against the
    ``COLLECTION/_key`` form and a missing id so cross-channel fusion never
    mis-merges or silently drops a document.
    """
    if chunk_id is None:
        return None
    return str(chunk_id).rsplit("/", 1)[-1]


def rrf_fuse(dense, bm25, k=60, dense_weight=1.0, lexical_weight=1.0):
    """Fuse dense + BM25 result lists via weighted Reciprocal Rank Fusion.

    Pure function — no I/O. Each input element is ``{"doc": row-dict,
    "score": float}`` where the row-dict carries at least ``"key"``; the
    chunk identity is the normalized ``key``. A document present in both
    channels receives both rank contributions; a document in only one
    receives that single contribution. Within a channel, duplicate identities
    are de-duplicated (best rank kept). A row whose key cannot be normalized
    is kept standalone (never dropped, never mis-merged).

    Returns a NEW list sorted by fused score descending; ties keep insertion
    order, which favours the dense channel (Python's sort is stable and the
    dense channel is inserted first).
    """
    scores: dict[str, dict] = {}
    none_counter = 0
    for channel, weight in ((dense, dense_weight), (bm25, lexical_weight)):
        seen: set[str] = set()
        rank = 0
        for item in channel:
            chunk_id = normalize_chunk_id(getattr(item["doc"], "key", None))
            if chunk_id is None:
                # Unkeyed doc: keep it standalone so it is neither dropped nor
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


class ArangoRetrievalAdapter:
    """Runs the recorded retrieval stages against one ArangoDB database.

    ``graph_name`` selects the leg's graph: the ``<graph>_SOURCE`` collection,
    the ``<graph>_BM25_VIEW`` view and the CAP-1 join's ``@graph_name`` bind
    all derive from it — NOT from the env ``ARANGO_GRAPH_NAME``, which is only
    the default for the single-graph deployment. Every blocking driver call
    runs via ``asyncio.to_thread`` so the event loop never blocks on ArangoDB.
    """

    def __init__(
        self,
        db,
        arango_config: ArangoConfig,
        hybrid_config: HybridConfig,
        graph_name: str | None = None,
        ensured_bm25_views: set[str] | None = None,
        warned_bm25_views: set[str] | None = None,
    ):
        self._db = db
        self._config = arango_config
        self._hybrid = hybrid_config
        self.graph_name = graph_name or arango_config.graph_name
        # Shared across the legs of a capability so the ensured-view cache
        # spans requests (the per-leg adapter instance is rebuilt per leg).
        self._bm25_views_ensured = ensured_bm25_views if ensured_bm25_views is not None else set()
        # The once-per-graph report cache for the missing-view WARNING and
        # the availability-check ERROR (the retriever's discipline) - shared
        # like the ensured set, so a multi-graph deployment reports each
        # graph once, not once per leg.
        self._bm25_views_warned = warned_bm25_views if warned_bm25_views is not None else set()
        # The recorded degradations, tracked for the caller's outcome mapping:
        # the BM25 channel failing degrades the leg to dense-only; the CAP-1
        # join failing leaves chunks unattributed. Neither breaks the leg
        # — but the contract reports the partial dependency
        # unavailability as a degraded answer instead of swallowing it.
        self.bm25_degraded = False
        self.cap1_degraded = False

    @property
    def collection_name(self) -> str:
        return f"{self.graph_name}_SOURCE"

    def _repo_fence(self, graph_name: str) -> tuple[str, dict]:
        """The INTERIM per-repo content fence for this leg (ADR-017 D10):
        the clause and its bind, or no clause.

        ``graph_name`` is the graph the query actually reads (the dense leg's
        collection and the BM25 leg's view both derive from it) - the fence
        binds the same one, so it can never fence against another graph's
        meta rows.

        Applies only to an OKF graph (``OKF_`` prefix) on a deployment that
        runs the OKF pillar (``OKF_ENABLED=1``, the same flag the CAP-1 join
        reads): the legacy ``GRAPH`` corpus is not a repository, so no
        repository doc names it and a fence there would empty it. On an OKF
        leg with the pillar flag off the fence is a content control that
        cannot apply - the flag stays the gate, but the skip is made loud
        (once per graph per process, ``_report_fence_skipped``) instead of
        silently serving restricted content. Deleted by slice 11, not kept.
        """
        if not graph_name.startswith("OKF_"):
            return "", {}
        if not self._config.okf_identity_enabled:
            _report_fence_skipped(graph_name)
            return "", {}
        return build_aql_repo_fence_clause(), {"fence_graph": graph_name}

    # ------------------------------------------------------------------
    # Dense leg
    # ------------------------------------------------------------------

    async def dense_search(self, embedding: list[float], labels_to_filter: list, filter_strategy: str) -> list:
        """The recorded dense leg: brute-force cosine, threshold AFTER the top-k cut.

        The AQL reproduces the recorded ``asimilarity_search_with_relevance_scores``
        semantics for COSINE + ``use_approx=false``: filter clause before the
        sort, ``COSINE_SIMILARITY`` as the score, descending, ``LIMIT k`` —
        then the ``score_threshold`` drop in Python (the relevance function
        is the identity for COSINE, so the recorded "relevance score" IS the
        cosine similarity). Every returned chunk carries NO ``chunk_labels``
        — the recorded dense-metadata quirk that the post-filter below
        reproduces.
        """
        filter_clause = build_aql_filter_clause(labels_to_filter, filter_strategy)
        fence_clause, fence_binds = self._repo_fence(self.graph_name)
        aql = f"""
            FOR doc IN @@collection
                {filter_clause}
                {fence_clause}
                LET score = COSINE_SIMILARITY(doc.{ARANGO_EMBEDDING_FIELD}, @embedding)
                SORT score DESC
                LIMIT @k
                RETURN {{
                    "key": doc._key,
                    "text": doc.{ARANGO_TEXT_FIELD},
                    "embedding": doc.{ARANGO_EMBEDDING_FIELD},
                    "score": score
                }}
        """
        bind_vars = {
            "@collection": self.collection_name,
            "embedding": embedding,
            "k": self._config.k,
            **fence_binds,
        }
        try:
            rows = await asyncio.to_thread(_materialized_rows, self._db, aql, bind_vars)
        except Exception as e:
            logger.error(f"Error during similarity search: {e}")
            return []
        # A chunk without an embedding (partially indexed collection) makes
        # COSINE_SIMILARITY return null — the row cannot be scored, so it is
        # not a dense candidate: skip it and let the remaining rows (or the
        # BM25 leg) carry the result. Skipping is safe AFTER the LIMIT
        # because null sorts LAST under SORT score DESC: a null row only
        # enters the top-k when fewer than k scored rows exist, so the skip
        # can never evict a scored candidate.
        results = []
        for row in rows:
            raw_score = row.get("score")
            if raw_score is None:
                continue
            score = float(raw_score)
            results.append(
                {
                    "doc": RetrievedChunk(
                        key=row["key"],
                        text=row.get("text") or "",
                        score=score,
                        embedding=row.get("embedding"),
                        graph_name=self.graph_name,
                    ),
                    "score": score,
                }
            )
        if skipped := len(rows) - len(results):
            logger.warning(
                f"dense_search skipped {skipped} unscoreable row(s) (null embedding) on '{self.collection_name}'"
            )
        # The recorded wrapper applies score_threshold AFTER the top-k cut.
        results = [r for r in results if r["score"] >= self._config.score_threshold]
        # Defense-in-depth label filter on the DENSE results. The recorded
        # dense rows carry no chunk_labels, so with a filter active every
        # dense result is dropped — reproduced, not fixed.
        if labels_to_filter and results:
            results = [
                r
                for r in results
                if chunk_passes_label_filter(r["doc"].chunk_labels, labels_to_filter, filter_strategy)
            ]
        return results

    # ------------------------------------------------------------------
    # BM25 leg
    # ------------------------------------------------------------------

    async def _check_bm25_view(self, graph_name: str) -> bool:
        """Verify the ArangoSearch BM25 view over ``<graph>_SOURCE.text`` exists.

        The view has ONE creator - dataprep, at ingest (ADR-017 D13): the
        agent's least-privilege credential holds no schema rights, so it
        never creates a view. A missing view degrades the BM25 channel
        fail-soft to dense-only, reported ONCE per graph per process (the
        warned set is shared across the legs, like the ensured one);
        missing views are re-checked on every request (no negative
        caching), so a view dataprep creates at its next ingest is picked
        up without a restart. Returns True when the view is available.
        Never raises.
        """
        if graph_name in self._bm25_views_ensured:
            return True
        view_name = f"{graph_name}_BM25_VIEW"
        try:
            existing_views = {v.get("name") for v in (await asyncio.to_thread(self._db.views) or [])}
            if view_name not in existing_views:
                if graph_name not in self._bm25_views_warned:
                    self._bm25_views_warned.add(graph_name)
                    logger.warning(
                        f"BM25 view '{view_name}' does not exist yet (dataprep creates it at ingest) - "
                        "degrading to dense-only for this graph."
                    )
                return False
            self._bm25_views_ensured.add(graph_name)
            return True
        except Exception as e:
            # Once per graph: an ArangoDB outage must not log one ERROR per
            # hybrid request. The check keeps re-running (not cached).
            if graph_name not in self._bm25_views_warned:
                self._bm25_views_warned.add(graph_name)
                logger.error(f"Failed to check BM25 view '{view_name}': {e}")
            return False

    async def bm25_search(self, query: str, graph_name: str, labels_to_filter: list, filter_strategy: str) -> list:
        """Run a BM25 lexical search over the chunk view, as the record measures it.

        Tokenizes the RAW query (never the prefixed one). The candidate cap
        is ``max(k, RETRIEVER_HYBRID_BM25_CANDIDATES)``. The label clause is
        injected pre-``LIMIT``, and every returned row is re-checked in
        Python. Never raises — logs and returns ``[]``.
        """
        if not await self._check_bm25_view(graph_name):
            # View absent — dense-only, without querying a non-existent
            # view; the availability check reported the degradation once.
            return []
        view_name = f"{graph_name}_BM25_VIEW"
        n = max(self._config.k, self._hybrid.bm25_candidates)
        filter_clause = build_aql_filter_clause(labels_to_filter, filter_strategy)
        fence_clause, fence_binds = self._repo_fence(graph_name)
        aql = f"""
            FOR doc IN `{view_name}`
                SEARCH ANALYZER(doc.{ARANGO_TEXT_FIELD} IN TOKENS(@query, @analyzer), @analyzer)
                {filter_clause}
                {fence_clause}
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
        bind_vars = {"query": query, "analyzer": self._hybrid.bm25_analyzer, "n": n, **fence_binds}
        results = []
        try:
            rows = await asyncio.to_thread(_materialized_rows, self._db, aql, bind_vars)
            for row in rows:
                chunk_labels = row.get("chunk_labels")
                if not chunk_passes_label_filter(chunk_labels, labels_to_filter, filter_strategy):
                    continue
                doc = RetrievedChunk(
                    key=row.get("key"),
                    text=row.get("text") or "",
                    score=float(row.get("score") or 0.0),
                    chunk_labels=chunk_labels,
                    graph_name=self.graph_name,
                )
                results.append({"doc": doc, "score": float(row.get("score") or 0.0)})
        except Exception as e:
            logger.error(f"BM25 search failed on view '{view_name}': {e}")
            self.bm25_degraded = True
        return results

    # ------------------------------------------------------------------
    # Fusion
    # ------------------------------------------------------------------

    async def fused_candidates(self, embedding: list[float], raw_query: str, labels_to_filter: list) -> list:
        """The recorded retrieval assembly: dense + BM25 → RRF → truncate to k.

        The fusion runs BEFORE the empty check, so a BM25 hit can rescue a
        dense-empty result. ``RETRIEVER_HYBRID_RETRIEVAL_ENABLED=false`` is a
        true no-op (dense only). A fusion error falls back to the dense-only
        list with the recorded log line.
        """
        filter_strategy = self._config.filter_strategy
        dense_res = await self.dense_search(embedding, labels_to_filter, filter_strategy)
        dense_count = len(dense_res)
        bm25_count = None
        search_res = dense_res
        if self._hybrid.enabled:
            try:
                bm25_res = await self.bm25_search(raw_query, self.graph_name, labels_to_filter, filter_strategy)
                bm25_count = len(bm25_res)
                if bm25_res:
                    fused_all = rrf_fuse(
                        dense_res,
                        bm25_res,
                        k=self._hybrid.rrf_k,
                        dense_weight=self._hybrid.dense_weight,
                        lexical_weight=self._hybrid.lexical_weight,
                    )
                    search_res = fused_all[: self._config.k]
                    logger.info(f"Hybrid RRF fusion: {len(search_res)} documents after fusing dense + BM25.")
            except Exception as e:
                # The dense-only fallback is a real degradation of the hybrid
                # channel, same class as the leg failure above — flagged so the
                # caller maps the answer onto degraded_availability.
                logger.error(f"Hybrid BM25+RRF fusion failed, falling back to dense-only: {e}")
                self.bm25_degraded = True
        logger.info(
            f"Extraction summary — graph={self.graph_name}, dense={dense_count}, "
            f"bm25={bm25_count}, fused={len(search_res)}, labels={labels_to_filter or []}, "
            f"filter_strategy={filter_strategy}"
        )
        if not search_res:
            logger.info("No documents found.")
            return search_res
        # The recorded order: fusion → empty check → file_id + CAP-1 enrichment.
        await self.enrich(search_res)
        return search_res

    # ------------------------------------------------------------------
    # Enrichment
    # ------------------------------------------------------------------

    async def enrich(self, results: list) -> None:
        """file_id enrichment + the CAP-1 identity join, in place, as the record measures them.

        ONE batched AQL resolves every chunk's ``file_id``; ``file_ids``
        becomes ``[file_id]`` or ``[]`` — never null, never a missing
        attribute. The CAP-1 join then resolves ``repo_id`` +
        ``bundle_version`` from ``okf_concepts_meta``; an absent identity
        document leaves the chunk unattributed with no warning, and a failing
        join (collection absent, transient DB error) skips the whole
        enrichment with an ERROR log — the leg is never broken.

        The CAP-1 join is ATTEMPTED only when the deployment runs the OKF
        pillar (``OKF_ENABLED=1``): on a deployment that does not, the
        collection is not there, so the lookup would fail on every query for
        a join that can never resolve. The chunks are then served unattributed
        and the retrieval keeps its normal outcome.
        """
        chunk_ids = [r["doc"].key for r in results if r["doc"].key]
        if not chunk_ids:
            return
        try:
            aql = f"""
                FOR doc IN `{self.collection_name}`
                    FILTER doc._key IN @chunk_ids
                    RETURN {{key: doc._key, file_id: doc.{ARANGO_FILE_ID_FIELD}}}
            """
            rows = await asyncio.to_thread(_materialized_rows, self._db, aql, {"chunk_ids": chunk_ids})
            file_id_by_key = {row["key"]: row["file_id"] for row in rows}
            for r in results:
                fid = file_id_by_key.get(r["doc"].key)
                r["doc"].file_ids = [fid] if fid else []
        except Exception as e:
            # The enrichment failing wholesale leaves the chunks unattributed;
            # the recorded behavior logs and continues on the CAP-1 join only —
            # the file_id leg is the chunk's core identity, so its failure is
            # a failed retrieval (the caller maps it onto a transient failure).
            logger.error(f"file_id enrichment failed: {e}")
            raise
        if not self._config.okf_identity_enabled:
            # The OKF pillar is NOT deployed in this deployment: the identity
            # join has nothing to join, so it is not attempted at all — no
            # query, no ERROR log, no degradation. The chunks are served
            # unattributed, exactly as the recorded contract describes for an
            # absent identity document.
            return
        try:
            identity_aql = f"""
                FOR doc IN `{self.collection_name}`
                    FILTER doc._key IN @chunk_ids
                    LET meta = FIRST(
                        FOR m IN {OKF_CONCEPTS_META_COLLECTION}
                            FILTER m.graph_name == @graph_name
                                AND m.concept_id == doc.{ARANGO_FILE_ID_FIELD}
                            RETURN m
                    )
                    RETURN {{key: doc._key, repo_id: meta.repo_id, bundle_version: meta.bundle_version}}
            """
            identity_rows = await asyncio.to_thread(
                _materialized_rows,
                self._db,
                identity_aql,
                {"chunk_ids": chunk_ids, "graph_name": self.graph_name},
            )
            identity_by_key = {row["key"]: row for row in identity_rows}
            for r in results:
                ident = identity_by_key.get(r["doc"].key) or {}
                if ident.get("repo_id"):
                    r["doc"].repo_id = ident["repo_id"]
                if ident.get("bundle_version") is not None:
                    r["doc"].bundle_version = ident["bundle_version"]
        except Exception as e:
            logger.error(f"OKF identity enrichment failed (chunk identity left as-is): {e}")
            if _is_missing_okf_collection(e):
                # The OKF pillar is NOT deployed (its control-plane collections
                # do not exist): the identity join has nothing to join. The
                # recorded contract's "collection-level tolerated absence" —
                # the chunks are served unattributed and the retrieval keeps
                # its normal outcome. A deployment that RUNS the pillar keeps
                # the degradation for every OTHER join failure.
                return
            self.cap1_degraded = True
