/**
 * src/domain/studio-draft/service.js — the OKF Studio wizard's RESUMABLE
 * curation draft (MR 4studio of the hexagonal carry-over, #2711; Story
 * 10.5 server half). Carried VERBATIM from services/studio-draft-service.js.
 *
 * STORAGE SHAPE vs WIRE SHAPE (the load-bearing distinction): the stored
 * document nests the open-ended draft map under `studio_state`, but EVERY
 * request and response body is the FLAT wire shape the frontend already
 * speaks — toWire/fromWire below are MANDATORY, not cosmetic. ONE DRAFT
 * PER REPO IS STRUCTURAL (_key === repo_id). NO AUDIT ROW PER SAVE:
 * ephemeral curator working state is not governed content (FR-12);
 * structured logger.info instead.
 *
 * Injected: the studio-draft store port (6 ops — the collection
 * bootstrap + the ensure-first self-heal ride the adapter), the absence
 * classifier (strict: a transient outage must surface, never mask as
 * "no draft yet"), the repository existence pre-gate thunk
 * (repository-service.getById — anti-enumeration lives THERE), the env
 * object (the OKF_STUDIO_DRAFT_* knobs, read FRESH per call), the span
 * wrapper + logger, the sweep-latch stamp and the post-write sweep
 * trigger (the throttle + detached runner stay in the shim). Buffer and
 * Date stay — pure globals.
 */
'use strict';

const { assertPort } = require('../port-check');
const { PORT_MEMBERS, DRAFTS_COLLECTION } = require('../../ports/studio-draft-store');

