'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The concept-meta domain (MR 4o of the hexagonal carry-over, #2711 —
// carried verbatim from services/concept-meta-service.js): the canonical
// okf_concepts_meta UPSERT writer (Story 2.9.2, gap G9) with its race
// guard, downgrade protections and the #1020 claim reset; the drain
// requeue/stamp seams; the editor list/tree/links reads; the bundle
// manifest + discovery family; the RFC 7386 patch family; and the
// autocorrect planner/applier. Every storage effect crosses the
// concept-meta-store port; node:crypto and luxon arrive as injected deps
// (R1: the domain imports only ../port-check; the not-found and unique
// classifiers arrive as injected deps); the
// sibling services (edge-service naming, ingest-service label authority,
// conformance validation, the adaptive chat client) arrive as lazy
// thunks so the legacy jest.mock paths keep binding; the vocabulary,
// the parser, the safe-frontmatter stringify, modelCache, the config,
// the meter and the logger are the shim wiring.

const { assertPort } = require('../port-check');
const { parseTimestamp } = require('../timestamps');
const { dirnamePosix, normalizeBundlePath } = require('../repository/path-resolution');

const { PORT_MEMBERS } = require('../../ports/concept-meta-store');

// THE canonical drain-claim reset (the #1020 contract, one spelling instead
// of four): a row whose CONTENT changed must be CLAIMABLE NOW — a stale
// backoff park (§5.5 up to 15 min, §5.9 defer up to 6 h) would hide the new
// content from every lane until the park expired, a stale claim would age it
// toward the reaper, and a spent attempt budget (reaper cap 8) would
// dead-letter content that was never tried in its new form. All five fields
// belong to the NEW drain cycle, not the parked one. The AQL requeues
// (requeueRepoForRedrain / requeueFailedForReingest) spell the same set; this
// constant is the reference definition for update paths.
const DRAIN_CLAIM_RESET = {
  next_attempt_after: null,
  worker_claimed_at: null,
  // The lease owner goes with the claim: a requeued row is unowned, so the
  // lane that held it before the requeue cannot release it afterwards (its
  // token must not match anything).
  worker_claimed_by: null,
  ingest_attempts: 0,
  reindex_retry: 0,
  last_error: null
};

// The conformance-relevant frontmatter slice (title/type): a change here
// counts as a content change (it feeds the embedding context AND the
// conformance gate reads it — see applyUpdate's amendment history).
function conformanceFm(fm) {
  return JSON.stringify(fm ? { title: fm.title, type: fm.type } : null);
}

// #1859 — the ONE content-changed predicate: body-hash OR conformance-
// frontmatter change. BOTH update paths (applyUpdate for the upsert family,
// patchConceptMeta for the editor) drive DRAIN_CLAIM_RESET from THIS
// predicate — a title-only editor patch of a parked/dead-lettered concept
// resets the claim exactly like a re-import (the dead-letter-never-tried
// hazard closes on both paths, not one).
function contentChangedSince(existing, newer) {
  const hashChanged =
    newer.content_hash != null && existing.content_hash != null && newer.content_hash !== existing.content_hash;
  const fmChanged = conformanceFm(existing.frontmatter) !== conformanceFm(newer.frontmatter);
  return hashChanged || fmChanged;
}

// W3.2 (#3288): the SETTLED index statuses — a row here is terminal by
// conformance verdict, so an unchanged-content update must not un-settle it
// (applyUpdate's upsert-family guard), and a conformance-relevant CHANGE
// lifts it (patchConceptMeta's editor-path grant). 'failed' is deliberately
// absent: it wants the retry on re-ingest.
const SETTLED_INDEX_STATUSES = new Set(['indexed', 'rejected', 'skipped']);

/** True iff the parsed input carries no concept payload (no frontmatter AND
 * no body) — a partial persist (e.g. conformance issues), not a re-ingest. */
function isMinimalInput(parsed) {
  const p = parsed || {};
  return p.frontmatter == null && p.body == null;
}

/** AUTHOR-GRAPH LINK DEDUPE (2026-09-08 audit): the parser emits one entry
 * per OCCURRENCE (conformance counts per-occurrence) and composes from three
 * sources — body .md links, frontmatter links[], relations — so one target
 * commonly lands twice (real anchor from the body scan + an empty-label copy
 * from the converter's frontmatter list; live: EVERY crawl page carried the
 * duplicate pair). The STORED author graph keeps ONE entry per target,
 * preferring the labeled copy. Pure — no DB. */
function dedupeLinksForStorage(links) {
  const byTarget = new Map();
  for (const l of Array.isArray(links) ? links : []) {
    if (!l || !l.to_concept_id) continue;
    const prev = byTarget.get(l.to_concept_id);
    if (!prev || (!prev.label && l.label)) byTarget.set(l.to_concept_id, { ...l });
  }
  return [...byTarget.values()];
}

/** Compact LLM prompt — fits in <2k tokens for a 30-concept bundle. The
 * deterministic metadata is sufficient for an accurate description. */
function buildSummaryPrompt(m) {
  const conceptLines = m.concepts
    .map((c) => `${c.id}${c.is_index ? ' (root)' : ''} [${c.type || 'concept'}]: ${c.title || '(no title)'}`)
    .slice(0, 30)
    .join('\n');
  const linkLines = (m.links || [])
    .slice(0, 25)
    .map((l) => `  ${l.from_concept_id} -> ${l.to_concept_id}${l.weight !== 1.0 ? ` (weight=${l.weight})` : ''}`)
    .join('\n');
  return [
    `Summarize this OKF knowledge bundle in 2-4 sentences for a discovery index.`,
    `Bundle: ${m.name || '(unnamed)'} [domain=${m.domain || '?'}] version=${m.version || '?'}`,
    `Concepts (${m.summary_stats?.concept_count || m.concepts.length}):`,
    conceptLines,
    linkLines ? `Author links:\n${linkLines}` : '',
    'Output ONLY the 2-4 sentence summary, no preamble.'
  ]
    .filter(Boolean)
    .join('\n\n');
}

