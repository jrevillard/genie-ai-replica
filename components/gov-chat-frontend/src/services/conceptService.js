/**
 * conceptService — concept tree + inline update (Story 3-8 curator + validation).
 *
 * update / validate / validateFormatting are NOT_READY until Stories 4.2 and
 * 4.2b ship. listForRepo + get work against the existing meta-row API.
 */

import { assertApiClient } from '../ports/api-client';
import httpApiClient from '../adapters/http';
<<<<<<< HEAD
import { httpErrorStatus } from '../adapters/http/axios-instance';
=======
>>>>>>> origin/main

const apiClient = assertApiClient(httpApiClient, ['amend', 'read']);

function notReady(reason) {
  const err = new Error('NOT_READY');
  err.code = 'NOT_READY';
  err.message = reason;
  return err;
}

const conceptService = {
  async listForRepo(repoId, opts = {}) {
    const params = [];
    if (opts.since) params.push(`since=${encodeURIComponent(opts.since)}`);
    // NON-BLOCKING LOAD (David, 2026-09-12): limit/offset page the server —
    // the response is then { total, offset, limit, concepts } instead of the
    // legacy full array. Both shapes pass through untouched.
    if (opts.limit !== undefined) params.push(`limit=${encodeURIComponent(opts.limit)}`);
    if (opts.offset !== undefined) params.push(`offset=${encodeURIComponent(opts.offset)}`);
    const qs = params.length ? `?${params.join('&')}` : '';
    try {
      // #2188: opts.signal threads a caller-owned AbortSignal through
      // the api client's options spread; the abort decision stays with the
      // caller (the operation-wait overlay's Cancel).
      const res = await apiClient.read(
        `/okf/repos/${encodeURIComponent(repoId)}/concepts${qs}`,
        {},
        { signal: opts.signal }
      );
      return res && res.data ? res.data : [];
    } catch (err) {
      if (err && (err.status === 404 || err.status === 501))
        return opts.limit !== undefined ? { concepts: [], total: 0 } : [];
      throw err;
    }
  },

  async get(repoId, conceptId, { bundleVersion } = {}) {
    // #2795 — the silenced statuses are EXACTLY the refusals the handling
    // chain maps to a handled state: 404 anti-enumeration and 501 endpoint
    // absent in the catch below, 403 the closed-mode scope gate's authz
    // refusal that fetchOkfConcept (document-opener) maps to the same
    // honest "unavailable" arm. The silence set is WIDER than the catch's
    // mapping ON PURPOSE — 403 must keep travelling up to its handler —
    // and an unexpected 5xx stays visible to the interceptor's toast + log.
    // A carried bundleVersion (#2113) pins the read: the route flags a
    // mismatch additively, and a null/empty version is NOT a pin (the
    // citation never carried one).
    const params = bundleVersion ? { bundle_version: bundleVersion } : {};
    try {
      const res = await apiClient.read(
        `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}`,
<<<<<<< HEAD
        { params },
        { silentStatuses: [403, 404, 501] }
=======
        {},
        { silent: true }
>>>>>>> origin/main
      );
      return res && res.data ? res.data : null;
    } catch (err) {
      // #2794 — the status is read through the dual-shape helper: the
      // 401-retry path re-throws a RAW axios error, whose `.response.status`
      // an envelope-only read never sees.
      const status = httpErrorStatus(err);
      if (status === 404 || status === 501) return null;
      throw err;
    }
  },

  /**
   * W9 (concept tree browse, 2026-11-08) — one page of the citizen browser's
   * tree index (GET /okf/repos/:id/concept-tree?limit=&offset=). The response
   * is { total, offset, limit, concepts:[{concept_id,title,links}] }; the
   * caller (store okf/browser) assembles progressively, never one payload.
   * A 404 is the anti-enumeration refusal (restricted / retracted / absent
   * repo) — null, so the dialog renders an honest "cannot be browsed"
   * instead of an error.
   */
  async getConceptTree(repoId, opts = {}) {
    const params = [];
    if (opts.limit !== undefined) params.push(`limit=${encodeURIComponent(opts.limit)}`);
    if (opts.offset !== undefined) params.push(`offset=${encodeURIComponent(opts.offset)}`);
    const qs = params.length ? `?${params.join('&')}` : '';
    try {
      // silent: true (review r0) — the 404 anti-enumeration refusal is an
      // expected, handled outcome (the browser renders an honest "cannot be
      // browsed"), never a global error toast.
      const res = await apiClient.read(
        `/okf/repos/${encodeURIComponent(repoId)}/concept-tree${qs}`,
        {},
        {
<<<<<<< HEAD
          // #2728: scoped to the 404/501 refusal this caller handles.
          silentStatuses: [404, 501]
=======
          silent: true
>>>>>>> origin/main
        }
      );
      return res && res.data ? res.data : { total: 0, offset: 0, limit: 200, concepts: [] };
    } catch (err) {
      if (err && (err.status === 404 || err.status === 501)) return null;
      throw err;
    }
  },

  /**
   * Story #978 — inline concept update, wired to the live PATCH endpoint.
   * Since the labels write-through (2026-09-05) this sends a FRONTMATTER
   * patch — the server merges it onto the CURRENT stored frontmatter
   * (strictly: provided keys replace, unmentioned keys survive). The old
   * GET→stringify→PATCH round-trip is gone: its frontmatter snapshot could
   * clobber a just-written label (the labels-don't-stick bug, reborn as a
   * clobber). A body edit goes through patchConceptBody / { markdown }.
   * Returns { ok, content_hash, index_status }.
   */
  async update(repoId, conceptId, patch = {}) {
    const res = await apiClient.amend(
      `/okf/repos/${encodeURIComponent(repoId)}/concepts/${encodeURIComponent(conceptId)}`,
      { frontmatter: patch }
    );
    return res && res.data ? res.data : { ok: true };
  },

  /**
   * #1817 (saved-conversation OKF restore) — resolve a PRE-CAP-1 citation
   * row's lost repo identity: one concept_id in, the caller-visible holding
   * repo out ({ repo_id, bundle_version }). null when no visible repo holds
   * the concept (404 is the anti-enumeration refusal — restricted / draft /
   * absent are indistinguishable), so the caller keeps the honest
   * "unavailable" card instead of an error.
   */
  async resolveRepo(conceptId) {
    if (!conceptId) return null;
    try {
<<<<<<< HEAD
      // #2795 — silenced statuses = the refusals the catch handles; a 5xx
      // on the probe stays visible to the interceptor.
      const res = await apiClient.read(
        '/okf/concepts/resolve-repo',
        { params: { concept_id: conceptId } },
        { silentStatuses: [404, 501] }
      );
=======
      // silent: true — the 404 refusal is an expected, handled outcome (the
      // restored row renders "unavailable"), never a global error toast.
      const res = await apiClient.read('/okf/concepts/resolve-repo', {
        params: { concept_id: conceptId },
        silent: true
      });
>>>>>>> origin/main
      return res && res.data ? res.data : null;
    } catch (err) {
      // #2794 — dual-shape read, same rule as get()'s catch above.
      const status = httpErrorStatus(err);
      if (status === 404 || status === 501) return null;
      throw err;
    }
  },

  async validate(_repoId, _conceptId) {
    throw notReady('okf.validation.run.notReady');
  },

  async validateFormatting(_repoId, _conceptId) {
    throw notReady('okf.validation.formatter.notReady');
  }
};

export default conceptService;