function createStudioDraftService(deps) {
  const { draftStore, isArangoNotFound, repositoryGetById, logger, withSpan, env, stampSweep, onDraftWritten } = deps;
  // the clock: one read point, injected by the composition root
  const clockNow = deps.clockNow;
  if (typeof clockNow !== 'function') throw new TypeError('studio-draft-service needs an injected clockNow');
  assertPort(draftStore, 'studio-draft-store', PORT_MEMBERS);

  // ---------- constants ----------

  /** Bumped only on a breaking studio_state shape change — never per release. */
  const SCHEMA_VERSION = 1;

  const STUDIO_STEP_MIN = 0;
  const STUDIO_STEP_MAX = 9;

  // Defaults live in code (not in `env`) per the project DRY convention; each is
  // read FRESH per call so a redeploy-free env change takes effect on restart
  // without a module-level freeze (the codebase idiom: parseInt(env || 'x', 10)).
  const DEFAULT_MAX_BYTES = 262144; // 256 KiB
  const DEFAULT_TTL_DAYS = 30; // matches VICTORIALOGS_RETENTION; > repo-delete grace (168h)
  /**
   * Keys the service OWNS: promoted to top-level fields, server-stamped, or
   * ArangoDB system attributes. Everything else lands in `studio_state` verbatim
   * — deliberately NOT whitelisted. A new wizard step adding a field must not
   * require a server change; the design doc calls per-key whitelisting the
   * "change-request treadmill". `_key`/`_id`/`_rev` are stripped too: they are
   * Arango system attributes, and letting a client plant one inside the wire
   * shape would round-trip a bogus system field back out of `toWire`.
   */
  const RESERVED_KEYS = new Set([
    '_key',
    '_id',
    '_rev',
    'repo_id',
    'studio_step',
    'created_at',
    'updated_at',
    'schema_version',
    'expected_rev'
  ]);

  function maxBytes() {
    const n = parseInt(env.OKF_STUDIO_DRAFT_MAX_BYTES || String(DEFAULT_MAX_BYTES), 10);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_BYTES;
  }
  function ttlDays() {
    const n = parseInt(env.OKF_STUDIO_DRAFT_TTL_DAYS || String(DEFAULT_TTL_DAYS), 10);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_TTL_DAYS;
  }
  function nowIso() {
    return clockNow().toISOString();
  }
  /** Stored document → FLAT wire draft (exactly what the frontend already reads). */
  function toWire(doc) {
    if (!doc) return null;
    return {
      ...(doc.studio_state || {}),
      repo_id: doc.repo_id || doc._key,
      studio_step: doc.studio_step === undefined ? null : doc.studio_step,
      created_at: doc.created_at || null,
      updated_at: doc.updated_at || null
    };
  }
  /**
   * FLAT wire draft → the two stored fields. The reserved keys are dropped (the
   * service owns them); everything else becomes `studio_state` as-is.
   * `studio_step` absent → null, which is the honest "not started yet" value and
   * matches the stored field's declared domain.
   */
  function fromWire(body) {
    const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      logger.warn('okf.studio_draft.body_not_an_object', { received: Array.isArray(body) ? 'array' : typeof body });
    }
    const studio_state = {};
    for (const key of Object.keys(src)) {
      if (RESERVED_KEYS.has(key)) continue;
      studio_state[key] = src[key];
    }
    return {
      studio_step: src.studio_step === undefined ? null : src.studio_step,
      studio_state
    };
  }
  function typeName(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    return typeof value;
  }
  /** studio_step must be an integer in [0,9] or null. The message names the field AND the received type. */
  function validateStudioStep(value) {
    if (value === null) return null;
    if (typeof value === 'number' && Number.isInteger(value) && value >= STUDIO_STEP_MIN && value <= STUDIO_STEP_MAX) {
      return value;
    }
    const err = new Error(
      `studio_step must be an integer between ${STUDIO_STEP_MIN} and ${STUDIO_STEP_MAX}, or null (received ${typeName(value)})`
    );
    err.code = 'VALIDATION_ERROR';
    err.status = 400;
    throw err;
  }
  /**
   * REJECT oversized drafts — never truncate. Silently dropping curation
   * view-state is how a steward loses an afternoon of work without being told.
   */
  function assertWithinSizeCap(studio_state) {
    const limit = maxBytes();
    const bytes = Buffer.byteLength(JSON.stringify(studio_state), 'utf8');
    if (bytes > limit) {
      logger.warn('okf.studio_draft.too_large', { bytes, limit });
      const err = new Error(
        `studio_state is ${bytes} bytes, over the ${limit} byte draft limit — the client is storing more than a wizard draft should carry`
      );
      err.code = 'DRAFT_TOO_LARGE';
      err.status = 400;
      throw err;
    }
    return bytes;
  }
  async function loadDoc(repo_id) {
    try {
      return await draftStore.getDraftDoc(repo_id);
    } catch (err) {
      // Strict arango classification: a transient outage must surface, not be
      // masked as "no draft yet" (arango-errors.js rejects message-regex matching).
      if (!isArangoNotFound(err)) throw err;
      return null;
    }
  }
  /**
   * 404 REPO_NOT_FOUND for a missing / soft-deleted / out-of-scope repo —
   * identical for all three (repository-service.getById's anti-enumeration rule:
   * never 403, never a distinct code). Also the guard that makes an ORPHAN draft
   * unwritable: a draft is never addressable without a live repo.
   */
  async function assertRepoExists(repo_id, authz) {
    await repositoryGetById(repo_id, { authz });
    logger.info('okf.studio_draft.repo_verified', { repo_id });
  }
  /**
   * GET /api/okf/repos/:repo_id/draft (read scope, inherited from the router).
   *
   * "No draft yet" is 200 `{repo_id, draft: null}` — NEVER 404. The frontend
   * already treats 404 as its NOT_READY signal, so a 404-for-empty would make a
   * brand-new repo permanently indistinguishable from a missing endpoint. With
   * this route shipped, 404 means exactly one thing (the repo is gone or
   * foreign) and 200-with-null means "no draft yet". Precedent:
   * getTopicLinks returns 200 `{success:true, run:null}` for an unrun state.
   */
  async function getDraft(repo_id, { authz } = {}) {
    return withSpan('okf.studio_draft.get', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      await assertRepoExists(repo_id, authz);
      const doc = await loadDoc(repo_id);
      if (!doc) {
        logger.info('okf.studio_draft.get.miss', { repo_id });
        return { repo_id, draft: null };
      }
      logger.info('okf.studio_draft.get.hit', {
        repo_id,
        studio_step: doc.studio_step,
        updated_at: doc.updated_at
      });
      return { repo_id, draft: toWire(doc) };
    });
  }
  /**
   * PUT /api/okf/repos/:repo_id/draft (admin scope). Upsert — the client treats
   * any 2xx as ok, so a repeat save of unchanged content is a 200, not a 409.
   *
   * WRITE MECHANISM (the bug a green jest run hides): `save()` is an INSERT and
   * throws "unique constraint violated" on an existing `_key` — proven live at
   * head-suite-service.js:1843-1852, where save() on a placeholder destroyed
   * ~60s of completed work and reported every run failed. So: READ first, then
   * `update()` when the doc exists and `save()` when it does not. arango-mock
   * OVERWRITES on save (mocks/arango-mock.js), so a save-twice test passes in jest
   * and fails in production — the unit test asserts the branch via spies.
   *
   * CONCURRENCY: last-write-wins by default. `expected_rev` (the `_rev` the
   * client last saw) opts into an optimistic guard: a stale value is a 409
   * DRAFT_CONFLICT carrying the current doc so the client can decide whether to
   * re-apply. updated_by/updated_at are stamped on every write so a plain-LWW
   * overwrite is still attributable.
   */
  async function saveDraft(repo_id, body, { authz, actor } = {}) {
    return withSpan('okf.studio_draft.save', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      await assertRepoExists(repo_id, authz);

      const { studio_step, studio_state } = fromWire(body);
      const step = validateStudioStep(studio_step);
      const bytes = assertWithinSizeCap(studio_state);

      const src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
      const expectedRev = typeof src.expected_rev === 'string' ? src.expected_rev : null;

      const existing = await loadDoc(repo_id);
      const created = !existing;

      if (expectedRev) {
        if (!existing) {
          // Nothing to compare against — the client saw a doc that is gone.
          // Creating over it is plain LWW, not a conflict.
          logger.info('okf.studio_draft.expected_rev_ignored', {
            repo_id,
            expected_rev: expectedRev,
            reason: 'no stored draft to compare'
          });
        } else if (existing._rev !== expectedRev) {
          logger.info('okf.studio_draft.conflict', {
            repo_id,
            expected_rev: expectedRev,
            current_rev: existing._rev
          });
          const err = new Error(
            `draft was modified by another steward (expected _rev ${expectedRev}, current ${existing._rev})`
          );
          err.code = 'DRAFT_CONFLICT';
          err.status = 409;
          // error-handler.js passes `details` through on client errors, so the
          // current doc reaches the client without a second round-trip.
          err.details = { repo_id, draft: toWire(existing) };
          throw err;
        }
      }

      const stamp = nowIso();
      const actorSub = (actor && actor.sub) || null;

      if (existing) {
        // update() (not save(), not replace()) so created_at is preserved
        // server-side rather than re-derived from an untrusted client field.
        const saved = await draftStore.updateDraft(repo_id, {
          studio_step: step,
          studio_state,
          schema_version: SCHEMA_VERSION,
          updated_at: stamp,
          updated_by: actorSub
        });
        logger.info('okf.studio_draft.saved', { repo_id, studio_step: step, bytes, created });
        onDraftWritten();
        return { repo_id, draft: toWire(saved), created };
      }

      const doc = {
        _key: repo_id,
        repo_id,
        studio_step: step,
        studio_state,
        schema_version: SCHEMA_VERSION,
        created_at: stamp,
        updated_at: stamp,
        updated_by: actorSub
      };
      const saved = await draftStore.insertDraft(doc);
      logger.info('okf.studio_draft.saved', { repo_id, studio_step: step, bytes, created });
      onDraftWritten();
      return { repo_id, draft: toWire(saved), created };
    });
  }
  /**
   * DELETE /api/okf/repos/:repo_id/draft (admin scope).
   *
   * Deliberately NOT a purge-all (`DELETE /okf/studio_drafts` is not built here:
   * no such UI action exists, and a collection-wide delete is a footgun that
   * belongs with the 2.9.9 retention worker).
   *
   * Idempotent 200 — a missing draft is `deleted:false`, never a 404, so the
   * frontend's existing `catch -> {ok:true}` stays correct.
   */
  async function clearDraft(repo_id, { authz, actor } = {}) {
    return withSpan('okf.studio_draft.clear', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      await assertRepoExists(repo_id, authz);
      try {
        await draftStore.removeDraft(repo_id);
        logger.info('okf.studio_draft.cleared', {
          repo_id,
          actor: (actor && actor.sub) || null
        });
        return { repo_id, deleted: true };
      } catch (err) {
        if (!isArangoNotFound(err)) throw err;
        logger.info('okf.studio_draft.clear.noop', { repo_id, reason: 'no draft stored' });
        return { repo_id, deleted: false };
      }
    });
  }
  /**
   * Retention sweep: TTL by age + an orphan pass.
   *
   *   AGE — a draft whose `updated_at` is older than OKF_STUDIO_DRAFT_TTL_DAYS
   *   (default 30) is removed. `updated_at` is the SOLE age signal — a
   *   schema_version or studio_state shape change deliberately does not reset the
   *   clock. 30 days is longer than the repo-delete grace (168h) on purpose: a
   *   half-finished curation must survive a month-end, and a draft is a few KB, so
   *   a slow TTL costs storage while an early one costs a steward an afternoon.
   *
   *   ORPHANS — a draft whose `_key` has no live row in okf_repositories. Covers
   *   repos deleted BEFORE this shipped (orphaned on day one) and any future
   *   deletion path that forgets the cascade. One AQL pass bounded by repo count.
   *
   * Auditability: every removal logs the count and the cutoff — a silent sweep is
   * unauditable, the same standard the ingest worker's sweep holds itself to. NO
   * writeAudit row: these are ephemeral curator working state, not governed
   * content (FR-12 targets repos/concepts/versions).
   *
   * Stamps the injected sweep latch in its finally so that BOTH trigger
   * paths (boot one-shot in index.js and the throttled opportunistic call
   * from saveDraft) share one throttle window and a container does not
   * sweep twice within the interval.
   */
  async function sweepStaleDrafts() {
    const days = ttlDays();
    const cutoff = new Date(clockNow().getTime() - days * 24 * 60 * 60 * 1000).toISOString();
    let removed = 0;
    let orphans = 0;
    try {
      // Pass 1 — age.
      const aged = await draftStore.listAgedKeys(cutoff);

      // Pass 2 — orphans (drafts with no live repo row).
      const ghosted = await draftStore.listOrphanKeys();

      const keys = [...new Set([...aged, ...ghosted])];
      orphans = ghosted.length;
      for (const key of keys) {
        try {
          await draftStore.removeDraft(key);
          removed += 1;
        } catch (err) {
          // A racing save recreated it, or the TTL/orphan passes both matched it —
          // either way the end state is fine. Never fail the sweep for one key.
          logger.info('okf.studio_draft.sweep.remove_skipped', { repo_id: key, error: err.message });
        }
      }
      logger.info('okf.studio_draft.swept', { removed, cutoff, orphans });
    } catch (err) {
      // Boot sweep and the opportunistic call are both fire-and-forget; a sweep
      // failure must be visible but must never propagate to a caller.
      logger.error('okf.studio_draft.sweep_failed', { error: err.message, cutoff });
    } finally {
      stampSweep();
    }
    return { removed, cutoff, orphans };
  }
  return {
    DRAFTS_COLLECTION,
    SCHEMA_VERSION,
    maxBytes,
    ttlDays,
    toWire,
    fromWire,
    getDraft,
    saveDraft,
    clearDraft,
    sweepStaleDrafts
  };
}

module.exports = { createStudioDraftService };
