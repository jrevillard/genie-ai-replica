'use strict';

/**
 * src/domain/concept-dedup/service.js — #2232 bulk concept deduplication.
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
 * 202+poll pattern) with the full-body load PAGED (400 rows/pass) so a
 * 10k-concept repo never holds every body in memory at once and the event
 * loop breathes between pages — the fix family the validation scan's
 * per-pair logging bug came from.
 *
 * Results cache per repo + a version stamp (count + max updated_at): any
 * concept change moves the stamp, so a stale panel can never render.
 *
 * MR 4d of the hexagonal carry-over (#2711): the orchestration halves of
 * services/concept-dedup-service.js over the concept-dedup-store port,
 * with every I/O hand (the shared driver through the store, the job
 * registry, the near-duplicate finder, the single-concept cascade, the
 * audit sink, logger, tracing, the sha256 hasher, the clock) arriving by
 * INJECTION — the domain imports nothing beyond the port check. The query
 * texts live in adapters/arangodb/concept-dedup-store.js; the business
 * rules and their issue citations travel verbatim. The legacy module is
 * replaced by the wiring shim at the same path (require paths stable).
 */

const { assertPort } = require('../port-check');
const { PORT_MEMBERS } = require('../../ports/concept-dedup-store');

const PAGE = 400; // rows per body-load pass
const HEAD_CHARS = 24000; // the same prefix projection validation uses

const norm = (s) => String(s || '').trim();
const yieldNow = () => new Promise((resolve) => setImmediate(resolve));

