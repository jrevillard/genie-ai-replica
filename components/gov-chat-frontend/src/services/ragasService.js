/**
 * ragasService — Story 8-6 (2026-10-17): the OKF RAGAS benchmarking client.
 * Thin wrapper over the okf-server endpoints (ADR-okf-043):
 *
 *   POST /okf/repos/:id/ragas-testsuite                       — generate (202+poll)
 *   GET  /okf/repos/:id/ragas-testsuite/:key                  — suite / generating envelope
 *   POST /okf/repos/:id/ragas-testsuite/:key/rows              — modify / flip / remove
 *   POST /okf/repos/:id/ragas-testsuite/:key/queries           — manual additions
 *   POST /okf/repos/:id/ragas-testsuite/:key/rename             — rename
 *   DELETE /okf/repos/:id/ragas-testsuite/:key                  — delete + runs
 *   POST /okf/repos/:id/ragas-testsuite/:key/run                — run (202+poll)
 *   GET  /okf/repos/:id/ragas-testsuite/:key/runs/:runKey       — run poll / load
 *   DELETE /okf/repos/:id/ragas-testsuite/:key/runs/:runKey     — delete one run + explains
 *   POST   /okf/repos/:id/ragas-testsuite/:key/runs/:runKey/rescore — re-score with another judge
 *   GET  /okf/repos/:id/ragas-testsuite/runs?kind=              — listing
 *   POST /okf/repos/:id/ragas-testsuite/:key/probe              — per-entry probe
 *   POST /okf/repos/:id/ragas-testsuite/:key/explain            — explain (202+poll)
 *   GET  /okf/repos/:id/ragas-testsuite/:key/explain/:runKey    — explain poll
 *   GET  /okf/repos/:id/ragas-testsuite/:key/export             — suite xlsx (his format)
 *   POST /okf/repos/:id/ragas-testsuite/import                  — suite xlsx upload
 *   POST /okf/repos/:id/ragas-testsuite/:key/results-export     — results xlsx
 *
 * Error surface: httpService rejections carry the server envelope in
 * err.data ({error, message}) — the store maps to {ok, code, message}.
 */

import { assertApiClient } from '../ports/api-client';
import httpApiClient from '../adapters/http';

const apiClient = assertApiClient(httpApiClient, ['create', 'read', 'remove']);

function rid(repoId) {
  return encodeURIComponent(repoId);
}

function sk(suiteKey) {
  return encodeURIComponent(suiteKey);
}

