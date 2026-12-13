/**
 * crawlerToOkfService — trigger a crawl→OKF conversion.
 *
 * ARCHITECTURE (David, 2026-09-02): the conversion is a SERVER-SIDE,
 * streaming, async job in okf-server (services/crawl-conversion-service.js).
 * The browser never downloads, splits or batches the crawled markdown —
 * that capped out far below the 10 GB requirement (browser memory, UI
 * lock-ups, Kong's 60s route timeout killing slow batches). This service
 * just POSTs the trigger and returns the created repo; its `conversion`
 * field carries live progress, polled by the Vuex store.
 *
 * Flow:
 *   1. POST /api/okf/repos/convert-from-crawl
 *      {file_id, url, crawl_job_id, split_mode, name, domain}
 *      → 202 + repo (created server-side with a UNIQUE name — the same
 *        crawl file can become multiple traceable repositories).
 *   2. The caller polls GET /api/okf/repos/:id — repo.conversion.status:
 *      queued → downloading → splitting → adding (batch i/n) → done | failed.
 *
 * Permissions: tools-admin (matches repo create/ingest).
 */

import { assertApiClient } from '../ports/api-client';
import httpApiClient from '../adapters/http';

const apiClient = assertApiClient(httpApiClient, ['create']);

const crawlerToOkfService = {
  /**
   * Trigger the server-side conversion. Returns as soon as the repo exists
   * (202) — progress is polled separately via repoOkfService.get(repoId).
   *
   * NO client-side slugging (issue #1190): the server applies the slug SSOT
   * (okf-server services/slug.js) to the raw intent, so there is exactly one
   * grammar — the name sent here is the RAW filename or seed URL, and the
   * server derives (and defaults) the repo name from it.
   *
   * @param {Object} input
   * @param {string} input.fileId       doc-repo file_id of the crawled .md
   * @param {string} [input.url]        crawl seed URL (name + provenance source)
   * @param {string} [input.crawlJobId] crawl_job _key (audit provenance)
   * @param {string} [input.filename]   original file_name — sent RAW; the server derives the repo name from it
   * @param {string} [input.splitMode]  'B' per-page (default) | 'A' mega-concept
   * @param {string} [input.classification] 'heuristics' (default) | 'llm' | 'hybrid'
   * @param {Object} [input.actor]      auth hints (sub → x-actor-sub)
   * @param {string} [input.domain]     subject area (defaults to 'general')
   * @returns {Promise<Object>} the created repo (with `conversion` progress)
   */
  async convertCrawlToOkf({ fileId, url, crawlJobId, filename, actor, domain, splitMode, classification } = {}) {
    if (!fileId) {
      const err = new Error('fileId is required to convert a crawl into an OKF repo');
      err.code = 'VALIDATION_ERROR';
      throw err;
    }
    const baseName = filename || url || null; // raw intent — the server owns the grammar (#1190)
    const repoDomain = domain || 'general';
    const headers = actor && actor.sub ? { 'x-actor-sub': actor.sub } : {};
    // silent: true — the dialog/list owns the user-facing error; a raw
    // failure here would otherwise pop a global toast from the interceptor.
    const created = await apiClient.create(
      '/okf/repos/convert-from-crawl',
      {
        file_id: fileId,
        url: url || null,
        crawl_job_id: crawlJobId || null,
        split_mode: splitMode || 'B',
        // Concept-classification strategy (David, 2026-09-05): heuristics
        // (default) | llm | hybrid — 65's backend wires the parameter; the
        // field name is provisional until their announcement.
        classification: classification || 'heuristics',
        name: baseName,
        domain: repoDomain
      },
      { headers, silent: true }
    );
    const repo = created && created.data ? created.data : null;
    if (!repo || !repo.repo_id) {
      const err = new Error('OKF conversion trigger returned no repo_id');
      err.code = 'CREATE_FAILED';
      throw err;
    }
    return repo;
  }
};

export default crawlerToOkfService;
