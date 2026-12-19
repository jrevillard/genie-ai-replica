// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// ADAPTER — the audit sink over ArangoDB (MR 3b of the hexagonal
// carry-over, #2711). The AQL and the connection handling, verbatim from
// services/audit-service.js when the logic moved into the hexagon. The
// clamps live in the domain — this adapter trusts the port inputs.
//
// COLLECTION RENAME (David, 2026-08-31): 'okf_audit' → 'okf_audit_logs'.
// The old collection keeps existing legacy rows; all new writes land here.

const { assertPort } = require('../../domain/port-check');
const { PORT_MEMBERS } = require('../../ports/audit-store');

const COLLECTION = 'okf_audit_logs';

/**
 * @param {{getDb: () => Promise<object>}} deps — getDb resolves the SHARED
 *   db connection (the shim wires shared-lib/db-connection-service).
 */
function createAuditStore({ getDb }) {
  // Shared DB connection — cache the RESOLVED proxy (not the promise);
  // retries on failure.
  let _db = null;
  async function resolveDb() {
    if (_db) return _db;
    _db = await getDb();
    return _db;
  }

  async function append(row) {
    const db = await resolveDb();
    return db.collection(COLLECTION).save(row);
  }

  async function listByRepo({ repoId, limit }) {
    const db = await resolveDb();
    return (
      await db.query(
        'FOR l IN ' +
          COLLECTION +
          ' FILTER l.repo_id == @rid SORT l.ts DESC LIMIT @limit ' +
          'RETURN KEEP(l, ["ts", "actor", "actor_name", "action", "description", "details", "concept_id", "version", "trace_id"])',
        { rid: repoId, limit }
      )
    ).all();
  }

  async function listByAction({ action, limit }) {
    const db = await resolveDb();
    return (
      await db.query(
        'FOR l IN ' +
          COLLECTION +
          ' FILTER l.action == @act SORT l.ts DESC LIMIT @limit ' +
          'RETURN KEEP(l, ["ts", "actor", "actor_name", "action", "description", "details"])',
        { act: action, limit }
      )
    ).all();
  }

  const port = { append, listByRepo, listByAction };
  assertPort(port, 'audit-store', PORT_MEMBERS);
  return port;
}

module.exports = { createAuditStore, COLLECTION };
