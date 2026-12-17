'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * services/concept-dedup-service.js — #2232 bulk concept deduplication.
 *
 * Detect, preview, prune BEFORE publish (never on a serving repo — the
 * prune rides assertWritable at the controller, the same gate as deletion).
 *
 * Detection composes two passes over the repo's meta rows:
 *  - EXACT: sha256 of the normalized body (trim + collapse whitespace +
 *    lowercase) — cheap and always complete, whatever the repo size;
 *  - NEAR: the validation-service shingle-Jaccard machinery (the same
 *    thresholds the Validate step warns with — consistency, not a second
 *    vocabulary), run with its comparison cap reported: a capped scan
 *    answers near_dup_complete: false and names the cap. Honesty over a
 *    silent partial result.
 *
 * The analysis runs as a registry job (job-registry, the extracted
 * 202+poll pattern) with the full-body load PAGED (400 rows/pass) so the
 * driver never materialises the whole corpus in one pass, and the event loop
 * breathes between pages — the fix family the validation scan's per-pair
 * logging bug came from. (The rows are accumulated — the paging bounds the
 * DRIVER's materialisation, not the process's memory.)
 *
 * The pager FAILS LOUDLY on a row whose concept_id is not a string (a row
 * the keyset cannot order): the analysis errors out instead of proposing a
 * group built on a concept it cannot name.
 *
 * Results cache per repo + a version stamp (count + max updated_at): any
 * concept change moves the stamp, so a stale panel can never render.
 */
const nodeCrypto = require('node:crypto');
const { createJobRegistry } = require('./job-registry');
const { findNearDuplicateGroupsDetailed, listEligibleIds, gradeLoad } = require('./validation-service');
const { ELIGIBLE_ROW } = require('./concept-meta-service');
const auditService = require('./audit-service');
const ingestService = require('./ingest-service');
const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const { loadConceptMeta, yieldNow, BODY_HEAD_CHARS } = require('../lib/concept-meta-loader');

const norm = (s) => String(s || '').trim();

