# Copyright (C) 2026 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0
"""The ArangoDB corpus reader: the dense and BM25 legs, the view availability
check, the enrichment and the chunk read — the ported corpus stages.

Ported from the legacy retriever (``genieai_retriever_arangodb.py``) and the
recorded agent lane (``capabilities/adapters/arango_retrieval.py``):

* **Dense leg** — brute-force exact-cosine over ``<graph>_SOURCE`` (the
  deployed ``use_approx_search=false``; the approximate flip is gated on a
  measured recall delta, ADR agentic-018 T16, and refused at request time).
  The recorded call is ``asimilarity_search_with_relevance_scores``
  (COSINE, relevance = identity): the label clause applies BEFORE the sort,
  the AQL cuts the top ``k`` by score, and ``score_threshold`` filters the
  top-``k`` AFTER the cut, in Python. Reordering those two steps would
  change the result set.
* **BM25 leg** — an ArangoSearch view ``<graph>_BM25_VIEW`` over the chunk
  ``text`` (+ ``chunk_labels``). The view tokenizes the RAW query (never the
  prefixed one). Availability is the LINK SPEC, not just the name: a view
  linked without the configured analyzer, missing the two fields, or
  standing without its link answers every query with zero rows —
  indistinguishable from "no lexical hits" when only the name is checked.
  A confirmed-good spec is trusted for ``BM25_VIEW_SPEC_RECHECK_TTL_S``;
  each failure KIND is reported once per EPISODE. Never raises — a missing
  or drifted view degrades dense-only AND the leg reports the degradation
  (the verdict beside the rows; #2815).
* **Label filter** — the same AND/OR strategy applied twice: as an AQL
  clause inside both legs (injected pre-``LIMIT`` so a wrong-label chunk
  never consumes a top-k slot), and again in Python per result row
  (defense in depth; the database-side filter is not trusted on its own).
* **file_id enrichment** — ONE batched AQL for all surviving chunks;
  ``file_ids`` is ``[file_id]`` or ``[]``, never null and never missing.
* **CAP-1 identity enrichment** — the okf-server batched endpoint
  (``IdentityResolver`` port), additive and failure-isolated: an endpoint
  problem leaves the chunks unattributed exactly as before — it never
  breaks the leg.
* **Chunk read** — one bind-variable AQL (the collection name itself is a
  bind variable, never interpolated), bounded by the AQL ``LIMIT`` to the
  chunk count, joined with blank lines; the truncated flag reports whether
  the cap cut the read.

Every blocking driver call runs inside ``asyncio.to_thread`` so the event
loop never blocks on ArangoDB (python-arango answers with a lazy Cursor,
which supports neither slicing nor ``len``).
"""

import asyncio
import contextlib
import logging
import time

from retrieval_service.config import BM25_VIEW_SPEC_RECHECK_TTL_S
from retrieval_service.core.policy import apply_ceiling, chunk_passes_label_filter, rrf_fuse
from retrieval_service.ports import ReadResult, ResolvedIdentity, RetrievedChunk

logger = logging.getLogger(__name__)

ARANGO_TEXT_FIELD = "text"
ARANGO_EMBEDDING_FIELD = "embedding"
ARANGO_FILE_ID_FIELD = "file_id"


def _escape_aql_string(value) -> str:
    """Escape a value for interpolation into an AQL string literal.

    A label is DATA, but it is interpolated into AQL TEXT: a double quote in
    a label would close the string literal and the rest of the label would
    be read as AQL. The backslash is escaped FIRST because it is AQL's own
    escape character — doubling it before the quote keeps the two escapes
    independent. A raw newline, CR or tab breaks the AQL string literal the
    same way a quote does.
    """
    escaped = str(value).replace("\\", "\\\\").replace('"', '\\"')
    return escaped.replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t")


def build_aql_filter_clause(labels_to_filter, filter_strategy) -> str:
    """Build the AQL ``FILTER`` clause for the given labels + strategy.

    Returns ``""`` when no labels are requested — no clause is emitted at
    all.
    """
    if not labels_to_filter:
        return ""
    labels_array = "[" + ", ".join(f'"{_escape_aql_string(label)}"' for label in labels_to_filter) + "]"
    if filter_strategy == "AND":
        return f"FILTER (doc.chunk_labels != null) AND ({labels_array} ALL IN doc.chunk_labels)"
    if filter_strategy == "OR":
        return f"FILTER (doc.chunk_labels != null) AND ({labels_array} ANY IN doc.chunk_labels)"
    raise ValueError(f"Invalid filter_strategy: {filter_strategy}. Expected one of AND, OR.")


