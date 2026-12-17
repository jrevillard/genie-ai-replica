// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// DOMAIN — the audit service (MR 3b of the hexagonal carry-over, #2711):
// Append-only audit writer for the okf_audit_logs collection (David,
// 2026-08-31: "every state transition and every modification must be tracked
// and auditable" — each row carries the user, date/time, action and a
// human-readable description; linked to okf_repositories by repo_id).
// Best-effort: a storage failure is logged and never fails the main operation.
//
// The factory owns the policy (the best-effort catch, the trace_id/ts
// wiring, the limit clamps, the spans); the storage lives behind the
// audit-store port, the effects are injected: logger, withSpan, clock (the
// shim wires a plain Date — toISOString() is byte-identical to the legacy
// luxon UTC ISO spelling) and readTraceId (the shim wires the active OTel
// span context).
//
// Capped reads: a repository/action log is a recent-history view, not a
// forensic export.

const { assertPort } = require('../port-check');
const { PORT_MEMBERS } = require('../../ports/audit-store');

/**
 * @param {{
 *   store: import('../ports/audit-store').AuditStoreAppend & import('../ports/audit-store').AuditStoreListByRepo & import('../ports/audit-store').AuditStoreListByAction,
 *   logger: {info: Function, error: Function, warn: Function, debug: Function},
 *   withSpan: (name: string, fn: (span: {setAttribute: Function}) => Promise<any>) => Promise<any>,
 *   clock: () => Date,
 *   readTraceId: () => string | null
 * }} deps
 */
function createAuditService(deps) {
  const { store, logger, withSpan, clock, readTraceId } = deps;
  assertPort(store, 'audit-store', PORT_MEMBERS);

  /**
   * Append an audit row. Traced + logged + best-effort.
   * @param {object} entry
   * @param {string} entry.actor        - sub of the acting principal
   * @param {string} [entry.actor_name] - display name (Keycloak name / preferred_username)
   * @param {string} entry.action       - e.g. 'repo.create' | 'repo.publish' | 'concept.patch'
   * @param {string} entry.repo_id      - link to okf_repositories
   * @param {string} [entry.concept_id]
   * @param {string} [entry.version]
   * @param {string} [entry.description] - human-readable description of the action/change
   * @param {object} [entry.details]    - structured action details (totals, ids, diffs)
   * @param {string} [entry.source_ip]
   */
  async function writeAudit({
    actor,
    actor_name = null,
    action,
    repo_id,
    concept_id = null,
    version = null,
    description = null,
    details = null,
    source_ip = null
  }) {
    return withSpan('okf.audit.write', async (span) => {
      span.setAttribute('okf.action', action);
      span.setAttribute('okf.repo_id', repo_id);
      try {
        const trace_id = readTraceId();
        const ts = clock().toISOString();
        await store.append({
          actor,
          actor_name,
          action,
          repo_id,
          concept_id,
          version,
          description,
          details,
          ts,
          source_ip,
          trace_id
        });
        logger.info('OKF audit row written', { action, repo_id, actor, description });
        return { action, repo_id, ts };
      } catch (err) {
        // Audit is best-effort: a storage failure must NOT fail the main operation.
        logger.error('OKF audit write failed (non-fatal)', { action, repo_id, actor, error: err.message });
        return null;
      }
    });
  }

  /**
   * Newest-first audit rows for ONE repository (the Studio editor's Logs
   * viewer). Capped (200 default, 500 max) — a repository log is a recent-
   * history view, not a forensic export.
   * @returns {Promise<Array<{ts, actor, actor_name, action, description, details, concept_id?}>>}
   */
  async function listRepoLogs(repo_id, { limit = 200 } = {}) {
    return withSpan('okf.audit.list', async (span) => {
      span.setAttribute('okf.repo_id', repo_id);
      const capped = Math.max(1, Math.min(500, Number(limit) || 200));
      return store.listByRepo({ repoId: repo_id, limit: capped });
    });
  }

  /**
   * Newest-first audit rows for ONE ACTION (Story 10.7, #995 — the retrieval
   * config's governance trail). The config's rows live under the '_system'
   * pseudo-repo, where unrelated system actions share the same repo_id — so
   * the filter is by ACTION, not by repo. Same projection and cap discipline
   * as listRepoLogs (a recent-history view, not a forensic export).
   * @returns {Promise<Array<{ts, actor, actor_name, action, description, details}>>}
   */
  async function listAuditLogsByAction(action, { limit = 50 } = {}) {
    return withSpan('okf.audit.listByAction', async (span) => {
      span.setAttribute('okf.audit.action', action);
      // The limit arrives as a QUERY STRING (req.query.limit), so it is
      // floored to an integer before it becomes an AQL LIMIT — a float
      // ("2.5") is rejected by the database, and a non-numeric string must
      // fall back to the default rather than reach the query as NaN.
      const capped = Math.max(1, Math.min(200, Math.floor(Number(limit)) || 50));
      return store.listByAction({ action, limit: capped });
    });
  }

  return { writeAudit, listRepoLogs, listAuditLogsByAction };
}

module.exports = { createAuditService };
