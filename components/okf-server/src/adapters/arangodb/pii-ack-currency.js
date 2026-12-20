// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2431 — the PII ack-currency rule, server-side. Deliberately its OWN module:
// lifecycle consumes it at module load, and pulling it from pii-service would
// drag the sidecar HTTP client (and the whole config surface) into every
// consumer — suites that jest.mock('../src/host/config') without piiService would fail
// at load (measured: producer-documents, ingest-worker). Db + logger only.
//
// Mirrors piiReview.js isAckCurrent exactly: the ack must cover the CURRENT
// hit count AND postdate the scan that produced it; both stamps parse as
// instants (never string order — round 16, #80121) and anything unparseable
// fails CLOSED. The publish derivation consumes this — a stale ack keeps
// blocking even though the repo doc carries one.

const dbService = require('../../../shared-lib/db-connection-service');

// The connection is the shared singleton's (it caches); a local memo would
// be a no-op that reads like it does something.
const getDb = () => dbService.getConnection('default');

/** The repo's current pii_state='hit' row count (the same COLLECT the
 * acknowledge endpoint reports). */
async function countRepoPiiHits(repo_id) {
  const db = await getDb();
  const rows = await (
    await db.query(
      'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.pii_state == "hit" COLLECT WITH COUNT INTO c RETURN c',
      { r: repo_id }
    )
  ).all();
  return rows[0] || 0;
}

function toEpochMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

function isRepoPiiAckCurrent(ack, hitCount, scannedAt) {
  if (!ack || typeof ack !== 'object') return false;
  const flagged = Number(ack.flagged_concepts);
  if (!Number.isFinite(flagged)) return false;
  if (flagged !== Number(hitCount)) return false;
  if (scannedAt && ack.at) {
    const ackMs = toEpochMs(ack.at);
    const scanMs = toEpochMs(scannedAt);
    if (ackMs === null || scanMs === null) return false;
    if (ackMs < scanMs) return false;
  }
  return true;
}

/** The publish derivation's seam (#2431): the repo doc in, the gate boolean
 * out. Lifecycle consumes THIS — never a bare `!!repo.pii_ack` — so a stale
 * ack keeps blocking and the screen verdict and the gate can never drift. */
async function isRepoPiiAckCurrentForRepo(repo) {
  if (!repo) return false;
  const hits = await countRepoPiiHits(repo.repo_id || repo._key);
  return isRepoPiiAckCurrent(repo.pii_ack, hits, repo.pii_scanned_at);
}

module.exports = { countRepoPiiHits, toEpochMs, isRepoPiiAckCurrent, isRepoPiiAckCurrentForRepo };