function normalizeBody(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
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
 * Returns { groups, near_dup_complete, comparisons, cap } — groups carry
 * members (+title/body_len), the suggested keeper and the signal
<<<<<<< HEAD
 * ('exact' | 'near'). Empty ids never reach here (the pager skips them).
 * DUPLICATE ids REFUSE the analysis (#2805): the id-keyed union-find
 * collapsed the copies into ONE group whose signal could say 'exact'
 * although the bodies differ, and the group's members are keyed by
 * concept_id downstream (the prune cascade deletes BY ID), so no grouping
 * of such a corpus is sound - the analysis errors out and names the ids
 * instead. The unique index on (repo_id, concept_id) makes this a corrupt
 * corpus only; the report's load_partial_reason 'duplicate_ids' stays its
 * discovery surface (#2694).
 * The sha256 hasher and the near-duplicate finder arrive injected (C3:
 * the domain imports nothing but the port check).
 */
async function groupDuplicates(sha256Hex, nearDupFinder, rows, opts = {}) {
  const bodyHash = (text) => sha256Hex(normalizeBody(text));
  const nearCap = opts.nearCap || undefined;
  // #2699 - each body is hashed ONCE: the exact pass and the group signal
  // read the same hashes, keyed by ROW identity.
  const idOf = rows.map((r) => norm(r.concept_id));
  // The corpus is NAMED before it is grouped: two rows sharing one
  // concept_id are a corrupt corpus (see above), and the analysis refuses
  // rather than propose a prune over it.
  const seenIds = new Set();
  const duplicated = [];
  for (const id of idOf) {
    if (seenIds.has(id)) {
      if (!duplicated.includes(id)) duplicated.push(id);
      continue;
    }
    seenIds.add(id);
  }
  if (duplicated.length) {
    // The message lands in the job doc and every poll response: the first
    // ids name the corruption, and both the COUNT and the LENGTH are
    // bounded - a corrupt corpus can carry thousands of ids, or a few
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
  const hashByRow = new Map(rows.map((r) => [r, bodyHash(r.body)]));
  // AWAIT the finder: it is async (it breathes on the event loop while it
  // scans) - reading .groups off it un-awaited built the envelope from
  // undefined and every analysis died (live finding 2026-12-02, #2263).
  const near = await nearDupFinder(
    rows.map((r, i) => ({
      concept_id: idOf[i],
=======
 * ('exact' | 'near'). Empty/duplicate ids are the caller's problem.
 * The sha256 hasher and the near-duplicate finder arrive injected (C3:
 * the domain imports nothing but the port check).
 */
function groupDuplicates(sha256Hex, nearDupFinder, rows, opts = {}) {
  const bodyHash = (text) => sha256Hex(normalizeBody(text));
  const nearCap = opts.nearCap || undefined;
  const near = nearDupFinder(
    rows.map((r) => ({
      concept_id: norm(r.concept_id),
>>>>>>> origin/main
      body_len: String(r.body || '').length,
      body_head: String(r.body || '').slice(0, HEAD_CHARS)
    })),
    nearCap ? { cap: nearCap } : {}
  );

  // Union-find over the two passes' groups.
<<<<<<< HEAD
  const parent = new Map(idOf.map((id) => [id, id]));
=======
  const parent = new Map(rows.map((r) => [norm(r.concept_id), norm(r.concept_id)]));
>>>>>>> origin/main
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
<<<<<<< HEAD
    const h = hashByRow.get(r);
    if (!byHash.has(h)) byHash.set(h, []);
    byHash.get(h).push(norm(r.concept_id));
=======
    const id = norm(r.concept_id);
    const h = bodyHash(r.body);
    if (!byHash.has(h)) byHash.set(h, []);
    byHash.get(h).push(id);
>>>>>>> origin/main
  }
  for (const [, ids] of byHash) {
    for (let i = 1; i < ids.length; i += 1) union(ids[0], ids[i]);
  }
  for (const g of near.groups) {
    for (let i = 1; i < g.length; i += 1) union(g[0], g[i]);
  }

  const byRoot = new Map();
<<<<<<< HEAD
  for (const r of rows) {
    const root = find(norm(r.concept_id));
=======
  const hashOf = new Map();
  for (const r of rows) {
    const id = norm(r.concept_id);
    hashOf.set(id, bodyHash(r.body));
    const root = find(id);
>>>>>>> origin/main
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(r);
  }

  const inc = inDegreeMap(rows);
  const groups = [];
  for (const members of byRoot.values()) {
    if (members.length < 2) continue;
<<<<<<< HEAD
    const hashes = new Set(members.map((m) => hashByRow.get(m)));
=======
    const hashes = new Set(members.map((m) => hashOf.get(norm(m.concept_id))));
>>>>>>> origin/main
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

function createConceptDedup(deps) {
  const {
    store,
    jobs,
    nearDupFinder,
<<<<<<< HEAD
    // The corpus evidence pair (#2694) - both injected, one home each:
    // listEligibleIds reads the eligible corpus, gradeLoad is
    // validation-service's SHARED grader (the report and the analysis must
    // publish the same conjunct and the same reasons).
    listEligibleIds,
    gradeLoad,
=======
>>>>>>> origin/main
    deleteConcept,
    audit,
    logger,
    withSpan,
    sha256Hex,
    clockNow = () => new Date()
  } = deps;
  assertPort(store, 'concept-dedup-store', PORT_MEMBERS);

  // repo_id -> { version, result } — invalidated by the version stamp and by
  // any prune (the corpus changed; the panel must not render stale groups).
  const resultCache = new Map();

  async function repoVersion(repo_id) {
    const v = await store.repoVersionStamp(repo_id);
    return (v.count || 0) + ':' + String(v.stamp || 'none');
  }

  async function loadDedupRows(repo_id, onProgress) {
<<<<<<< HEAD
    // #2579 - the concept_id KEYSET, not an offset: an offset page shifts when
    // the corpus moves under it (a concept written or removed mid-load shifts
    // every page: a row read twice, or missed), and the panel could propose
    // or prune a group built from a duplicated (or missing) concept. The
    // validation loader walks the same keyset over the same collection - ONE
    // pager, ONE guarantee. The ordering is the database's: AQL and
    // JavaScript do not agree on how strings compare, so the cursor is never
    // checked here.
    const out = [];
    let lastId = '';
    for (;;) {
      const page = await store.loadDedupPage(repo_id, lastId, PAGE);
      out.push(...page);
      if (onProgress) onProgress(out.length);
      await yieldNow(); // the event loop breathes between pages
      if (page.length < PAGE) return out;
      lastId = page[page.length - 1].concept_id;
    }
=======
    const out = [];
    let offset = 0;
    for (;;) {
      const page = await store.loadDedupPage(repo_id, offset, PAGE);
      out.push(...page);
      if (onProgress) onProgress(out.length);
      await yieldNow(); // the event loop breathes between pages
      if (page.length < PAGE) break;
      offset += PAGE;
    }
    return out;
>>>>>>> origin/main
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
<<<<<<< HEAD
      // #2694 - the id read starts ALONGSIDE the grouping: the walk ordering
      // the grader needs (ids read AFTER the rows) is kept, while the DB wait
      // overlaps the CPU-bound pass. The no-op catch keeps a grouping failure
      // from leaving an UNHANDLED rejection; the await below still rethrows.
      const eligibleIdsPromise = listEligibleIds(repo_id);
      eligibleIdsPromise.catch(() => {});
=======
>>>>>>> origin/main
      job.progress = { phase: 'analyze', done: rows.length, total: rows.length };
      await yieldNow();
      // AWAIT the wrapper: withSpan (which wraps an async fn) returns a promise —
      // reading .groups off it un-awaited built the envelope from undefined and the
      // done-log threw "Cannot read properties of undefined (reading 'length')":
      // every uncached analysis died (live finding 2026-12-02, #2263).
      const analysis = await withSpan('okf.dedup.analyze', async () => groupDuplicates(sha256Hex, nearDupFinder, rows));
<<<<<<< HEAD
      const eligibleIds = await eligibleIdsPromise;
      const grade = gradeLoad(rows, eligibleIds);
      if (!grade.load_complete) {
        // A WARN, like the validation report's: under an active import the
        // corpus moves under every walk, and an ERROR per analysis would be
        // the noise that report's own comment exists to avoid.
        logger.warn('OKF dedup load: the analysis did not cover every row of the repository - it is partial', {
          repo_id,
          loaded: rows.length,
          eligible: eligibleIds.length,
          missed: grade.missed,
          reason: grade.load_partial_reason
        });
      }
=======
>>>>>>> origin/main
      const result = {
        repo_id,
        version,
        concept_count: rows.length,
        generated_at: clockNow().toISOString(),
        groups: analysis.groups,
        near_dup_complete: analysis.near_dup_complete,
        comparisons: analysis.comparisons,
<<<<<<< HEAD
        cap: analysis.cap,
        // #2694 - false when the walk did not cover every eligible row; the
        // reason names which half of the gap ('rows_missing' = an eligible
        // id the walk did not read, 'duplicate_ids' = every id read but
        // fewer rows).
        load_complete: grade.load_complete,
        load_partial_reason: grade.load_partial_reason
=======
        cap: analysis.cap
>>>>>>> origin/main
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
<<<<<<< HEAD
    } finally {
      // #2481: the terminal mirror is awaited so any replica's poll reads the
      // final state (the lease would otherwise read it as failed later).
      job.finished_at = clockNow().toISOString();
      // A failed terminal mirror leaves a running doc until the registry's
      // retries land (or give up): say so at the worker, the only place that
      // knows the job itself succeeded.
      if ((await jobs.settle(job, { immediate: true })) === false) {
        logger.warn('OKF dedup analysis: terminal state not yet mirrored to the shared doc', {
          job_id: job.job_id
        });
      }
=======
>>>>>>> origin/main
    }
  }

  /** Start (or cache-hit) an analysis job. Returns the live job snapshot. */
  function startAnalysis(repo_id) {
    const job = jobs.create({ repo_id });
    // Detached: the route answers 202 immediately; the poll reports progress.
    runAnalysis(job, repo_id);
<<<<<<< HEAD
    // The arm answer is the live snapshot: jobs.get is async (the registry
    // reads a mirrored doc for the cross-replica poll), so returning it
    // verbatim would hand the route a PROMISE with no job_id on it.
    return { ...job };
  }

  async function getAnalysisJob(job_id) {
=======
    return jobs.get(job.job_id);
  }

  function getAnalysisJob(job_id) {
>>>>>>> origin/main
    return jobs.get(job_id);
  }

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
        removed = await deleteConcept(repo_id, id, { actor: actor || {} });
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
    await audit.writeAudit({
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

  return {
    groupDuplicates: (rows, opts) => groupDuplicates(sha256Hex, nearDupFinder, rows, opts),
    pruneDuplicates,
    startAnalysis,
    getAnalysisJob
  };
}

module.exports = { createConceptDedup };