const ragasService = {
  /** Generate a benchmark suite from 1..N repos. body: {repo_ids[],
   * testset_size, query_distribution, num_personas, name}. 202+poll. */
  async generateSuite(repoId, opts = {}) {
    const res = await apiClient.create(`/okf/repos/${rid(repoId)}/ragas-testsuite`, opts);
    return res && res.data ? res.data : null;
  },

  /** Load one suite (or its generating/failed envelope). */
  async getSuite(repoId, suiteKey) {
    const res = await apiClient.read(`/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(suiteKey)}`);
    return res && res.data ? res.data : null;
  },

  /** Cancel an in-flight generation for this repo (user stop — the poll
   * then reports RAGAS_JOB_CANCELLED). */
  async cancelSuiteGeneration(repoId, suiteKey) {
    const res = await apiClient.create(`/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(suiteKey)}/cancel`);
    return res && res.data ? res.data : null;
  },

  /** Cancel an in-flight benchmark run (user stop — cancels the evaluate
   * sidecar job; the run record lands status:'cancelled'). */
  async cancelRun(repoId, suiteKey, runKey) {
    const res = await apiClient.create(
      `/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(suiteKey)}/runs/${encodeURIComponent(runKey)}/cancel`
    );
    return res && res.data ? res.data : null;
  },

  /** Edit rows in place: modifications[{id, query?, reference_answer?,
   * reference_passages?, flip_oos?}] + remove_ids[]. */
  async updateSuiteRows(repoId, suiteKey, payload) {
    const res = await apiClient.create(`/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(suiteKey)}/rows`, payload);
    return res && res.data ? res.data : null;
  },

  /** Manual additions: {queries: [{query, reference_answer?, reference_passages?, oos?}]}. */
  async addQueries(repoId, suiteKey, queries) {
    const res = await apiClient.create(`/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(suiteKey)}/queries`, {
      queries
    });
    return res && res.data ? res.data : null;
  },

  async renameSuite(repoId, suiteKey, name) {
    const res = await apiClient.create(`/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(suiteKey)}/rename`, { name });
    return res && res.data ? res.data : null;
  },

  async deleteSuite(repoId, suiteKey) {
    const res = await apiClient.remove(`/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(suiteKey)}`);
    return res && res.data ? res.data : null;
  },

  /** Run the suite. body: {metrics?: [...]}. 202 {run_key, status:'running'}. */
  async runSuite(repoId, suiteKey, opts = {}) {
    const res = await apiClient.create(`/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(suiteKey)}/run`, opts);
    return res && res.data ? res.data : null;
  },

  /** Poll/load one run: keep-waiting envelope, terminal failure, or the doc. */
  async getRun(repoId, suiteKey, runKey) {
    const res = await apiClient.read(
      `/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(suiteKey)}/runs/${encodeURIComponent(runKey)}`
    );
    return res && res.data ? res.data : null;
  },

  /** Delete ONE finished run + its explain docs (David 2026-10-24). A running
   * run is refused server-side (409 RUN_IN_FLIGHT — cancel it first); an
   * in-flight explain for the run is refused too (409 EXPLAIN_IN_FLIGHT). */
  async deleteRun(repoId, suiteKey, runKey) {
    const res = await apiClient.remove(
      `/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(suiteKey)}/runs/${encodeURIComponent(runKey)}`
    );
    return res && res.data ? res.data : null;
  },

  /** Re-score a FINISHED run with a different judge (David 2026-10-24). The
   * answers are reused verbatim — only the judge changes — and the result is
   * a NEW run that names its judge. body: {judge_config_key?, judge_model?,
   * metrics?}. 202 + poll. */
  async rescoreRun(repoId, suiteKey, runKey, payload = {}) {
    const res = await apiClient.create(
      `/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(suiteKey)}/runs/${encodeURIComponent(runKey)}/rescore`,
      payload
    );
    return res && res.data ? res.data : null;
  },

  /** Listing (kind: ragas_run | ragas_suite | all). */
  async listRuns(repoId, opts = {}) {
    const params = new URLSearchParams();
    if (opts.limit) params.set('limit', String(opts.limit));
    if (opts.kind) params.set('kind', opts.kind);
    const qs = params.toString();
    const res = await apiClient.read(`/okf/repos/${rid(repoId)}/ragas-testsuite/runs${qs ? '?' + qs : ''}`);
    const body = res && res.data;
    return body && Array.isArray(body.runs) ? body.runs : [];
  },

  /** The click-test for one entry (retrieval leg only). body: {id}. */
  async probeEntry(repoId, suiteKey, id) {
    const res = await apiClient.create(`/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(suiteKey)}/probe`, { id });
    return res && res.data ? res.data : null;
  },

  /** Explain failures (202+poll). body: {run_key?}. */
  async explainFailures(repoId, suiteKey, opts = {}) {
    const res = await apiClient.create(`/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(suiteKey)}/explain`, opts);
    return res && res.data ? res.data : null;
  },

  /** opts.silent: expected-miss lookups (the advisor auto-load — a run that
   *  was never explained 404s by design) skip the shared httpService error
   *  toast + console noise — the caller owns the outcome. The flag is an
   *  axios OPTION (third arg) — in the params slot it leaks onto the wire as
   *  ?silent=true and never reaches error.config (field report 2026-10-19). */
  async getExplain(repoId, suiteKey, runKey, opts = {}) {
    const res = await apiClient.read(
      `/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(suiteKey)}/explain/${encodeURIComponent(runKey)}`,
      {},
      opts.silent ? { silent: true } : undefined
    );
    return res && res.data ? res.data : null;
  },

  /** Suite xlsx download (his Test Dataset format) → Blob. */
  async exportSuite(repoId, suiteKey) {
    const res = await apiClient.read(
      `/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(suiteKey)}/export`,
      {},
      {
        responseType: 'arraybuffer'
      }
    );
    return res && res.data ? res.data : null;
  },

  /** Suite xlsx upload (his format) → the created suite doc. */
  async importSuite(repoId, arrayBuffer) {
    const res = await apiClient.create(`/okf/repos/${rid(repoId)}/ragas-testsuite/import`, arrayBuffer, {
      headers: { 'Content-Type': 'application/octet-stream' }
    });
    return res && res.data ? res.data : null;
  },

  /** The fill-in template download (the shared suite layout, #2322) → Blob. */
  async downloadTemplate(repoId) {
    const res = await apiClient.read(
      `/okf/repos/${rid(repoId)}/ragas-testsuite/template`,
      {},
      {
        responseType: 'arraybuffer'
      }
    );
    return res && res.data ? res.data : null;
  },

  /** Results xlsx download (his v2 vocabulary). body: {suite_key, run_keys[]}. */
  async exportResults(repoId, payload) {
    const res = await apiClient.create(
      `/okf/repos/${rid(repoId)}/ragas-testsuite/${sk(payload.suite_key)}/results-export`,
      payload,
      { responseType: 'arraybuffer' }
    );
    return res && res.data ? res.data : null;
  }
};

export default ragasService;