function mergeFrontmatter(target, patch) {
  const out = target && typeof target === 'object' && !Array.isArray(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch || {})) {
    if (value === null) {
      delete out[key];
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = mergeFrontmatter(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function deriveTitleFromBody(body) {
  if (!body) return null;
  const m = body.match(/^#{1,2}\s+(.+?)\s*$/m);
  return m ? m[1].trim() : null;
}

/**
 * @param {{
 *   store: import("../ports/concept-meta-store"),
 *   createHash: (algo: string) => { update(d: string): any; digest(e: string): string },
 *   DateTime: object,
 *   withSpan: (name: string, fn: (span: object) => Promise<any>) => Promise<any>,
 *   logger: object,
 *   modelCache: object,
 *   parserService: object,
 *   stringify: (body: string, fm: object) => string,
 *   config: object,
 *   LIFECYCLE_STATUSES: string[],
 *   ALL_TYPES: string[],
 *   CONTENT_TYPES: string[],
 *   STATUS_VALUES: string[],
 *   isArangoUniqueViolation: (err: object) => boolean,
 *   isArangoNotFound: (err: object) => boolean,
 *   recordOp: (operation: string, status: string) => void,
 *   graphNameForRepo: (repoId: string) => Promise<string>,
 *   composeIngestLabels: (repoDoc: object, labels: string[]) => string[],
 *   validateConcept: (parsed: object) => { issues: any[] },
 *   adaptiveChatCompletion: (arg: object) => Promise<object>,
 *   openAiChatUrl: (host: string) => string
 * }} deps — everything crosses here (no legacy, no node builtins).
 */
function createConceptMetaService(deps) {
  const {
    store,
    createHash,
    DateTime,
    withSpan,
    logger,
    modelCache,
    parserService,
    stringify,
    config,
    LIFECYCLE_STATUSES,
    ALL_TYPES,
    CONTENT_TYPES,
    STATUS_VALUES,
    isArangoUniqueViolation,
    isArangoNotFound,
    recordOp,
    graphNameForRepo,
    composeIngestLabels,
    validateConcept,
    adaptiveChatCompletion,
    openAiChatUrl
  } = deps;
  assertPort(store, 'concept-meta-store', PORT_MEMBERS);

  function nowIso() {
    return DateTime.now().toUTC().toISO();
  }

  /** sha256 hex of the concept body — the 2.9.1/2.9.5 content-hash dedup key.
   * CANONICAL (2026-08-16, live-caught run 11): hashed on the TRIMMED body —
   * different input modes (zip entry vs concepts[] vs stored file) round-trip
   * markdown with differing trailing/leading whitespace, and the dedup key
   * must be mode-invariant (identity = the content, not its edge whitespace). */
  function contentHash(body) {
    return createHash('sha256')
      .update(String(body || '').trim())
      .digest('hex');
  }

  /**
   * Build the first-class okf_concepts_meta doc from a parseConcept output
   * (parser-service.js:182+). Pure mapping — no DB. Null-safe (guard BEFORE
   * deref — review fix for the dead null guard).
   */
  function buildMetaDoc(repo_id, parsed, opts = {}) {
    const p = parsed || {};
    const fm = p.frontmatter || {};
    const path = p.path || '';
    const title = (fm.title && String(fm.title).trim()) || path.split('/').pop().replace(/\.md$/, '') || p.concept_id;
    const tags = Array.isArray(fm.tags) ? fm.tags : typeof fm.tags === 'string' ? [fm.tags] : [];
    const labels = Array.isArray(fm.labels) ? fm.labels : typeof fm.labels === 'string' ? [fm.labels] : [];
    const summary =
      (fm.description && String(fm.description).trim()) || (fm.summary && String(fm.summary).trim()) || '';
    const lifecycleStatus = LIFECYCLE_STATUSES.includes(p.status) ? p.status : 'draft'; // enum-validated
    const staleAfter = p.stale_after || null;
    // Story 2.9.3 (AC2): persist the parser's structural links so the post-index
    // edge writer can read them (additive — no consumer depends on the absence).
    // AUTHOR-GRAPH DEDUPE (2026-09-08 audit): the parser emits one entry per
    // OCCURRENCE (conformance counts per-occurrence) composed from three
    // sources — body .md links, frontmatter links[], relations — so one target
    // commonly lands twice (real anchor from the body scan + an empty-label
    // copy from the converter's frontmatter list; live: EVERY crawl page). The
    // stored author graph keeps ONE entry per target, preferring the labeled one.
    const links = dedupeLinksForStorage(Array.isArray(p.links) ? p.links : []);
    return {
      repo_id,
      concept_id: p.concept_id,
      path,
      // W4.1 (§6, ADR okf-046 D1): the containing directory — the §6 anchor
      // for relative path fields and links. The INTAKE carries the real one
      // (the zip entry's folder / the authorial path's dirname), because the
      // stored `path` flattens to a basename before this line runs; a caller
      // without one (editor create) falls back to the path's own dirname,
      // which is '' for the flat rows every existing repository stores.
      // Additive: older rows simply lack it, and the basename fallback keeps
      // them resolving unchanged.
      dir: typeof p.dir === 'string' ? normalizeBundlePath(p.dir).join('/') : dirnamePosix(path),
      // Born-right (David, 2026-08-31): the enqueueing ingest passes the repo's
      // CURRENT versioned graph name so the worker drains into the SAME graph
      // dataprep writes. The OKF_{repo_id} default is the legacy anchor only.
      graph_name: opts.graph_name || `OKF_${repo_id}`,
      bundle_version: p.bundle_version != null ? p.bundle_version : (opts.bundle_version ?? null),
      // #1721: the doc-repo file_id of the bundle zip this concept was
      // imported from — the ingest worker + dataprep mirror into THIS doc
      // instead of re-resolving the repo's NEWEST bundle (a concurrent
      // import of the same repo would cross the mirrors). Null on callers
      // without a bundle (editor create, legacy rows) — the mirror then
      // falls back to the newest-doc resolution.
      bundle_file_id: opts.bundle_file_id ?? null,
      title,
      type: fm.type || '',
      // D-G (#985): curation provenance — how this concept's type/labels were
      // decided ({method, resolved_by, label_source}, attached by the import
      // pipeline when a classification strategy was requested). Null on paths
      // that never curate (e.g. minimal persists, editor fm patches ride the
      // existing merge without re-classifying).
      curation: p.curation || null,
      // Story 4.8-amend (2026-08-19): index.md is the bundle ROOT/discovery entry —
      // `type: index` is the reserved marker. Persisted first-class so traversal has
      // a seed and serving can enumerate the entry point without string-matching.
      // D-A (#979, David's Stage-1 reject): the flag must NOT hinge on the authorial
      // type literal — David's bundle root carries type "BundleRoot", which imports
      // correctly refuse to clobber, yet it IS the index (path index.md / reserved
      // concept_id). Flag by identity; the authorial type never blocks detection.
      is_index: fm.type === 'index' || path === 'index.md' || p.concept_id === 'index',
      tags,
      labels,
      summary,
      links,
      frontmatter: fm,
      content_hash: contentHash(p.body),
      lifecycle_status: lifecycleStatus,
      index_status: 'parsed', // orchestrator/worker transitions to indexed|failed (2.9.1/2.9.4)
      trust_tier: p.trust_tier || 'unverified',
      stale_after: staleAfter,
      stale_after_instant: p.stale_after_instant ?? null, // W2.3: ms instant; null = never fresh (legacy rows have no column at all)
      superseded_by: typeof p.superseded_by === 'string' && p.superseded_by ? p.superseded_by : null, // W5.3: the RESOLVED replacing concept (§5.4); null = none/unresolved
      verified: p.verified ?? null,
      sources: Array.isArray(p.sources) ? p.sources : [],
      pii_state: 'unknown', // superseded on scan (2.8 pii-service); never downgraded on update
      last_good_index_at: null,
      // Story 4.8-amend (2026-08-19): content-only chunking — the concept's raw
      // markdown BODY + the orchestrator's ingest labels (ACL + KH + okf:v tag) are
      // persisted on the meta doc so the worker can POST directly to dataprep
      // WITHOUT a doc-repo files doc. The body is the content to chunk; ingest_labels
      // is what dataprep's LLM labeler selects from.
      body: p.body || '',
      ingest_labels: Array.isArray(opts.ingest_labels) ? opts.ingest_labels : [],
      created_at: nowIso(),
      updated_at: nowIso()
    };
  }

  /**
   * Single update path (was three copy-pasted blocks). `minimal` writes ONLY
   * the caller's patch (no clobber); a full update additionally protects
   * pii_state/last_good_index_at from downgrades.
   */
  async function applyUpdate(existing, repo_id, conceptId, parsed, opts, minimal, span) {
    let patch;
    if (minimal) {
      patch = { ...(opts.patch || {}) }; // ONLY caller-provided fields — never clobber
    } else {
      patch = { ...buildMetaDoc(repo_id, parsed, opts), ...(opts.patch || {}) };
      delete patch.created_at; // keep the original created_at on update
      // Fail-closed protection: a re-ingest must not silently un-block the PII
      // gate, erase indexing provenance, or downgrade an indexed concept back to
      // 'parsed' — indexed|failed transitions belong to the 2.9.4 worker alone
      // (2026-08-16 review fix; mirrors the pii_state rule).
      // AMENDED (2026-08-23, live-caught in the two-repo smoke): a MODIFIED
      // concept (content_hash CHANGED) MUST be allowed back to 'parsed' — that
      // is the re-index path. The unconditional block stranded modified
      // concepts at 'indexed' with stale chunks (the worker never re-claimed
      // them; version threading died silently). The protection now keeps the
      // terminal state only when the content is UNCHANGED (the dedup case).
      // AMENDED (2026-09-01, live-caught in the lifecycle E2E): the conformance
      // gate reads FRONTMATTER (title/type), so a rejection fix is often
      // frontmatter-only — while content_hash covers the BODY only. Keying the
      // escape purely on the body hash left rejected concepts at 'rejected'
      // forever (the steward fixed `type:`, nothing else could un-reject it).
      // A conformance-relevant frontmatter change (title/type) therefore counts
      // as a content change too (it also feeds the embedding context, so
      // re-indexing is correct, not wasteful).
      const contentChanged = contentChangedSince(existing, {
        content_hash: patch.content_hash,
        frontmatter: parsed.frontmatter
      });
      if (existing.pii_state && existing.pii_state !== 'unknown' && patch.pii_state === 'unknown') {
        delete patch.pii_state;
      }
      if (existing.last_good_index_at != null && patch.last_good_index_at == null) {
        delete patch.last_good_index_at;
      }
      // Story 4.8-amend (2026-08-19), widened (W3.2 #3288): a row in a SETTLED
      // status must not be silently un-settled back to 'parsed' by a re-ingest
      // of the SAME content — the steward fixes the frontmatter first, then the
      // next content-changing ingest re-validates. ('failed' is deliberately
      // NOT settled: it wants the retry on re-ingest.)
      if (SETTLED_INDEX_STATUSES.has(existing.index_status) && patch.index_status === 'parsed' && !contentChanged) {
        delete patch.index_status;
      }
      // THE claim-stamp reset lives HERE, in the ONE update path that computes
      // contentChanged (2026-11-14, the /simplify altitude round): every
      // hash-changing full update — re-import, split, any future write path —
      // inherits the #1020 contract without hand-building a patch. (Before this,
      // the import path reset NOTHING on a re-imported modified concept and
      // patchConceptMeta reset only 2 of the 5 fields — the exact hazard its own
      // rationale warns about.)
      if (contentChanged) Object.assign(patch, DRAIN_CLAIM_RESET);
    }
    patch.updated_at = nowIso();
    try {
      await store.updateRow(existing._key, patch);
    } catch (err) {
      recordOp('update', 'error');
      logger.error('Concepts-meta UPSERT update failed', { repo_id, concept_id: conceptId, error: err.message });
      throw err;
    }
    recordOp('update', 'success');
    logger.info('Concepts-meta UPSERT (update)', { repo_id, concept_id: conceptId });
    span.setAttribute('okf.meta.action', 'updated');
    return { action: 'updated', doc: { ...existing, ...patch, _key: existing._key, _id: existing._id } };
  }

  /**
   * Canonical UPSERT of a concept's okf_concepts_meta doc. Creates when absent,
   * updates when present, idempotent. Race-guarded against the unique
   * (repo_id, concept_id) index. Accepts an optional `patch` of extra fields
   * (e.g. { conformance_issues }) merged onto the doc.
   * @param {string} repo_id — required (falsy rejected: a repo-wide lookup hazard)
   * @param {object} parsed — parseConcept output (or a minimal {concept_id})
   * @param {object} [opts] { bundle_version?, bundle_file_id?, patch?: object }
   *   bundle_file_id (#1721) — the doc-repo file_id of the bundle zip the
   *   concept was imported from (the drain's exact mirror target). A FULL
   *   upsert of an existing row without it nulls the field; every caller
   *   that re-enqueues an imported concept must thread it (the import and
   *   the split operation do; patch-only callers are unaffected).
   * @returns {Promise<{action: 'created'|'updated', doc: object}>}
   */
  async function upsertConceptMeta(repo_id, parsed, opts = {}) {
    const p = parsed || {};
    if (!repo_id || !p.concept_id) {
      // Guard: on real arangojs an undefined bind key is JSON-dropped, which
      // degrades firstExample to repo-wide (arbitrary-doc overwrite). The unit
      // mock's strict equality can never catch this — reject at the boundary.
      throw new Error(
        `upsertConceptMeta requires repo_id and concept_id (got repo_id=${String(repo_id)}, concept_id=${String(p.concept_id)})`
      );
    }
    return withSpan('okf.meta.upsert', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      span.setAttribute('okf.concept_id', p.concept_id);
      const minimal = isMinimalInput(p);

      const existing = await store.findConceptDoc(repo_id, p.concept_id);
      if (existing) {
        // #1857 — createOnly (the split's parts 2..N): the row exists, so this
        // call REFUSES instead of taking the update path. A concurrent import
        // or editor create that landed between the split's pre-check and this
        // write fails LOUDLY (409 PART_ID_CONFLICT) — the unrelated row is
        // never silently overwritten by the upsert's update-on-match.
        if (opts.createOnly) {
          const err = new Error(
            `createOnly: concept ${p.concept_id} already exists in repo ${repo_id} — the create-only write refuses`
          );
          err.code = 'PART_ID_CONFLICT';
          err.status = 409;
          throw err;
        }
        try {
          return await applyUpdate(existing, repo_id, p.concept_id, p, opts, minimal, span);
        } catch (err) {
          if (isArangoNotFound(err)) {
            // TOCTOU: the doc vanished between find and update → create instead.
            logger.warn('Concepts-meta UPSERT: doc deleted mid-flight — retrying as create', {
              repo_id,
              concept_id: p.concept_id
            });
          } else {
            throw err;
          }
        }
      }

      try {
        // Create: a minimal persist seeds the doc with defaults (the G9 fix);
        // a full upsert writes the complete first-class field set.
        const merged = { ...buildMetaDoc(repo_id, p, opts), ...(opts.patch || {}) };
        const saved = await store.saveRow(merged);
        recordOp('create', 'success');
        logger.info('Concepts-meta UPSERT (create)', { repo_id, concept_id: p.concept_id });
        span.setAttribute('okf.meta.action', 'created');
        return { action: 'created', doc: { ...merged, ...(saved || {}) } }; // keep save's _key/_id/_rev
      } catch (err) {
        if (isArangoUniqueViolation(err)) {
          // Concurrent create lost the race → retry as update (unique index
          // guard). #1857: under createOnly the race is a REFUSAL, not an
          // update — the row that won the race must not be overwritten.
          const again = await store.findConceptDoc(repo_id, p.concept_id);
          if (again && !opts.createOnly) {
            return applyUpdate(again, repo_id, p.concept_id, p, opts, minimal, span);
          }
          if (again && opts.createOnly) {
            const cerr = new Error(
              `createOnly: concept ${p.concept_id} already exists in repo ${repo_id} — the create-only write refuses`
            );
            cerr.code = 'PART_ID_CONFLICT';
            cerr.status = 409;
            throw cerr;
          }
        }
        recordOp('create', 'error');
        logger.error('Concepts-meta UPSERT create failed', { repo_id, concept_id: p.concept_id, error: err.message });
        throw err;
      }
    });
  }

  /** Read one concept's meta doc (null when absent). The orchestrator's 4e
   * PRE-upsert read — the stored content_hash + index_status is the dedup basis
   * (2026-08-16 review fix: the post-upsert doc always carries the new hash). */
  async function getConceptMeta(repo_id, concept_id) {
    if (!repo_id || !concept_id) return null;
    return store.findConceptDoc(repo_id, concept_id);
  }

  /**
   * P0 hot-fix (David's re-test 2026-09-08): requeue EVERY meta row of a repo
   * for a full re-drain. Called on RETRACT (the serving graph was just DROPPED —
   * 'indexed' is meaningless once nothing serves; retract→ingest must rebuild)
   * and on PUBLISH (a new version's content — incl. fm/label edits — must reach
   * chunks; population was always a side effect of INDEXING, never of promote).
   * Clears the drain-lane claim stamps so lanes can claim immediately (a stale
   * claim would stall the requeue for JOB_TIMEOUT). The PII state is untouched —
   * this re-runs the DRAIN, not the import (efficiency mandate intact).
   * @param {string} repo_id
   * @returns {Promise<number>} rows requeued
   */
  async function requeueRepoForRedrain(repo_id, opts = {}) {
    if (!repo_id) return 0;
    // (the #1020 AQL rides the store adapter verbatim)
    return store.requeueRepoForRedrain(repo_id, opts.graphName);
  }

  /**
   * RE-INGEST FAILED CONCEPTS (David, 2026-10-14). The recovery path the product
   * already PROMISES but never built: the drain's dead-letter text says
   * "recovery = re-ingest" (ingestWorker.js:1237) and "failed concepts stay
   * recoverable via re-ingest (D4-b)" (:1269), yet nothing could reach it —
   * retracting the whole repo was the only way, which drops the serving graph and
   * re-ingests every concept.
   *
   * SCOPE: FAILED ONLY. Rows already 'indexed' are healthy and must not churn; the
   * drain would re-chunk and re-vectorize all of them for nothing. Rows 'rejected'
   * are excluded by the ingest hard-gate and are terminal by design.
   *
   * ingest_attempts: 0 IS LOAD-BEARING, not a tidy-up. The claim stamp increments
   * it and NOTHING decrements it — not the worker, not a successful index. The
   * reaper (_reapStuckParsed, ingestWorker.js:1212) dead-letters any 'parsed' row
   * with ingest_attempts >= OKF_INGEST_WORKER_MAX_CLAIMS (default 8), on an hourly
   * sweep. Requeue WITHOUT the reset and the rows are killed again within the
   * hour, which is exactly the failure mode re-ingest is meant to end.
   *
   * graph_name is deliberately PRESERVED (as requeueRepoForRedrain does): the
   * caller stamps it to the versioned serving name via stampRepoGraphName before
   * arming. Blanking it would let dataprep resurrect a dropped graph.
   *
   * @param {string} repo_id
   * @param {object} [opts]
   * @param {string} [opts.conceptId] scope to ONE concept (per-concept retry);
   *   omitted = every failed concept in the repo
   * @returns {Promise<{requeued: number, conceptIds: string[]}>}
   */
  async function requeueFailedForReingest(repo_id, opts = {}) {
    if (!repo_id) return { requeued: 0, conceptIds: [] };
    const conceptId = opts.conceptId || null;
    // (the conditional-bind AQL rides the store adapter verbatim — the
    // @cid ternary is load-bearing)
    const rows = await store.requeueFailedForReingest(repo_id, conceptId);
    const conceptIds = Array.isArray(rows)
      ? rows.map((r) => (r && r.concept_id ? r.concept_id : r)).filter(Boolean)
      : [];
    return { requeued: conceptIds.length, conceptIds };
  }

  /** NAME AUTHORITY (David's v9 wedge, 2026-09-08): stamp every meta row's
   * graph_name to the drain's born-right serving name. Stale stamps made the
   * drain write into the OLD version's name — dataprep's ensure-graph then
   * RESURRECTED the graph retract had just dropped. The ingest-arm calls this
   * right before arming, so the drain target and the serving name can never
   * disagree.
   *
   * CAP-1 (chat-source resolution, 2026-11-04): the same stamp carries the
   * drained VERSION onto every row (bundle_version) — the retrieval-side
   * enrichment join reads it to give each citation its identity. The graph
   * name embeds the version but the rows must carry it as FIRST-CLASS data
   * (no graph-name parsing downstream — the spec's dirty-hack ban). Import
   * rows are born with bundle_version null (no version exists before mint);
   * this stamp is the single writer that binds rows to the drained version. */
  async function stampRepoGraphName(repo_id, graph_name, bundle_version = null) {
    if (!repo_id || !graph_name) return 0;
    // (the stamp AQL rides the store adapter verbatim)
    return store.stampRepoGraphName(repo_id, graph_name, bundle_version);
  }

  /** Story #978 — list a repo's concept meta rows for the Studio editor's left
   * rail. KEEP the fields the UI consumes (no body — that rides on the
   * per-concept GET). Sorted: failed first (needs attention), then parsed
   * (pending index), then the rest; title ascending within each band.
   *
   * NON-BLOCKING LOAD (David, 2026-09-12): a large repo returned as ONE payload
   * blocked the editor until the browser complained. With { limit } the query
   * pages (LIMIT offset, limit) and returns { total, offset, limit, concepts }
   * so the client can fetch in chunks with a REAL progress bar; without opts
   * the legacy full-array shape is returned (all other callers unchanged). */
  async function listConceptsMeta(repo_id, opts = {}) {
    if (!repo_id) return [];
    // limit: ONLY clamp when the caller actually passed one — a bare call must
    // stay on the legacy full-array branch (limit 0), never paginate to 1 row.
    const hasLimit = opts.limit !== undefined && opts.limit !== null && opts.limit !== '';
    const limit = hasLimit ? Math.max(1, Math.min(500, parseInt(opts.limit, 10) || 1)) : 0;
    const offset = Math.max(0, parseInt(opts.offset, 10) || 0);
    if (!limit) {
      return store.listConceptsMetaAll(repo_id);
    }
    const totalRows = await store.countRepoConcepts(repo_id);
    const concepts = await store.listConceptsMetaPage(repo_id, offset, limit);
    return { total: totalRows[0] || 0, offset, limit, concepts };
  }

  /** W9 (concept tree browse, 2026-11-08) — the PAGINATED TREE INDEX the
   * citizen's modal browser walks. One page of the repo's concepts, each as
   * {concept_id, title, links[]} where links are the OUTGOING AUTHOR edges
   * ONLY (source=='author' on the repo graph's _LINKS_TO). This is the
   * scale-safe split the spec freezes: author edges are ~13-16k per large
   * repo and are the structure the settle path materialized deliberately;
   * the raw parser edge set reaches 483k rows (Bali) and the meta rows' own
   * links[] stay on the per-concept CAP-2 fetch, never in this index.
   *
   * Contract mirrors listConceptsMeta's paginated branch (offset/limit, clamp
   * 1..500, default 200) so the client assembles with the same guards:
   *   { total, offset, limit, concepts } — out-of-range offset yields an
   * empty page with total still true (AQL LIMIT past the end), so a walker
   * can never over-read the corpus and the whole repo needs ≤ ceil(total/200)
   * pages, never one payload.
   *
   * Graph naming borrows the EDGE WRITER's own authority (edge-service
   * graphNameForRepo — registry-derived, versioned; the OKF_${repo_id} string
   * is its legacy fallback, never invented here). A repo whose graph was
   * never drained (a steward reading a draft) has no _LINKS_TO collection:
   * the index degrades to links: [] instead of erroring — the walk is
   * content-complete through the list, the links are an affordance. */
  /** W9 perf fix (David, 2026-11-08 — "optimized for handling large
   * repositories"): the first tree page must never gateway-timeout. Live
   * evidence: the original per-row correlated join (200 subqueries × an
   * un-indexed 483k-row _LINKS_TO scan) took >300 s per page on Bali — the
   * dialog 504'd before anything rendered. Two-part fix:
   *   1. LAZY PERSISTENT INDEXES — `okf_concepts_meta` on `repo_id` and each
   *      graph's `_LINKS_TO` on `from_concept_id`, ensured on first read,
   *      cached per process, NON-FATAL on failure (the batched scan below
   *      still serves). This also heals repos already drained before the
   *      index existed — no re-ingest needed.
   *   2. BATCHED JOIN — the page's links come from ONE filtered edges scan
   *      (`from_concept_id IN <page ids>`, index-served) collected per from,
   *      instead of one correlated scan PER ROW. */
  const treeIndexReady = new Set();

  /** Ensure a persistent index exists on [fields]; cache the verdict per
   * collection so steady-state reads pay nothing. Never throws. */
  async function ensureTreeIndex(_db, collection, fields) {
    const key = `${collection}:${fields.join(',')}`;
    if (treeIndexReady.has(key)) return;
    // the ensure/never-throw rule rides the store adapter (the error message
    // rides the answer); cached on success only — a failure retries next call
    const ensured = await store.ensureTreeIndex(collection, fields);
    if (ensured === true) {
      treeIndexReady.add(key);
    } else {
      logger.warn(`okf.tree index check failed (non-fatal)`, { collection, fields, error: ensured });
    }
  }

  async function listConceptTree(repo_id, opts = {}) {
    if (!repo_id) return { total: 0, offset: 0, limit: 200, concepts: [] };
    // Page size: default 200, clamp 1..500 — identical to listConceptsMeta.
    const hasLimit = opts.limit !== undefined && opts.limit !== null && opts.limit !== '';
    const limit = hasLimit ? Math.max(1, Math.min(500, parseInt(opts.limit, 10) || 1)) : 200;
    const offset = Math.max(0, parseInt(opts.offset, 10) || 0);
    return withSpan('okf.concept_tree.list', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      span.setAttribute('okf.tree.offset', offset);
      span.setAttribute('okf.tree.limit', limit);
      const totalRows = await store.countRepoConcepts(repo_id);
      const total = totalRows[0] || 0;
      // The graph name is the EDGE WRITER's derivation, not a local copy
      // (the injected lazy thunk — the edge service owns the naming rule).
      const graph = await graphNameForRepo(repo_id);
      const edgeName = graph ? `${graph}_LINKS_TO` : null;
      // House precedent (graph-lifecycle-service.js): .exists() is called BARE —
      // an absent collection returns false (the no-graph degrade below), while a
      // transient DB fault THROWS and surfaces as a 500 instead of silently
      // serving a link-less index for a drained repo (review r0).
      const edgesReady = edgeName ? await store.collectionExists(edgeName) : false;
      // Scale indexes (see the helper above): always the meta lookup, the
      // edges lookup only when this repo's graph was actually drained.
      await ensureTreeIndex(null, 'okf_concepts_meta', ['repo_id']);
      if (edgesReady) await ensureTreeIndex(null, edgeName, ['from_concept_id']);
      // (both page AQLs — the batched author-edges join and the link-less
      // degrade — ride the store adapter verbatim)
      const rows = await store.conceptTreePage(repo_id, offset, limit, edgesReady ? edgeName : null);
      span.setAttribute('okf.tree.returned', (rows || []).length);
      return { total, offset, limit, concepts: rows || [] };
    });
  }

  /** Resolve a concept's meta row by concept_id across ALL repos (the dataprep
   * completion callback knows only the concept_id — Story 4.8-amend content-only
   * chunking). null when absent or ambiguous. */
  async function getConceptMetaFromAnyRepo(concept_id) {
    if (!concept_id) return null;
    const rows = await store.getConceptMetaFromAnyRepo(concept_id);
    if (!rows || rows.length !== 1) return null; // absent OR ambiguous (2 repos, same concept_id)
    return rows[0];
  }

  /**
   * EVERY repo_id whose meta rows hold concept_id — the #1817 restore resolver's
   * candidate list. getConceptMetaFromAnyRepo folds ambiguity to null, which is
   * right for dataprep completion but wrong here: a RESTRICTED twin must not
   * hide a visible repo that legitimately holds the concept — the caller
   * (resolveConceptRepo) filters candidates by the per-repo fences, so it needs
   * all of them. Order is irrelevant; the visibility filter decides.
   */
  async function listReposForConcept(concept_id) {
    if (!concept_id) return [];
    const rows = await store.listReposForConcept(concept_id);
    return rows || [];
  }

  /**
   * W8 (EPIC-8 slice 1): purge the repo's concept-keyed ingestion_log rows on
   * repo DELETE. dataprep's _write_ingestion_log keys per-concept progress rows
   * on file_id == concept_id (content-only chunking has no files doc, so
   * doc-repo's file DELETE — which does purge per-FILE rows — never reaches
   * them); a deleted repo left them orphaned forever, polluting the collection
   * the admin UI and log queries read.
   *
   * 1:1 SAFETY — the one rule this query exists for: a row carries NO repo
   * stamp, so a concept_id held by more than one repository (clone /
   * shared-slug cases, the same ambiguity getConceptMetaFromAnyRepo treats as
   * null) shares its rows across those repos. The purge removes a concept's
   * rows only when the deleting repo is its SOLE live holder; the other
   * holder's drain history must survive the delete.
   *
   * Must run BEFORE the graph retract sweeps the repo's okf_concepts_meta rows
   * (that enumeration is the source of `mine`). NOT wired on retract — W7's D3
   * reversal made retract an unpublish that deliberately keeps history (bundle
   * zips survive; so does the ingestion history of the versions they carry).
   * Repo DELETE remains the only hard purge.
   */
  async function purgeConceptIngestionLogs(repo_id) {
    if (!repo_id) return { repo_id, purged: [] };
    return withSpan('okf.concept_meta.purge_ingestion_logs', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      // (the 1:1 sole-holder purge AQL rides the store adapter verbatim)
      const purged = await store.purgeConceptIngestionLogs(repo_id);
      span.setAttribute('okf.purged_count', (purged || []).length);
      logger.info('W8 ingestion_log purge: concept-keyed rows removed on repo delete', {
        repo_id,
        purged_count: (purged || []).length,
        concept_ids: (purged || []).slice(0, 20)
      });
      return { repo_id, purged: purged || [] };
    });
  }

  /** Story #978 — remove ONE concept's meta row. Returns the removed doc (or
   * null when absent → 404 at the controller). The graph/content sweep lives in
   * ingest-service.deleteConcept (which owns the repositoryService import). */
  async function deleteConceptMeta(repo_id, concept_id) {
    if (!repo_id || !concept_id) return null;
    const doc = await store.findConceptDoc(repo_id, concept_id);
    if (!doc) return null;
    await store.removeRow(doc._key);
    return doc;
  }

  /** Which of `concept_ids` exist in the repo — existence ONLY, one roundtrip
   * (the split's collision pre-check used to pay one FULL-document
   * getConceptMeta per part: up to 199 sequential roundtrips shipping up to
   * 250k-char bodies to answer a boolean). The W9 batched-join precedent.
   * @param {string} repo_id
   * @param {string[]} concept_ids
   * @returns {Promise<string[]>} the ids that exist (subset, order unspecified)
   */
  async function conceptIdsExist(repo_id, concept_ids) {
    if (!repo_id || !Array.isArray(concept_ids) || concept_ids.length === 0) return [];
    return store.conceptIdsExist(repo_id, concept_ids);
  }

  /** THE CONCEPT-DOCUMENT CEILING — the repo's over-ceiling concepts.
   *
   * The publish gate's backstop (the plan's §7): "no oversized concept may
   * persist by any path". A concept can reach the corpus by an import that
   * predates the ceiling, by a re-ingest of a legacy document, or by a future
   * write path that bypasses the editor's guard — so the PUBLISH boundary
   * checks the corpus itself.
   *
   * The query lives HERE, beside the other `okf_concepts_meta` reads, because
   * this module owns that collection. The publish path used to query it
   * directly, which put a second, differently-shaped AQL call in the middle of
   * the transition — and the lifecycle suite's mock queue is positional, so an
   * extra query there silently shifted every later expectation.
   *
   * `FILTER m.body != null` matters: a row with no body has `LENGTH(null)`,
   * which compares as null rather than as a number.
   *
   * @param {string} repo_id
   * @param {number} ceiling the effective ceiling in characters
   * @param {number} limit how many offenders to name
   * @returns {Promise<{count: number, offenders: Array<{concept_id: string, chars: number}>}>}
   */
  async function listOverCeiling(repo_id, ceiling, limit = 10) {
    if (!repo_id || !Number.isFinite(ceiling) || ceiling <= 0) return { count: 0, offenders: [] };
    const countRows = await store.listOverCeilingCount(repo_id, ceiling);
    const count = countRows[0] || 0;
    if (!count) return { count: 0, offenders: [] };
    const rows = await store.listOverCeilingOffenders(repo_id, ceiling, limit);
    return { count, offenders: rows || [] };
  }

  /** Count a repo's meta rows at a given index_status (bundle completion
   * check — the internal controller asks "are any concepts still parsed?"). */
  async function countByIndexStatus(repo_id, index_status) {
    if (!repo_id || !index_status) return 0;
    // #1647 ride-along: the FILTER m.repo_id read is index-served on large
    // repos by the migrate tier's index (okf_concepts_meta is a control-plane
    // collection, #2457) - no runtime ensure here.
    const rows = await store.countByIndexStatus(repo_id, index_status);
    return rows[0] || 0;
  }

  /** Author-stated link edges for the EDITOR graph projection (David,
   * 2026-09-04: the editor's graph is a projection of the repository's
   * markdown links — NEVER the ArangoDB serving graph, which only exists
   * post-drain). Reads the per-concept links[] the orchestrator persists at
   * import time (4b) — the LIVE truth during curation, unlike the settled
   * manifest which exists only post-settle and goes stale between edits.
   * Dangling/cross-repo targets are returned as-is; the view filters them
   * against the node set (same rule as the manifest path). */
  /**
   * The editor-graph projection (GET /:repo_id/links).
   *
   * #2190 (2026-11-26, measured): the full edge list was 1,655,486 bytes on a
   * dense repo — Kong spooled it to a temp file per fetch. Slimming modes:
   *   { summary: true }        — counts only; no edges leave the server.
   *   { limit, offset }        — paginate the edges (link_count carries the
   *                              FULL count so a paged consumer knows the size).
   * Default = the full graph, byte-identical shape to before.
   * ETag: no code — Express's default weak-ETag 304s the deterministic body
   * (the same mechanism the measured concepts-route 304s ride).
   * @param {string} repo_id
   * @param {{summary?: boolean, limit?: number, offset?: number}} [opts]
   */
  async function getRepoLinks(repo_id, { summary = false, limit, offset } = {}) {
    if (!repo_id) return { repo_id, links: [], concept_count: 0 };
    if (summary) {
      // Counts only — the edges never leave the server (#2190).
      const agg = await store.repoLinkSummary(repo_id);
      const a = agg[0] || { concept_count: 0, link_count: 0 };
      return { repo_id, concept_count: a.concept_count, link_count: a.link_count };
    }
    const rows = await store.repoLinkRows(repo_id);
    const norm = (id) => String(id || '').replace(/^concepts\//, '');
    const links = [];
    for (const m of rows) {
      const from = norm(m.concept_id);
      for (const l of Array.isArray(m.links) ? m.links : []) {
        if (!l || !l.to_concept_id) continue;
        links.push({
          from_concept_id: from,
          to_concept_id: norm(l.to_concept_id),
          label: l.label || '',
          source: 'author'
        });
      }
    }
    const total = links.length;
    let page = links;
    if (offset !== undefined) page = page.slice(Math.max(0, offset));
    if (limit !== undefined) page = page.slice(0, Math.max(0, limit));
    return { repo_id, links: page, concept_count: rows.length, link_count: total };
  }

  /** Build the bundle manifest doc (Story: multi-domain discovery + author
   * structural graph). Computed from the persisted meta rows + the parsed
   * links[] array each concept already carries. Deterministic metadata only —
   * the LLM-generated summary (summary_text + concept_summaries) is computed
   * lazily on the first discovery read (see ensureSummary) and cached on the
   * manifest doc so subsequent reads are O(repos). The steward can pin the
   * summary via a manifest override (kept verbatim). Idempotent: same _key. */
  async function buildManifestDoc(repo_id, version, cloned_from) {
    if (!repo_id) return null;
    const metaRows = await store.metaRowsForManifest(repo_id);
    // Pull the repo's identifying fields (name/domain/okf_tag) from okf_repositories.
    const repoRows = await store.repoIdentFields(repo_id);
    const repo = repoRows[0] || {};
    const root_id = (metaRows.find((m) => m.type === 'index') || metaRows[0] || {}).concept_id || null;
    const linkMap = new Map();
    for (const m of metaRows) {
      if (Array.isArray(m.links)) {
        for (const l of m.links) {
          if (!l || !l.to_concept_id) continue;
          const key = `${m.concept_id}->${l.to_concept_id}`;
          if (!linkMap.has(key)) {
            linkMap.set(key, {
              from_concept_id: m.concept_id,
              to_concept_id: l.to_concept_id,
              weight: typeof l.weight === 'number' ? l.weight : 1.0,
              source: 'author'
            });
          }
        }
      }
    }
    const links = [...linkMap.values()];
    const summary_stats = {
      concept_count: metaRows.length,
      root_id,
      root_title: (metaRows.find((m) => m.concept_id === root_id) || {}).title || null,
      root_is_index: (metaRows.find((m) => m.concept_id === root_id) || {}).is_index === true,
      indexed_count: metaRows.filter((m) => m.index_status === 'indexed').length,
      // W3.2 (#3288): skipped typeless files are curator-visible as their own count
      skipped_count: metaRows.filter((m) => m.index_status === 'skipped').length,
      rejected_count: metaRows.filter((m) => m.index_status === 'rejected').length,
      link_count: links.length
    };
    const concepts = metaRows
      .map((m) => ({
        id: m.concept_id,
        title: m.title || null,
        type: m.type || null,
        is_index: m.is_index === true,
        index_status: m.index_status || null,
        chunk_count: typeof m.chunk_count === 'number' ? m.chunk_count : 0,
        labels: Array.isArray(m.labels) ? m.labels : []
      }))
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
    return {
      _key: repo_id,
      repo_id,
      name: repo.name || null,
      domain: repo.domain || null,
      version: typeof version === 'number' ? version : null,
      okf_tag: repo.okf_tag || null,
      root_id,
      concepts,
      links,
      summary_stats, // deterministic only; summary_text added lazily
      summary_text: repo.summary_override || null,
      summary_generated_at: null,
      summary_stale: false, // steward override OR lazy gen never yet done
      cloned_from: cloned_from || repo.cloned_from || null,
      created_at: nowIso(),
      updated_at: nowIso()
    };
  }

  /** Ensure the manifest has an LLM-generated summary (lazy, on first discovery
   * read). The summary is the retriever's tier-1 hook — without it the label
   * overlap score is meaningless against an empty summary field. Subsequent
   * reads use the cached value; on subsequent writes the cache is preserved
   * unless summary_stale is set (steward-controlled invalidation).
   *
   * The LLM is invoked with a compact prompt: the manifest's deterministic
   * metadata (concept titles, labels, root concept, link list) is enough for the
   * model to produce a 2-4 sentence bundle description. The model id follows
   * the !631 discovery policy (pin > /v1/models discovery — see
   * runLlmSummary). Result is cached on the manifest doc so
   * only one LLM call per bundle per cache-lifetime.
   *
   * Lazy semantics: if the LLM is unreachable (or times out), the manifest is
   * returned with summary_text=null and a discovery flag — label/token scoring
   * still works (it doesn't depend on summary_text). */
  async function ensureSummary(repo_id, opts = {}) {
    const m = await readManifest(repo_id);
    if (!m) return null;
    // Review P4 (live-flagged): the stale flag must be honored BEFORE the
    // cached-text early return — the old order returned a stale-flagged summary
    // unchanged and the stale branch below was dead code. A summary is served
    // from cache only when it exists, is NOT stale-flagged, and force is unset.
    if (m.summary_text && !m.summary_stale && !opts.force) return m;
    const timeout = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 5000;
    const llmPrompt = buildSummaryPrompt(m);
    let summary_text = null;
    try {
      summary_text = await runLlmSummary(llmPrompt, { timeoutMs: timeout });
    } catch (err) {
      logger.warn('Manifest summary LLM failed (returning manifest with summary_text=null)', {
        repo_id,
        error: err.message
      });
    }
    if (!summary_text) return m;
    await store.updateManifestSummary(repo_id, { summary_text, summary_generated_at: nowIso(), summary_stale: false });
    return { ...m, summary_text, summary_generated_at: nowIso(), summary_stale: false };
  }

  /** Out-of-process LLM call (vLLM-compatible chat/completions). Review P8
   * (live-flagged): vLLM's OpenAI-compatible server has NO token endpoint and
   * takes the STATIC VLLM_API_KEY bearer directly — the old client_credentials
   * dance against an invented `/v1/auth/token` 404'd silently on every call
   * (summaries stayed null forever). Also normalizes the base: VLLM_ENDPOINT in this
   * stack conventionally ends in `/v1`, so appending `/v1/chat/completions`
   * verbatim produced `/v1/v1/...`. Short timeout — best-effort, off the
   * ingestion hot path. */
  async function runLlmSummary(prompt, { timeoutMs = 5000 } = {}) {
    // The opt-in gate: compose ships VLLM_ENDPOINT empty (the OKF LLM legs
    // stay off until a deployment names the endpoint).
    const rawBase = modelCache.optedInVllmBase();
    if (!rawBase) return null;
    // Model id under the !631 policy (services/vllm-model-cache.js): pin ->
    // /v1/models discovery -> loud. The probe budget stays inside the caller's
    // best-effort timeout. Resolution failure keeps the lazy-summary
    // semantics: summary stays null, discovery scoring is unaffected (#1181).
    let model;
    let chatTimeoutMs;
    try {
      const resolved = await modelCache.resolveDeploymentModel({
        baseUrl: rawBase,
        apiKey: modelCache.deploymentKey(),
        budgetMs: timeoutMs,
        // A best-effort summary: a slow probe must not eat half of its
        // answer window — the probe gets 1 s, the answer the rest.
        probeBudgetMs: Math.min(1000, timeoutMs)
      });
      model = resolved.model;
      chatTimeoutMs = resolved.remainingMs;
    } catch (err) {
      // Loud in the LOG even though the summary stays null (best-effort
      // surface): the operator must be able to tell "no model configured"
      // from "the endpoint is down" from "the model could not be discovered".
      logger.warn('concept_meta.summary_model_unresolved', { endpoint: rawBase, error: err.message });
      return null;
    }
    const headers = {};
    const apiKey = modelCache.deploymentKey(); // the same read the probe uses
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    // ROUND 23 (review 81255): this was the LAST raw-axios sibling of the
    // adaptive client — the round-21 wave migrated topic-link-authoring with
    // the comment "the last named straggler", and this call (same
    // deploymentKey probe, same Authorization, same llm-url URL rule) was
    // missed. One client: reasoning-model 400s negotiate here too.
    const r = await adaptiveChatCompletion({
      // Shared URL rule (src/domain/model-config/llm-url.js, via the injected thunk).
      url: openAiChatUrl(rawBase),
      headers,
      body: {
        model,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 200,
        temperature: 0.0
      },
      timeoutMs: chatTimeoutMs,
      // THIS SINGLE CALL may not hold the wire past this best-effort
      // summary's own budget (#1725: a 5s sync GET held ~155s of rungs) — a
      // summary that would starve stays null, per the best-effort contract.
      budgetMs: chatTimeoutMs
    });
    return (r.data?.choices?.[0]?.message?.content || '').trim() || null;
  }

  /** Write (overwrite) the manifest doc for a repo. Called from the controller's
   * settle path (see settleBundleIfComplete — may fire more than once per
   * lifecycle: re-settles after a re-index). Idempotent: same _key. The
   * deterministic body is overwritten; the LLM summary cache is PRESERVED
   * across re-settles (review P3, live-flagged: the unconditional replace
   * nulled summary_text on every re-settle, breaking the "one LLM call per
   * bundle" contract) unless the steward flagged it stale. */
  async function writeManifest(repo_id, version, cloned_from) {
    const doc = await buildManifestDoc(repo_id, version, cloned_from);
    if (!doc) return null;
    // Carry the cached summary forward on re-settle (P3): if a previous
    // ensureSummary generated + cached one and it is not stale-flagged, keep it
    // (a fresh steward override on the repo row already wins via buildManifestDoc).
    const existing = await readManifest(repo_id);
    if (
      existing &&
      existing.summary_text &&
      !existing.summary_stale &&
      !doc.summary_text // no override in play
    ) {
      doc.summary_text = existing.summary_text;
      doc.summary_generated_at = existing.summary_generated_at;
    }
    await store.saveManifest(doc);
    return doc;
  }

  /** Read the manifest doc for a repo (null when absent / not yet settled). */
  async function readManifest(repo_id) {
    if (!repo_id) return null;
    const rows = await store.readManifestRow(repo_id);
    return rows[0] || null;
  }

  /** Multi-domain discovery (Story: tier 1 of the retriever pre-filter).
   * Read every manifest, score each by label overlap + name/domain token
   * match against the query's normalized tokens + labels. Return the top-K
   * candidate repos ordered by score (desc). O(repos) per call — manifests are
   * the discovery index; tier 2 (chunk label scan) and tier 3 (graph walk)
   * are the per-repo drills that follow this pre-filter. */
  async function discoverRepos(query, opts = {}) {
    const q = (query && query.tokens) || [];
    const qLabels = (query && query.labels) || [];
    // Review P10: clamp k — the old Number.isInteger check accepted 0, negatives
    // (slice(0,-3) silently drops the LAST 3), and unbounded values.
    const k = Math.min(Math.max(Number.isInteger(opts.k) ? opts.k : 5, 1), 50);
    const domainFilter = (query && query.domain) || null;
    const manifests = await store.listManifests();
    const scored = [];
    const qTokenSet = new Set(q.map((t) => String(t).toLowerCase()).filter(Boolean));
    const qLabelSet = new Set(qLabels.map((l) => String(l).toLowerCase()));
    for (const m of manifests) {
      // Review P9: a domain-scoped query excludes null-domain manifests — the
      // old `m.domain &&` guard let undomained repos bypass every filter.
      if (domainFilter && m.domain !== domainFilter) continue;
      let score = 0;
      // Label overlap is the dominant signal (matches the retriever's tier 2
      // discriminator — repos whose bundle labels match the query are most likely
      // to contain the answer chunks). Review P6: BOTH sides lowercased — the
      // old comparison lowercased the query but not the stored labels, so
      // mixed-case taxonomy labels never matched.
      const rLabels = new Set(
        (Array.isArray(m.concepts) ? m.concepts.flatMap((c) => (Array.isArray(c.labels) ? c.labels : [])) : []).map(
          (l) => String(l).toLowerCase()
        )
      );
      for (const ql of qLabelSet) if (rLabels.has(ql)) score += 3;
      // Name + domain token match (lower weight — covers queries that name the
      // domain explicitly).
      const text = `${m.name || ''} ${m.domain || ''}`.toLowerCase();
      for (const t of qTokenSet) if (text.includes(t)) score += 1;
      // Review P5: the manifest field is summary_text (m.summary was always undefined).
      scored.push({ repo_id: m.repo_id, name: m.name, domain: m.domain, summary_text: m.summary_text || null, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, k);
  }

  /**
   * Story #978 (Editor / PATCH concept): update a single concept's meta row
   * with new frontmatter + body. Recomputes `content_hash` from the trimmed
   * body. If the hash CHANGED, resets `index_status='parsed'` so the worker
   * re-indexes the concept on the next poll (4e dedup re-runs against the new
   * hash; a previously 'indexed' concept becomes 'parsed' → enqueued).
   *
   * Idempotent — same body hash → noop + returns the existing doc. Concept_id
   * is immutable (path is path).
   *
   * @param {string} repo_id
   * @param {string} concept_id
   * @param {{frontmatter: Object, body: string}} parsed  (parser-service output)
   * @returns {Promise<Object|null>} the updated meta doc, or null if absent
   */
  async function patchConceptMeta(repo_id, concept_id, parsed) {
    if (!repo_id || !concept_id || !parsed) {
      const err = new Error('patchConceptMeta: repo_id, concept_id, parsed are required');
      err.code = 'VALIDATION_ERROR';
      err.status = 400;
      throw err;
    }
    const existing = await store.findConceptDoc(repo_id, concept_id);
    if (!existing) {
      return null; // 404 at the controller layer
    }
    const newHash = contentHash(parsed.body || '');
    const hashChanged = existing.content_hash && existing.content_hash !== newHash;
    // ONE evaluation of the shared predicate (#1859): it decides BOTH the
    // settled-row escape below AND the claim reset — hoisted so the two
    // decisions cannot drift onto different arguments.
    const conformanceChanged = contentChangedSince(existing, {
      content_hash: newHash,
      frontmatter: parsed.frontmatter || {}
    });
    const patch = {
      frontmatter: parsed.frontmatter || {},
      body: parsed.body || '',
      sources: Array.isArray(parsed.sources) ? parsed.sources : existing.sources || [],
      links: Array.isArray(parsed.links) ? dedupeLinksForStorage(parsed.links) : existing.links || [],
      status: parsed.status || existing.status,
      stale_after: parsed.stale_after || null,
      stale_after_instant: parsed.stale_after_instant ?? null, // W2.3 (#3276)
      // W5.3 (#3288): the resolved supersede column travels the patch the
      // same way verified does — the parse this patch receives (the editor
      // re-parse) carries no bundle inventory, so an absent resolution keeps
      // the stored value; the next import re-resolves against the bundle.
      superseded_by:
        typeof parsed.superseded_by === 'string' && parsed.superseded_by
          ? parsed.superseded_by
          : existing.superseded_by || null,
      trust_tier: parsed.trust_tier || existing.trust_tier,
      // F1 (#3288, W2.1): the tier's first-class input travels WITH the
      // recomputed tier — the patch already replaces the frontmatter
      // wholesale, so leaving the stored verified column behind made the
      // tier and its evidence disagree. No stored-fallback branch: both
      // production callers pass a parseConcept output, which ALWAYS carries
      // the normalized families and a derived tier (mirrors the create-path
      // `p.verified ?? null`).
      verified: parsed.verified ?? null,
      content_hash: newHash,
      // Hash change → reset to 'parsed' so the worker re-indexes. Otherwise
      // leave index_status alone — preserving 'indexed' when only frontmatter
      // (e.g. labels) changed avoids re-embedding unnecessarily. W3.2
      // (#3288) amendment: a SKIPPED/REJECTED row escapes its terminal state
      // on a conformance-relevant FRONTMATTER change too (Autocorrect's
      // type→topic or a Studio edit) — the 2026-09-01 applyUpdate rationale:
      // the conformance gate reads frontmatter, so the fix is often
      // frontmatter-only and a body-hash key stranded the row forever. A
      // title-only patch on a live row still never forces a re-embed.
      index_status:
        hashChanged || (SETTLED_INDEX_STATUSES.has(existing.index_status) && conformanceChanged)
          ? 'parsed'
          : existing.index_status,
      // REVIEW FIX #9 (#1020), widened to the canonical five-field reset
      // (2026-11-14): a stale park OR claim OR spent attempt budget belongs to
      // the OLD drain cycle — the reaper keys on ingest_attempts >= 8, so a
      // hash-changing edit that left the budget spent would dead-letter content
      // that was never tried in its new form. See DRAIN_CLAIM_RESET.
      // #1859: keyed on the ONE shared predicate — a conformance-frontmatter
      // (title/type) change counts too, matching applyUpdate. ONE evaluation
      // drives BOTH the escape above and this reset: the arguments must stay
      // identical, or a frontmatter-only fix lifts the row WITHOUT a fresh
      // drain budget.
      ...(conformanceChanged ? DRAIN_CLAIM_RESET : {}),
      updated_at: nowIso()
    };

    // LABELS REACH RAG (David's 'right now' fix, 2026-09-05): recompose BOTH
    // label fields on every patch — the display `labels` (frontmatter
    // labels[]) and the FIRST-CLASS `ingest_labels` the worker POSTs to
    // dataprep as fileLabels. Without this, a post-import label edit was
    // invisible to RAG labeling (ingest_labels was written ONLY at import).
    // Composed via ingest-service's SINGLE authority (lazy require — this
    // module and ingest-service reference each other); the repo doc supplies
    // domain/okf_tag, the SAME source the import path uses. Fail-soft: a
    // missing repo doc leaves the previous labels in place. NO re-embed: the
    // fm merge keeps content_hash, so index_status stays untouched.
    let repoDoc = null;
    try {
      repoDoc = await store.getRepoDoc(repo_id);
    } catch (err) {
      if (!isArangoNotFound(err)) throw err;
    }
    if (repoDoc) {
      patch.labels = Array.isArray(parsed.frontmatter && parsed.frontmatter.labels)
        ? parsed.frontmatter.labels
        : existing.labels || [];
      patch.ingest_labels = composeIngestLabels(repoDoc, patch.labels);
    }
    // CONFORMANCE RECOMPUTE (David, 2026-09-12): every meta patch re-validates
    // the concept, so an issue clears the moment its cause is fixed (metadata
    // edits, Autocorrect) instead of haunting the publish gate with a stale
    // row. Pure validation — no scanner call (the injected lazy thunk breaks
    // the same cycle the legacy lazy require did).
    patch.conformance_issues = validateConcept(parsed).issues;
    await store.updateRow(existing._key, patch);
    return { ...existing, ...patch };
  }

  async function patchConceptFields(repo_id, concept_id, { frontmatterPatch, body } = {}) {
    if (!repo_id || !concept_id) {
      const err = new Error('patchConceptFields: repo_id and concept_id are required');
      err.code = 'VALIDATION_ERROR';
      err.status = 400;
      throw err;
    }
    const hasFm = frontmatterPatch !== undefined && frontmatterPatch !== null;
    const hasBody = typeof body === 'string';
    if (hasFm === hasBody) {
      const err = new Error('patchConceptFields: exactly one of frontmatterPatch or body is required');
      err.code = 'VALIDATION_ERROR';
      err.status = 400;
      throw err;
    }
    const existing = await store.findConceptDoc(repo_id, concept_id);
    if (!existing) {
      return null; // 404 at the controller layer
    }
    const fm = hasFm ? mergeFrontmatter(existing.frontmatter, frontmatterPatch) : existing.frontmatter || {};
    const bodyText = hasBody ? body : existing.body || '';
    const parsed = await parserService.parseConcept(stringify(bodyText, fm), {
      repo_id,
      path: `${concept_id}.md` // path determines concept_id (unchanged on patch)
    });
    return patchConceptMeta(repo_id, concept_id, parsed);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Story #978 — Editor "Autocorrect" (frontmatter-only, per David Q8)
  // ─────────────────────────────────────────────────────────────────────────────

  // Vocabulary lives in okf-vocabulary so it cannot drift from what the product
  // actually writes. `AUTOCORRECT_TYPE_ENUM` includes the reserved root type:
  // the bundle root is written with type 'index' (crawl-conversion-service) and
  // may carry the authorial 'BundleRoot', and is_index is determined by IDENTITY
  // (see the comment at :154-157) — so flagging its own reserved page as
  // INVALID_TYPE produced a dead end with no remedy. BUG-11 / !1077.
  //
  // `AUTOCORRECT_STATUS_ENUM` was 'active|draft|retired' — a list nothing in the
  // product produces. The corpus carries draft/stable (2,860 / 5 of 2,979
  // concepts) and the regression test at concept-meta-service.test.js:304
  // asserts `retired' is invalid. Autocorrect was therefore rejecting the
  // `stable' concepts really have and accepting values nothing writes. Same
  // vocabulary the rest of the service validates against, BUG-11 / !1077.
  const AUTOCORRECT_TYPE_ENUM = ALL_TYPES;
  const AUTOCORRECT_STATUS_ENUM = STATUS_VALUES;

  /** Plan an autocorrect pass for one concept's frontmatter. Pure — no DB.
   * `opts.docRepoBase` (optional) enables the #1651 fill tier: a sources entry
   * carrying only a `file_id` gets its own doc-repository file URL as the
   * resource — the same construction the import writers stamp (the producer
   * baseResource), so the repair derives exactly what a born-right entry would
   * carry. */
  function planAutocorrectForConcept(meta, opts = {}) {
    const docRepoBase = opts.docRepoBase || null;
    const changes = [];
    const warnings = [];
    const fm = meta.frontmatter || {};

    // 1. type — set 'topic' if missing; warn (don't change) if outside enum.
    if (!fm.type) {
      changes.push({ field: 'type', before: null, after: 'topic', reason: 'MISSING_TYPE' });
    } else if (!AUTOCORRECT_TYPE_ENUM.includes(fm.type)) {
      warnings.push({
        rule: 'INVALID_TYPE',
        severity: 'warning',
        // Name the content types, not the full list: the reserved root types are
        // recognised and must not read as "you should have used one of these".
        message: `type "${fm.type}" not in ${CONTENT_TYPES.join('|')}`
      });
    }

    // 2. title — derive from first H1 in body or path.
    if (!fm.title) {
      const derived =
        deriveTitleFromBody(meta.body || '') ||
        (meta.path || '').replace(/\.md$/, '').split('/').pop() ||
        meta.concept_id;
      changes.push({ field: 'title', before: null, after: derived, reason: 'MISSING_TITLE' });
    }

    // 3. sources — ensure array exists (empty is fine; OKF spec doesn't require sources).
    if (!Array.isArray(fm.sources)) {
      changes.push({ field: 'sources', before: null, after: [], reason: 'MISSING_SOURCES' });
    } else {
      // SOURCE_MISSING_RESOURCE fix (David, 2026-09-12: "automatically fix
      // conformance issues like this"): a sources[] entry with an empty
      // "resource" gets one determinately — (#1651 ladder, most precise first)
      // the entry's OWN file_id (the doc-repo file URL, the exact value a
      // born-right entry carries), then the concept's provenance (meta.sources,
      // stamped by the crawl conversion), then the first non-empty sibling
      // resource. When none can supply one the entry is surfaced as a WARNING —
      // the old `if (!fill) return s` declined silently, the sheet read
      // "Nothing to fix", and El Salvador's 50 issues sat unfixable behind a
      // false clean bill (measured live 2026-11-09).
      const provenance = (meta.sources || []).map((s) => s && s.resource).find((r) => r && String(r).trim());
      let sibling = null;
      for (const s of fm.sources) {
        if (s && s.resource && String(s.resource).trim()) {
          sibling = String(s.resource).trim();
          break;
        }
      }
      let touched = false;
      const unfillable = [];
      const fixed = fm.sources.map((s, i) => {
        if (s && (!s.resource || !String(s.resource).trim())) {
          const ownFileId = s.file_id && String(s.file_id).trim();
          const fill =
            ownFileId && docRepoBase
              ? `${docRepoBase}/api/files/${ownFileId}`
              : String(provenance || sibling || '').trim();
          if (!fill) {
            unfillable.push(i);
            return s;
          }
          touched = true;
          return { ...s, resource: fill };
        }
        return s;
      });
      for (const i of unfillable) {
        warnings.push({
          rule: 'SOURCE_UNFIXABLE',
          severity: 'warning',
          message: `Source entry ${i} has no resource and none can be derived (no file_id, no provenance) — fix it in the editor`
        });
      }
      if (touched) {
        const anyOwnFileId = docRepoBase && fm.sources.some((s) => s && s.file_id && String(s.file_id).trim());
        changes.push({
          field: 'sources',
          before: fm.sources,
          after: fixed,
          reason: 'SOURCE_MISSING_RESOURCE',
          note: `resource filled from ${anyOwnFileId ? "each entry's own file_id" : provenance ? 'concept provenance' : 'sibling source entry'}`
        });
      }
    }

    // 4. status — the rule manages the FM field it writes, so read fm.status
    // first (a present value is only validated, never clobbered). A row that
    // carries a status SOMEWHERE ELSE (lifecycle_status, or the legacy
    // top-level status) is left alone — its state is already recorded, and
    // re-proposing fm.status would re-list the whole corpus on every run (the
    // drain rewrites frontmatter from the bundle, wiping fm.status — the
    // 2026-11-02 Quran sheet listed 6,351 rows because of exactly that). Only
    // a row with NO status anywhere gets the 'draft' default. Frontmatter
    // status ABSENT is not a conformance issue (validateConcept only rejects a
    // present-and-invalid value) — this rule is hygiene, not gate repair.
    const declaredStatus = fm.status;
    if (declaredStatus !== undefined && declaredStatus !== null && declaredStatus !== '') {
      if (!AUTOCORRECT_STATUS_ENUM.includes(declaredStatus)) {
        warnings.push({
          rule: 'INVALID_STATUS',
          severity: 'warning',
          message: `status "${declaredStatus}" not in ${AUTOCORRECT_STATUS_ENUM.join('|')}`
        });
      }
    } else if (meta.status == null && meta.lifecycle_status == null) {
      changes.push({ field: 'status', before: null, after: 'draft', reason: 'MISSING_STATUS' });
    } else {
      const mirror = meta.status || meta.lifecycle_status;
      if (!AUTOCORRECT_STATUS_ENUM.includes(mirror)) {
        warnings.push({
          rule: 'INVALID_STATUS',
          severity: 'warning',
          message: `status "${mirror}" not in ${AUTOCORRECT_STATUS_ENUM.join('|')}`
        });
      }
    }

    // 5. stale_after — conforming forms stay VERBATIM (ADR okf-046 W2.3,
    // #3276: SPEC v0.3 §5 accepts date-only AND date-time-with-offset, so
    // neither is "wrong" anymore — the authorial precision is preserved).
    // Anything else normalizes when parseable (#1037: bundles carry full ISO
    // timestamps or YAML Date objects, which import-time parsing tolerates
    // but patch-time conformance flags — the one issue class this panel
    // could never fix): a Date artifact or an offset-less date-time
    // normalizes to the YYYY-MM-DD legacy form; an unparseable value is
    // CLEARED (the RFC 7386 null patch deletes the key) with a visible
    // warning. FORMAT-level rule only; nothing is content-specific.
    if (fm.stale_after !== undefined && fm.stale_after !== null && fm.stale_after !== '') {
      // ONE grammar (ADR okf-046 W2.3): classification and remedy both ride
      // parseTimestamp — the no-offset result carries the calendar-validated
      // datePart, so the remedy never re-parses with a second parser (a
      // second grammar classified and healed different value sets).
      // A Date instance is the js-yaml 1.1 coercion ARTIFACT, never an
      // authorial choice — it still normalizes to date-only below even
      // though the helper accepts it as a valid datetime.
      const sp = parseTimestamp(fm.stale_after);
      const isSpecForm = !(fm.stale_after instanceof Date) && sp.ok;
      if (!isSpecForm) {
        let normalized = null;
        if (fm.stale_after instanceof Date) {
          normalized = DateTime.fromJSDate(fm.stale_after).toUTC().toISODate();
        } else if (sp.reason === 'no-offset' && sp.datePart) {
          normalized = sp.datePart;
        }
        if (normalized) {
          changes.push({
            field: 'stale_after',
            before: fm.stale_after,
            after: normalized,
            reason: 'STALE_AFTER_FORMAT',
            note: 'normalized to the YYYY-MM-DD spec form'
          });
        } else {
          changes.push({
            field: 'stale_after',
            before: fm.stale_after,
            after: null,
            reason: 'STALE_AFTER_UNPARSEABLE',
            note: 'unparseable date cleared'
          });
          warnings.push({
            rule: 'STALE_AFTER_CLEARED',
            severity: 'warning',
            message: `stale_after "${String(fm.stale_after)}" is not a parseable date — it will be cleared`
          });
        }
      }
    }

    return { changes, warnings };
  }

  /**
   * Story #978 — Editor "Autocorrect" action. Scans every concept in this
   * repo, plans changes per the frontmatter rules, applies them when dry_run
   * is false. Atomic per-concept — partial failures don't roll back earlier
   * successes.
   *
   * @param {string} repo_id
   * @param {boolean} dry_run
   * @param {object} actor (unused — audit is per-concept in the patch path)
   * @returns {Promise<{changes, warnings, applied, failed, failures, total_concepts}>}
   *   failures names every concept whose patch did not land (per-concept retry
   *   included) — the caller must surface it; a silent skip is what made the
   *   2026-11-02 Quran apply look like a no-op.
   */
  async function autocorrectRepo(repo_id, dry_run = true) {
    // (the aql tagged template — collection handle interpolated — rides the
    // store adapter verbatim)
    const concepts = await store.listRepoMetaRows(repo_id);
    // #1651: the doc-repo base enables the own-file_id fill tier — the URL a
    // born-right sources entry carries (the producer baseResource shape).
    const docRepoBase = config.documentRepository && config.documentRepository.url;
    const allChanges = [];
    const allWarnings = [];
    const failures = [];
    let appliedCount = 0;
    let failedCount = 0;
    for (const meta of concepts) {
      const { changes, warnings } = planAutocorrectForConcept(meta, { docRepoBase });
      if (changes.length > 0) {
        allChanges.push({ concept_id: meta.concept_id, changes });
      }
      if (warnings.length > 0) {
        allWarnings.push({ concept_id: meta.concept_id, warnings });
      }
      if (!dry_run && changes.length > 0) {
        // APPLY through patchConceptFields (NOT a raw row update): the patch
        // re-parses the concept, so conformance_issues are RE-COMPUTED — the
        // whole point of an autocorrect for a conformance finding. The old raw
        // col.update fixed the frontmatter but left the stale issue sitting on
        // the meta row, so the publish gate kept seeing it.
        const patch = {};
        for (const c of changes) {
          patch[c.field] = c.after;
        }
        // One concept failing must not abort the run and one transient miss
        // must not vanish: a 6,351-concept apply on the live local build
        // (2026-11-02, Quran Core) silently skipped 785 consecutive rows when
        // the row lookup answered not-found mid-run — the very next request
        // applied 784 of the same rows with zero code changes between. The
        // lookup gets one immediate retry; whatever still fails is recorded
        // and returned so the panel can surface it instead of the sheet
        // silently disagreeing with the corpus.
        let updated = null;
        let lastError = null;
        for (let attempt = 0; attempt < 2 && !updated; attempt += 1) {
          try {
            updated = await patchConceptFields(repo_id, meta.concept_id, { frontmatterPatch: patch });
            if (!updated) lastError = 'concept row not found';
          } catch (err) {
            updated = null;
            lastError = err && err.message ? err.message : String(err);
          }
        }
        if (updated) {
          appliedCount += 1;
        } else {
          failedCount += 1;
          failures.push({ concept_id: meta.concept_id, error: lastError || 'unknown error' });
        }
      }
    }
    return {
      changes: allChanges,
      warnings: allWarnings,
      applied: appliedCount,
      failed: failedCount,
      failures,
      total_concepts: concepts.length
    };
  }

  const port = {
    // Exported for the vocabulary guard (okf-vocabulary.test.js), which asserts
    // the reserved index type is never flagged INVALID_TYPE.
    planAutocorrectForConcept,
    upsertConceptMeta,
    getConceptMeta,
    getConceptMetaFromAnyRepo,
    conceptIdsExist,
    DRAIN_CLAIM_RESET,
    listReposForConcept,
    purgeConceptIngestionLogs,
    listConceptsMeta,
    listConceptTree,
    ensureTreeIndex,
    patchConceptMeta,
    patchConceptFields,
    requeueRepoForRedrain,
    requeueFailedForReingest,
    stampRepoGraphName,
    deleteConceptMeta,
    autocorrectRepo,
    buildMetaDoc,
    contentHash,
    dedupeLinksForStorage,
    countByIndexStatus,
    // The concept-document ceiling — the publish gate's backstop (the plan's §7).
    listOverCeiling,
    // Bundle manifest (Story: multi-domain discovery + author structural graph)
    writeManifest,
    readManifest,
    ensureSummary,
    discoverRepos,
    // Editor graph projection (markdown-link edges, live — David 2026-09-04)
    getRepoLinks,
    // the manifest builder (the version/settle paths compose it directly)
    buildManifestDoc
  };
  return port;
}

module.exports = {
  createConceptMetaService,
  DRAIN_CLAIM_RESET,
  contentChangedSince,
  dedupeLinksForStorage,
  buildSummaryPrompt,
  mergeFrontmatter,
  deriveTitleFromBody
};