function normalizeBody(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function bodyHash(text) {
  return nodeCrypto.createHash('sha256').update(normalizeBody(text)).digest('hex');
}

/** In-bound link degree over the WHOLE repo (a keeper others cite wins). */
function inDegreeMap(rows) {
  const inc = new Map();
  for (const r of rows) {
    for (const l of Array.isArray(r.links) ? r.links : []) {
      const t = norm(l && l.to_concept_id);
      if (!t || t === norm(r.concept_id)) continue;
      inc.set(t, (inc.get(t) || 0) + 1);
    }
  }
  return inc;
}

/**
 * Pure grouping over {concept_id, title, links, body, updated_at} rows.
 * Returns a PROMISE of { groups, near_dup_complete, comparisons, cap } —
 * groups carry members (+title/body_len), the suggested keeper and the
 * signal ('exact' | 'near'). Empty ids never reach here (the pager skips
 * them). DUPLICATE ids REFUSE the analysis (#2805): the id-keyed union-find
 * collapsed the copies into ONE group whose signal could say 'exact'
 * although the bodies differ, and the group's members are keyed by
 * concept_id downstream (the prune cascade deletes BY ID), so no grouping
 * of such a corpus is sound — the analysis errors out and names the ids
 * instead. The unique index on (repo_id, concept_id) makes this a corrupt
 * corpus only; the report's load_partial_reason 'duplicate_ids' stays its
 * discovery surface (#2694).
 *
 * #2203 — the near-dup scan YIELDS to the event loop (it is a CPU-bound
 * pass over the whole corpus), so the grouping is a promise.
 *
 * #2699 — each body is hashed ONCE (the hash feeds both the exact pass and
 * the group signal), and the near-dup scan reads the head and the length
 * from the row as it arrives instead of a second array of body copies.
 */
async function groupDuplicates(rows, opts = {}) {
  const nearCap = opts.nearCap || undefined;
  // The corpus is NAMED before it is grouped: two rows sharing one
  // concept_id are a corrupt corpus (see above), and the analysis refuses
  // rather than propose a prune over it.
  const idOf = rows.map((r) => norm(r.concept_id));
  const seen = new Set();
  const duplicated = [];
  for (const id of idOf) {
    if (seen.has(id)) {
      if (!duplicated.includes(id)) duplicated.push(id);
      continue;
    }
    seen.add(id);
  }
  if (duplicated.length) {
    // The message lands in the job doc and every poll response: the first
    // ids name the corruption, and both the COUNT and the LENGTH are
    // bounded — a corrupt corpus can carry thousands of ids, or a few
    // pathologically long ones.
    const NAMED = 5;
    const NAMED_MAX_CHARS = 200;
    let named = duplicated
      .slice(0, NAMED)
      .map((id) => `'${id}'`)
      .join(', ');
    if (named.length > NAMED_MAX_CHARS) named = `${named.slice(0, NAMED_MAX_CHARS).trimEnd()}…`;
    const more = duplicated.length > NAMED ? ` … (+${duplicated.length - NAMED} more)` : '';
    const err = new Error(
      `the dedup analysis refuses a corpus with duplicate concept_ids: ${named}${more} ` +
        '— repair the repository (the unique index on (repo_id, concept_id) makes this a corrupt corpus) and run the analysis again'
    );
    err.code = 'DEDUP_DUPLICATE_IDS';
    throw err;
  }
  // The exact-duplicate key of each row, computed once (above): the pair
  // below (which groups by it) and the group signal (which asks whether a
  // group's members share one) read the same hashes.
  // hashByRow is keyed by ROW IDENTITY: the exact pass below and the group
  // signal both look rows up in the SAME array the caller passed. A caller
  // that clones rows between passes would look up a copy and read
  // `undefined` — the exact signal would then be silently wrong. Pass the
  // same elements.
  const hashByRow = new Map(rows.map((r) => [r, bodyHash(r.body)]));
  const near = await findNearDuplicateGroupsDetailed(
    rows.map((r, i) => ({
      concept_id: idOf[i],
      body_len: String(r.body || '').length,
      body_head: String(r.body || '').slice(0, BODY_HEAD_CHARS)
    })),
    nearCap ? { cap: nearCap } : {}
  );

  // Union-find over the two passes' groups.
  const parent = new Map(idOf.map((id) => [id, id]));
  const find = (x) => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  const byHash = new Map();
  for (const r of rows) {
    const h = hashByRow.get(r);
    if (!byHash.has(h)) byHash.set(h, []);
    byHash.get(h).push(norm(r.concept_id));
  }
  for (const [, ids] of byHash) {
    for (let i = 1; i < ids.length; i += 1) union(ids[0], ids[i]);
  }
  for (const g of near.groups) {
    for (let i = 1; i < g.length; i += 1) union(g[0], g[i]);
  }

  const byRoot = new Map();
  for (const r of rows) {
    const root = find(norm(r.concept_id));
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(r);
  }

  const inc = inDegreeMap(rows);
  const groups = [];
  for (const members of byRoot.values()) {
    if (members.length < 2) continue;
    const hashes = new Set(members.map((m) => hashByRow.get(m)));
    const exactShared = members.length !== hashes.size;
    const sorted = [...members].sort((a, b) => {
      const da = inc.get(norm(a.concept_id)) || 0;
      const db = inc.get(norm(b.concept_id)) || 0;
      if (da !== db) return db - da; // most-linked first
      const la = String(a.body || '').length;
      const lb = String(b.body || '').length;
      if (la !== lb) return lb - la; // then longest body
      const ta = String(a.updated_at || '');
      const tb = String(b.updated_at || '');
      if (ta !== tb) return ta < tb ? -1 : 1; // then earliest updated_at
      return norm(a.concept_id) < norm(b.concept_id) ? -1 : 1; // deterministic last
    });
    groups.push({
      members: sorted.map((m) => ({
        concept_id: norm(m.concept_id),
        title: m.title || null,
        body_len: String(m.body || '').length
      })),
      keeper: norm(sorted[0].concept_id),
      signal: exactShared ? 'exact' : 'near'
    });
  }
  groups.sort((a, b) => (a.keeper < b.keeper ? -1 : 1));
  return {
    groups,
    near_dup_complete: near.complete,
    comparisons: near.comparisons,
    cap: near.cap
  };
}

// ── the job layer ─────────────────────────────────────────────────────────

// #2481: doc-backed registry — a poll on a second replica reads the job doc.
const dedupJobs = createJobRegistry({ prefix: 'dd', db: () => dbService.getConnection('default') });
// repo_id -> { version, result } — invalidated by the version stamp and by
// any prune (the corpus changed; the panel must not render stale groups).
const resultCache = new Map();

async function repoVersion(repo_id) {
  const db = await dbService.getConnection('default');
  const rows = await (
    await db.query(
      `LET n = (FOR m IN okf_concepts_meta FILTER ${ELIGIBLE_ROW} COLLECT WITH COUNT INTO n RETURN n) ` +
        `LET t = (FOR m IN okf_concepts_meta FILTER ${ELIGIBLE_ROW} SORT m.updated_at DESC LIMIT 1 RETURN m.updated_at) ` +
        'RETURN { count: n[0], stamp: t[0] }',
      { r: repo_id }
    )
  ).all();
  const v = rows[0] || {};
  return (v.count || 0) + ':' + String(v.stamp || 'none');
}

async function loadDedupRows(repo_id, onProgress) {
  // #2579 — the ONE pager of the corpus (lib/concept-meta-loader.js) walks
  // the concept_id KEYSET; the guarantee and the reasoning behind it are
  // documented there.
  return loadConceptMeta(
    repo_id,
    { title: 'm.title', links: 'm.links', body: 'm.body', updated_at: 'm.updated_at' },
    { onPage: onProgress }
  );
}

async function runAnalysis(job, repo_id) {
  try {
    job.progress = { phase: 'version', done: 0, total: null };
    const version = await repoVersion(repo_id);
    const cached = resultCache.get(repo_id);
    if (cached && cached.version === version) {
      job.cached = true;
      job.progress = { phase: 'done', done: 1, total: 1 };
      job.result = cached.result;
      job.status = 'done';
      return;
    }
    job.progress = { phase: 'load', done: 0, total: null };
    const rows = await loadDedupRows(repo_id, (done) => {
      job.progress = { phase: 'load', done, total: null };
    });
    // #2694 — the load's evidence grade is the SHARED grader
    // (validation-service's gradeLoad): the analysis and the report must
    // publish the same conjunct and the same reasons. The id read starts
    // ALONGSIDE the grouping, not before it: the walk ordering the grader
    // needs (ids read AFTER the rows) is kept, while the DB wait overlaps
    // the CPU-bound pass instead of preceding it.
    const eligibleIdsPromise = listEligibleIds(repo_id);
    // The overlap must not turn an error into an UNHANDLED rejection: if the
    // grouping below rejects first, this promise is never awaited and the
    // process would die on it (the okf-server has no unhandledRejection
    // handler). Pre-attaching a no-op catch marks it handled; the awaited
    // read below still rethrows its error into the caller's try/catch.
    eligibleIdsPromise.catch(() => {});
    job.progress = { phase: 'analyze', done: rows.length, total: rows.length };
    await yieldNow();
    // AWAIT the wrapper: withSpan (which wraps an async fn) returns a promise —
    // reading .groups off it un-awaited built the envelope from undefined and the
    // done-log threw "Cannot read properties of undefined (reading 'length')":
    // every uncached analysis died (live finding 2026-12-02, #2263).
    const analysis = await withSpan('okf.dedup.analyze', async () => groupDuplicates(rows));
    const eligibleIds = await eligibleIdsPromise;
    const grade = gradeLoad(rows, eligibleIds);
    if (!grade.load_complete) {
      // A WARN, like the validation report's: under an active import the
      // corpus moves under every walk, and an ERROR per analysis would be
      // the log noise that report's own comment exists to avoid.
      logger.warn('OKF dedup load: the analysis did not cover every row of the repository — it is partial', {
        repo_id,
        loaded: rows.length,
        eligible: eligibleIds.length,
        missed: grade.missed,
        reason: grade.load_partial_reason
      });
    }
    const result = {
      repo_id,
      version,
      concept_count: rows.length,
      generated_at: new Date().toISOString(),
      groups: analysis.groups,
      near_dup_complete: analysis.near_dup_complete,
      comparisons: analysis.comparisons,
      cap: analysis.cap,
      // #2694 — false when the walk did not cover every eligible row; the
      // reason names which half of the gap ('rows_missing' = an eligible id
      // the walk did not read, 'duplicate_ids' = every id read but fewer rows).
      load_complete: grade.load_complete,
      load_partial_reason: grade.load_partial_reason
    };
    resultCache.set(repo_id, { version, result });
    job.progress = { phase: 'done', done: 1, total: 1 };
    job.result = result;
    job.status = 'done';
    logger.info('OKF dedup analysis done', {
      repo_id,
      concepts: rows.length,
      groups: result.groups.length,
      near_dup_complete: result.near_dup_complete
    });
  } catch (err) {
    job.status = 'error';
    job.error = err.message;
    logger.error('OKF dedup analysis failed', { repo_id, error: err.message });
  } finally {
    // #2481: the terminal mirror is awaited so any replica's poll reads the
    // final state (the lease would otherwise read it as failed later).
    job.finished_at = new Date().toISOString();
    // A failed terminal mirror leaves a running doc until the registry's
    // retries land (or give up): say so at the worker, the only place that
    // knows the job itself succeeded.
    if ((await dedupJobs.settle(job, { immediate: true })) === false) {
      logger.warn('OKF dedup analysis: terminal state not yet mirrored to the shared doc', {
        job_id: job.job_id
      });
    }
  }
}

/** Start (or cache-hit) an analysis job. Returns a snapshot copy of the job. */
function startAnalysis(repo_id) {
  const job = dedupJobs.create({ repo_id });
  // Detached: the route answers 202 immediately; the poll reports progress.
  runAnalysis(job, repo_id);
  // The arm answer is the live snapshot (the poll's get() is the async,
  // cross-replica read).
  return { ...job };
}

async function getAnalysisJob(job_id) {
  return dedupJobs.get(job_id);
}

// ── the prune ─────────────────────────────────────────────────────────────

/**
 * Apply ONE group's prune selection through the SINGLE-concept cascade
 * (ingest-service.deleteConcept — the #2230 contract: stored file, meta row
 * incl. claim state, topic links, chunks, graph, audit). One audit row per
 * GROUP. A prunee that vanished mid-flow is reported, never fatal.
 */
async function pruneDuplicates(repo_id, { group, keeper, prune, actor }) {
  const members = Array.isArray(group) ? group.map(norm) : [];
  const pruneIds = (Array.isArray(prune) ? prune : []).map(norm);
  const keeperId = norm(keeper);
  if (!members.length || !members.includes(keeperId) || pruneIds.length === 0) {
    const err = new Error('dedup prune requires group[], keeper∈group and prune[] within group');
    err.code = 'VALIDATION_ERROR';
    err.status = 400;
    throw err;
  }
  for (const p of pruneIds) {
    if (!members.includes(p) || p === keeperId) {
      const err = new Error('prune list must be group members other than the keeper');
      err.code = 'VALIDATION_ERROR';
      err.status = 400;
      throw err;
    }
  }
  const results = [];
  const totals = { meta: 0, chunks: 0, has_source: 0, links_to: 0, entity: 0 };
  for (const id of pruneIds) {
    await yieldNow(); // bounded batches: the event loop breathes between prunees
    let removed;
    try {
      removed = await ingestService.deleteConcept(repo_id, id, { actor: actor || {} });
    } catch (err) {
      results.push({ concept_id: id, ok: false, reason: err.code || 'DELETE_FAILED' });
      continue;
    }
    if (!removed) {
      results.push({ concept_id: id, ok: false, reason: 'CONCEPT_NOT_FOUND' });
      continue;
    }
    totals.meta += removed.meta ? 1 : 0;
    totals.chunks += removed.chunks || 0;
    totals.has_source += removed.has_source || 0;
    totals.links_to += removed.links_to || 0;
    totals.entity += removed.entity || 0;
    results.push({ concept_id: id, ok: true, removed });
  }
  const pruned = results.filter((r) => r.ok).map((r) => r.concept_id);
  await auditService.writeAudit({
    actor: (actor && actor.sub) || 'unknown',
    actor_name: (actor && actor.name) || null,
    action: 'concept.dedup_prune',
    repo_id,
    concept_id: keeperId,
    description: 'Dedup prune: kept ' + keeperId + ', removed ' + pruned.length + ' duplicate(s)',
    details: {
      group_members: members,
      keeper: keeperId,
      pruned,
      skipped: results.filter((r) => !r.ok).map((r) => ({ concept_id: r.concept_id, reason: r.reason }))
    }
  });
  resultCache.delete(repo_id); // the corpus changed — no stale panel
  logger.info('OKF dedup prune done', { repo_id, keeper: keeperId, pruned: pruned.length });
  return { ok: true, repo_id, keeper: keeperId, results, totals, pruned };
}

module.exports = {
  groupDuplicates,
  pruneDuplicates,
  startAnalysis,
  getAnalysisJob
};