def _materialized_rows(db, aql, bind_vars) -> list:
    """Run one AQL and return its rows as a plain list (the lazy-Cursor rule)."""
    return list(db.aql.execute(aql, bind_vars=bind_vars))


class ArangoCorpusAdapter:
    """Reads the corpus for one deployment through one ArangoDB database.

    ``identity`` is the okf-server batched identity client, or None when the
    deployment did not wire the service credential — the enrichment is then
    SKIPPED with one warn (a config state, not a leg failure).
    """

    def __init__(
        self,
        db,
        distance_strategy: str = "COSINE",
        analyzer: str = "text_en",
        identity=None,
        use_approx_search: bool = False,
    ):
        self._db = db
        self._distance_strategy = distance_strategy
        self._analyzer = analyzer
        self._identity = identity
        self._use_approx = use_approx_search
        # graph_name -> the monotonic time of the last spec verification
        # (#2420): trusted for BM25_VIEW_SPEC_RECHECK_TTL_S, then re-read.
        self._bm25_views_ensured: dict[str, float] = {}
        # graph_name -> the reported failure SIGNATURE; popped on a good
        # check — a recovery closes the episode, a changed signature
        # re-fires, an unchanged state never spams per request.
        self._bm25_views_warned: dict[str, str] = {}
        self._identity_skip_warned = False

    @staticmethod
    def assert_read_only(db) -> None:
        """Demand a credential that cannot create schema, and fail by name.

        The corpus credential is read-only by construction (ADR agentic-018
        T15, #2457: database-level ro, no collection rights beyond reads).
        ArangoDB exposes a user's access level only by refusing an operation,
        so the probe IS a creation attempt on a sentinel collection: a 403
        (forbidden, errorNum 11) is the pass - a 401 is a wrong credential,
        never a read-only one, and ArangoDB labels it errorNum 11 too. A
        granted creation is dropped immediately and then reported as a
        failure; a sentinel a crashed earlier probe left behind is removed
        and the clean answer demanded. The service must never hold DDL
        rights: a schema write from the serving path is exactly what the
        least-privilege posture removes.
        """
        # NO leading underscore: ArangoDB refuses system-style collection
        # names for non-superadmin users with errorNum 1208 BEFORE any
        # authorization check (measured on 3.12), so an underscore name would
        # never reach the 403 this probe reads - and would fail every boot.
        sentinel = "genie_readonly_probe"
        for attempt in (1, 2):
            created = False
            try:
                db.create_collection(sentinel)
                created = True
            except Exception as failure:  # noqa: BLE001 - a refusal is the pass, judged below
                # python-arango exposes error_code (ArangoDB's own number) and
                # http_code. The HTTP code decides: a read-only user is refused
                # with 403 (errorNum 11 - forbidden), while a WRONG credential
                # is 401, which ArangoDB also labels errorNum 11. Reading the
                # error number alone would pass a typo'd password and leave
                # every later request 401ing behind a green boot.
                code = getattr(failure, "error_code", None)
                http_code = getattr(failure, "http_code", None)
                if http_code == 403:
                    return
                if attempt == 1 and code == 1207:
                    # A crashed earlier probe left the sentinel behind: it is
                    # ours to remove, then the clean answer is demanded. The
                    # delete needs the credential that created it - a
                    # read-only one is refused, which IS the pass.
                    with contextlib.suppress(Exception):
                        db.delete_collection(sentinel)
                    continue
                raise
            if created:
                break
        # The credential could create a collection: clean up, then refuse.
        with contextlib.suppress(Exception):  # the refusal below is the outcome
            db.delete_collection(sentinel)
        raise ValueError(
            "the corpus ArangoDB credential is not read-only: it can create collections. "
            "The retrieval service must authenticate with its own read-only user "
            "(database-level ro, ADR agentic-018 T15) - never root or a read-write one."
        )

    # ------------------------------------------------------------------
    # The dense leg
    # ------------------------------------------------------------------

    async def dense_search(
        self,
        graph_name: str,
        embedding: list[float],
        k: int,
        score_threshold: float | None,
        labels: list[str],
        filter_strategy: str,
    ) -> list[RetrievedChunk]:
        """The recorded dense leg: exact cosine, threshold AFTER the top-k cut."""
        if self._use_approx:
            raise ValueError(
                "RETRIEVER_ARANGO_USE_APPROX_SEARCH=true is refused: the approximate-search flip is "
                "gated on a measured recall delta (ADR agentic-018 T16, slice #2459). The exact scan "
                "is the only served mode until that measurement lands."
            )
        filter_clause = build_aql_filter_clause(labels, filter_strategy)
        score_func, sort_order = self._score_func()
        # The RETURN projects key/text/score ONLY — the langchain-arangodb
        # shape this port reproduces (its search-result metadata is EMPTY:
        # no chunk_labels, no embedding, no file_id). Two behaviors ride on
        # that shape, and the parity harness pins both:
        #   * the defense-in-depth label post-filter below sees NO labels on
        #     the dense rows, so an ACTIVE label filter drops EVERY dense
        #     result — the recorded quirk, reproduced faithfully, not fixed
        #     (the BM25 leg, whose rows carry real labels, carries the
        #     filtered result);
        #   * the adaptive selection's chunk embeddings arrive through the
        #     batched AQL fallback (``fetch_chunk_embeddings``), exactly as
        #     the legacy's adaptive branch fetches them.
        aql = f"""
            FOR doc IN @@collection
                {filter_clause}
                LET score = {score_func}(doc.{ARANGO_EMBEDDING_FIELD}, @embedding)
                SORT score {sort_order}
                LIMIT @k
                RETURN {{
                    "key": doc._key,
                    "text": doc.{ARANGO_TEXT_FIELD},
                    "score": score
                }}
        """
        bind_vars = {"@collection": f"{graph_name}_SOURCE", "embedding": embedding, "k": k}
        try:
            rows = await asyncio.to_thread(_materialized_rows, self._db, aql, bind_vars)
        except Exception as e:
            logger.error(f"Error during similarity search on '{graph_name}': {e}")
            return []
        results: list[RetrievedChunk] = []
        for row in rows:
            raw_score = row.get("score")
            if raw_score is None:
                # A chunk without an embedding cannot be scored: not a dense
                # candidate. Skipping is safe AFTER the LIMIT — a null sorts
                # LAST, so the skip can never evict a scored candidate.
                continue
            results.append(self._row_to_chunk(row, float(raw_score), graph_name))
        # The recorded wrapper applies score_threshold AFTER the top-k cut.
        if score_threshold is not None:
            results = [r for r in results if r.score >= score_threshold]
        # Defense-in-depth label filter on the DENSE results: the AQL clause
        # is not trusted on its own (the langchain-arangodb 0.0.4 failure
        # class was a silently-ignored filter clause).
        if labels and results:
            results = [r for r in results if chunk_passes_label_filter(r.chunk_labels, labels, filter_strategy)]
        return results

    def _score_func(self) -> tuple[str, str]:
        if self._distance_strategy == "COSINE":
            return "COSINE_SIMILARITY", "DESC"
        if self._distance_strategy == "EUCLIDEAN_DISTANCE":
            return "L2_DISTANCE", "ASC"
        raise ValueError(f"Invalid distance strategy: {self._distance_strategy}.")

    def _row_to_chunk(self, row: dict, score: float, graph_name: str) -> RetrievedChunk:
        return RetrievedChunk(
            key=row.get("key"),
            text=row.get(ARANGO_TEXT_FIELD) or "",
            score=score,
            chunk_labels=row.get("chunk_labels") or [],
            file_id=row.get(ARANGO_FILE_ID_FIELD),
            graph_name=graph_name,
            embedding=row.get(ARANGO_EMBEDDING_FIELD),
        )

    # ------------------------------------------------------------------
    # The BM25 leg
    # ------------------------------------------------------------------

    async def bm25_search(
        self,
        graph_name: str,
        query: str,
        labels: list[str],
        filter_strategy: str,
        k: int,
        bm25_candidates: int = 50,
    ) -> tuple[list[RetrievedChunk], bool]:
        """Run a BM25 lexical search over the chunk view.

        Tokenizes the RAW query (never the prefixed one). The candidate cap
        is ``max(k, RETRIEVER_HYBRID_BM25_CANDIDATES)``. The label clause is
        injected pre-``LIMIT``, and every returned row is re-checked in
        Python. Never raises — logs and returns the rows plus the degraded
        verdict (``True`` when the view is absent or drifted, or the query
        raised; the rows are ``[]`` then).
        """
        if not await self.check_bm25_view(graph_name):
            # View absent or drifted — dense-only, without querying a broken
            # view; the availability check reported which verdict, once. The
            # verdict rides beside the rows so the caller reports the channel
            # (contract.py: a channel that degraded is named, never silent).
            return [], True
        view_name = f"{graph_name}_BM25_VIEW"
        n = max(k, bm25_candidates)
        filter_clause = build_aql_filter_clause(labels, filter_strategy)
        aql = f"""
            FOR doc IN `{view_name}`
                SEARCH ANALYZER(doc.{ARANGO_TEXT_FIELD} IN TOKENS(@query, @analyzer), @analyzer)
                {filter_clause}
                LET _bm25_score = BM25(doc)
                SORT _bm25_score DESC
                LIMIT @n
                RETURN {{
                    "key": doc._key,
                    "text": doc.{ARANGO_TEXT_FIELD},
                    "chunk_labels": doc.chunk_labels,
                    "file_id": doc.{ARANGO_FILE_ID_FIELD},
                    "score": _bm25_score
                }}
        """
        bind_vars = {"query": query, "analyzer": self._analyzer, "n": n}
        results: list[RetrievedChunk] = []
        try:
            rows = await asyncio.to_thread(_materialized_rows, self._db, aql, bind_vars)
            for row in rows:
                if not chunk_passes_label_filter(row.get("chunk_labels"), labels, filter_strategy):
                    continue
                score = float(row.get("score") or 0.0)
                results.append(self._row_to_chunk(row, score, graph_name))
        except Exception as e:
            logger.error(f"BM25 search failed on view '{view_name}': {e}")
            return [], True
        return results, False

    async def check_bm25_view(self, graph_name: str) -> bool:
        """Verify the ArangoSearch BM25 view over ``<graph>_SOURCE`` is usable.

        The view has ONE creator — dataprep, at ingest (ADR-017 D13); the
        retriever never writes schema. A missing view degrades the BM25
        channel fail-soft to dense-only. Availability is the LINK SPEC, not
        just the name (#2420). Never raises. Returns True when the view is
        available.
        """
        verified_at = self._bm25_views_ensured.get(graph_name)
        if verified_at is not None and (time.monotonic() - verified_at) < BM25_VIEW_SPEC_RECHECK_TTL_S:
            return True

        view_name = f"{graph_name}_BM25_VIEW"
        collection = f"{graph_name}_SOURCE"
        try:
            # ONE fetch answers existence AND spec: db.view() returns the
            # view's properties and raises (HTTP 404) when the view is
            # absent — no separate views() listing round trip.
            properties = await asyncio.to_thread(self._db.view, view_name) or {}
            link = (properties.get("links") or {}).get(collection)
            drift = None
            if not link:
                drift = f"no link on '{collection}'"
            elif self._analyzer not in (link.get("analyzers") or []):
                # Membership, not list equality: extra analyzers (or another
                # order) still answer every query with the required one.
                drift = f"required analyzer '{self._analyzer}' not in analyzers {link.get('analyzers')}"
            elif not link.get("includeAllFields"):
                # With includeAllFields the link indexes EVERY field with the
                # link's analyzers; without it, the two named fields must be
                # linked (and a per-field analyzer override that drops the
                # required analyzer zeroes BM25 rows silently).
                for field_name in (ARANGO_TEXT_FIELD, "chunk_labels"):
                    entry = (link.get("fields") or {}).get(field_name)
                    if entry is None:
                        drift = f"missing fields [{field_name}]"
                        break
                    override = entry.get("analyzers") if isinstance(entry, dict) else None
                    if override and self._analyzer not in override:
                        drift = f"field '{field_name}' overrides its analyzers to {override}"
                        break
            if drift:
                signature = f"drift: {drift}"
                if self._bm25_views_warned.get(graph_name) != signature:
                    self._bm25_views_warned[graph_name] = signature
                    logger.warning(
                        f"BM25 view '{view_name}' is linked with a drifted spec ({drift}) — "
                        f"degrading to dense-only for '{collection}'. Dataprep skips an existing "
                        f"view (the single writer, ADR-017 D13): drop or re-link the view to "
                        f"restore the channel — the service never writes schema."
                    )
                return False
            # Cache on success only (timestamped: re-read after the TTL).
            self._bm25_views_ensured[graph_name] = time.monotonic()
            # A recovery closes the episode: the next failure re-announces.
            self._bm25_views_warned.pop(graph_name, None)
            return True
        except Exception as e:
            status_code = getattr(getattr(e, "response", None), "status_code", None)
            if status_code == 404 or "404" in str(getattr(e, "http_code", "")):
                if self._bm25_views_warned.get(graph_name) != "missing":
                    self._bm25_views_warned[graph_name] = "missing"
                    logger.warning(
                        f"BM25 view '{view_name}' does not exist yet (dataprep creates it at ingest) — "
                        f"degrading to dense-only for '{collection}'."
                    )
                return False
            if self._bm25_views_warned.get(graph_name) != "check_error":
                self._bm25_views_warned[graph_name] = "check_error"
                logger.error(f"Failed to check BM25 view '{view_name}': {e}")
            return False

    # ------------------------------------------------------------------
    # Enrichment
    # ------------------------------------------------------------------

    async def enrich(self, graph_name: str, chunks: list[RetrievedChunk]) -> bool:
        """file_id + CAP-1 identity enrichment, in place.

        ONE batched AQL resolves every chunk's ``file_id`` (the chunk's core
        identity — its failure is a failed retrieval); the CAP-1 join then
        resolves ``repo_id`` + ``bundle_version`` through the okf-server
        batched endpoint. Returns False when the identity join failed — the
        chunks keep their unattributed shape, the leg is never broken.
        """
        if not chunks:
            return True
        chunk_ids = [c.key for c in chunks if c.key]
        if not chunk_ids:
            return True
        try:
            aql = f"""
                FOR doc IN `{graph_name}_SOURCE`
                    FILTER doc._key IN @chunk_ids
                    RETURN {{key: doc._key, file_id: doc.{ARANGO_FILE_ID_FIELD}}}
            """
            rows = await asyncio.to_thread(_materialized_rows, self._db, aql, {"chunk_ids": chunk_ids})
            file_id_by_key = {row["key"]: row.get(ARANGO_FILE_ID_FIELD) for row in rows}
            for c in chunks:
                c.file_id = file_id_by_key.get(c.key)
        except Exception as e:
            logger.error(f"file_id enrichment failed: {e}")
            raise
        return await self._enrich_identity(graph_name, chunks)

    async def _enrich_identity(self, graph_name: str, chunks: list[RetrievedChunk]) -> bool:
        if self._identity is None:
            self._warn_identity_skipped()
            return True
        concept_ids = [c.file_id for c in chunks if c.file_id]
        if not concept_ids:
            return True
        try:
            by_concept = await self._identity.resolve(graph_name, concept_ids)
        except Exception as e:
            logger.error(f"OKF identity enrichment failed (chunk identity left as-is): {e}")
            return False
        for c in chunks:
            ident = by_concept.get(c.file_id) if c.file_id else None
            if ident is not None:
                c.repo_id = ident.repo_id
                if ident.bundle_version is not None:
                    c.bundle_version = ident.bundle_version
        return True

    def _warn_identity_skipped(self) -> None:
        if not self._identity_skip_warned:
            self._identity_skip_warned = True
            logger.warning(
                "OKF identity join not configured (OKF_IDENTITY_JOIN_URL / OKF_IDENTITY_CLIENT_ID / "
                "OKF_IDENTITY_CLIENT_SECRET / OKF_KEYCLOAK_TOKEN_URL) — chunk identity enrichment skipped"
            )

    async def resolve_identity(self, graph_name: str, file_ids) -> dict[str, ResolvedIdentity]:
        """(graph_name, concept_id) pairs -> identities, for the ceiling check."""
        if self._identity is None:
            self._warn_identity_skipped()
            return {}
        ids = [fid for fid in file_ids if fid]
        if not ids:
            return {}
        return await self._identity.resolve(graph_name, ids)

    async def fetch_chunk_embeddings(self, graph_name: str, chunks: list[RetrievedChunk]) -> None:
        """The adaptive selection's chunk vectors, for rows whose leg carried none.

        The dense leg's rows carry no stored vector (the empty-metadata
        shape above); the legacy's adaptive branch fetches each row's
        embedding from the collection with a per-key AQL. ONE batched call
        here — the same rows, one round trip; a missing embedding leaves
        ``[]``, which the adaptive strategy refuses honestly.
        """
        keys = [c.key for c in chunks if c.key and not c.embedding]
        if not keys:
            return
        aql = f"""
            FOR doc IN `{graph_name}_SOURCE`
                FILTER doc._key IN @keys
                RETURN {{key: doc._key, embedding: doc.{ARANGO_EMBEDDING_FIELD}}}
        """
        try:
            rows = await asyncio.to_thread(_materialized_rows, self._db, aql, {"keys": keys})
        except Exception as e:
            logger.error(f"[ADAPTIVE] chunk embedding fetch failed: {e}")
            for c in chunks:
                if not c.embedding:
                    c.embedding = []
            return
        by_key = {row["key"]: row.get(ARANGO_EMBEDDING_FIELD) for row in rows}
        for c in chunks:
            if not c.embedding:
                emb = by_key.get(c.key)
                c.embedding = emb if isinstance(emb, list) and emb else []

    # ------------------------------------------------------------------
    # The chunk read
    # ------------------------------------------------------------------

    async def read_chunks(self, graph_name: str, file_id: str, max_chunks: int) -> ReadResult:
        """The chunk texts of one file, joined with blank lines.

        The collection name is a bind variable, never interpolated; the AQL
        ``LIMIT`` bounds the read to the chunk count plus one, so the
        truncated flag is exact. Rows sort by ``_key`` ASC (the ingest
        order).
        """
        aql = """
FOR doc IN @@collection
    FILTER doc.file_id == @file_id
    SORT doc._key ASC
    LIMIT @max_chunks
    RETURN {text: doc.text}
"""
        rows = await asyncio.to_thread(
            _materialized_rows,
            self._db,
            aql,
            {"@collection": f"{graph_name}_SOURCE", "file_id": file_id, "max_chunks": max_chunks + 1},
        )
        # The AQL shape ``{text: doc.text}`` emits the key with None when the
        # field is absent — coerce explicitly (the chunks adapter's rule).
        texts = [row.get("text") or "" for row in rows[:max_chunks]]
        return ReadResult(
            content="\n\n".join(texts),
            truncated=len(rows) > max_chunks,
            chunk_count=len(rows[:max_chunks]),
        )

    # ------------------------------------------------------------------
    # The retrieval assembly (one graph)
    # ------------------------------------------------------------------

    async def retrieve(
        self,
        graph_name: str,
        query: str,
        query_embedding: list[float],
        *,
        k: int,
        score_threshold: float | None,
        labels: list[str],
        filter_strategy: str,
        hybrid_enabled: bool,
        rrf_k: int,
        dense_weight: float,
        lexical_weight: float,
        bm25_candidates: int,
        allowed_repos: list[str] | None,
    ) -> tuple[list[RetrievedChunk], dict]:
        """One graph's full retrieval: dense + BM25 -> RRF -> enrich -> ceiling.

        The fusion runs BEFORE the empty check, so a BM25 hit can rescue a
        dense-empty result (the exact case lexical search excels at). A
        fusion error falls back to the dense-only list. Returns the chunks
        and the per-graph degradation report (``{"bm25": true}`` when the
        lexical channel degraded).
        """
        degraded: dict = {}
        dense_res = await self.dense_search(graph_name, query_embedding, k, score_threshold, labels, filter_strategy)
        bm25_res: list[RetrievedChunk] = []
        search_res: list[RetrievedChunk] = dense_res
        if hybrid_enabled:
            try:
                bm25_res, bm25_degraded = await self.bm25_search(
                    graph_name, query, labels, filter_strategy, k, bm25_candidates
                )
                if bm25_degraded:
                    degraded["bm25"] = True
                if bm25_res:
                    dense_items = [{"chunk": c, "score": c.score} for c in dense_res]
                    bm25_items = [{"chunk": c, "score": c.score} for c in bm25_res]
                    fused_all = rrf_fuse(
                        dense_items, bm25_items, k=rrf_k, dense_weight=dense_weight, lexical_weight=lexical_weight
                    )
                    search_res = [entry["chunk"] for entry in fused_all[:k]]
                    # The returned row's score IS the fused score (the legacy
                    # contract: the fused list carries the RRF contributions,
                    # not the winning leg's own score).
                    for entry in fused_all[:k]:
                        entry["chunk"].score = entry["score"]
            except Exception as e:
                logger.error(f"Hybrid BM25+RRF fusion failed, falling back to dense-only: {e}")
                degraded["bm25"] = True
        identity_ok = await self.enrich(graph_name, search_res)
        if not identity_ok:
            degraded["identity"] = True
        narrowed = apply_ceiling(search_res, allowed_repos)
        logger.info(
            f"Extraction summary — graph={graph_name}, dense={len(dense_res)}, "
            f"bm25={len(bm25_res)}, fused={len(narrowed)}, labels={labels}, "
            f"filter_strategy={filter_strategy}, degraded={degraded}"
        )
        return narrowed, degraded
