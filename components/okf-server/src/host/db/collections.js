// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The OKF control-plane schema's definitions, in the same ArangoDB database as
// the graphs (ADR-okf-018) — created by the migrate tier, DEMANDED at boot by
// assertSchema (#2457: the serving credential holds no DDL rights).

<<<<<<< HEAD:components/okf-server/db/collections.js
const dbService = require('../shared-lib/db-connection-service');
=======
const dbService = require('../../../shared-lib/db-connection-service');
const { logger } = require('../../../shared-lib/logger');
const { withSpan } = require('../../../shared-lib/tracing');
>>>>>>> origin/main:components/okf-server/src/host/db/collections.js

// repo_id IS the document _key (natural uniqueness) — no separate repo_id index.
// okf_bundle_manifest (Story B+C): the settled bundle's self-description —
// the multi-domain discovery index (tier 1 of the retrieval fan-out). Written
// by the internal controller's settle path; read by discovery + the manifest
// endpoint. _key = repo_id (one manifest per repo, overwrite on re-settle).
const COLLECTIONS = [
  'okf_repositories',
  'okf_concepts_meta',
  'okf_audit_logs',
  'okf_sources',
  'okf_versions',
  'okf_bundle_manifest',
  // Story 1.7 (ADR-okf-039 D3): runtime governance config. Tiny keyed docs
  // (_key='retrieval' today) — never per-repo, so no indexes beyond _key.
  'okf_system_config',
  // Async repo-wide PII concept rescans (202 + poll, pii-service
  // beginRepoConceptScan). One placeholder doc per run; the doc's status
  // ('running' | 'complete' | 'failed') IS the poll's answer.
  'okf_pii_scan_runs',
  // #2061 phase 2 (E-1): the Evaluation Contexts — named, versioned,
  // snapshot-resolved authorization principals. One doc per context; the
  // resolved graph set is a SNAPSHOT (the authority's answer, frozen), never
  // a hand-listed set.
  'okf_evaluation_contexts',
  // #2335 WI-4a: the head-tuning ledger — append-only applied-edit rows.
  // One row per field change; queried by repo (the Lab's drawer) and by
  // applied_at (the bulk TSV export's since cursor).
  'okf_head_tuning_ledger',
  // #2481: the detached Studio jobs' state (suggest tags, dedup analysis,
  // bulk PII) — one doc per job, _key = job_id, read by any replica's poll.
  'okf_async_jobs',
  // #2525: the ARMED conversion strands — one doc per repository (_key =
  // repo_id), written when a conversion's terminal record could not be
  // written. The doc is the cross-replica truth: any replica's sweep closes
  // the strand it names (an in-process arm died with the pod that raised it).
  'okf_conversion_arms'
];

const INDEXES = {
  // #2335 WI-4a: the ledger's two read shapes.
  okf_head_tuning_ledger: [
    { type: 'persistent', fields: ['repo_id'] },
    { type: 'persistent', fields: ['applied_at'] }
  ],
  okf_repositories: [
    { type: 'persistent', fields: ['graph_name'], unique: true },
    { type: 'persistent', fields: ['domain'] },
    // DB-ENFORCED uniqueness on (name, domain) for LIVE repos. Live docs share
    // deleted_at=null → collide; a soft-deleted tombstone has a unique deleted_at
    // timestamp → re-create of the same (name, domain) is allowed.
    { type: 'persistent', fields: ['name', 'domain', 'deleted_at'], unique: true }
  ],
  okf_concepts_meta: [
    { type: 'persistent', fields: ['repo_id'] },
    { type: 'persistent', fields: ['repo_id', 'concept_id'], unique: true },
    // Bare concept_id — backs getConceptMetaFromAnyRepo (the dataprep
    // completion callback without a repo_id hint); without it that lookup
    // full-scans the collection.
    { type: 'persistent', fields: ['concept_id'] },
    // Fair-claim scans (spec #1020 §5.2): global FIFO head + per-repo
    // candidate/repo-selection passes; also speeds countByIndexStatus
    // (settle / refresh / callback paths).
    { type: 'persistent', fields: ['index_status', 'updated_at'] },
    { type: 'persistent', fields: ['repo_id', 'index_status', 'updated_at'] }
  ],
  // Story 2.9.7 (ADR-031): the immutable version manifests. INSERT-only; the
  // [repo_id, bundle_version] unique index doubles as the concurrent-mint race
  // guard (a racing mint hits it and retries with the re-read counter).
  okf_versions: [
    { type: 'persistent', fields: ['repo_id'] },
    { type: 'persistent', fields: ['repo_id', 'bundle_version'], unique: true }
  ],
  okf_audit_logs: [
    { type: 'persistent', fields: ['ts'] },
    { type: 'persistent', fields: ['repo_id', 'ts'] }
  ],
  okf_sources: [{ type: 'persistent', fields: ['repo_id'], unique: true }],
  // Story B+C: discovery scans every manifest — index the domain for the
  // domain-filtered fan-out path.
  okf_bundle_manifest: [{ type: 'persistent', fields: ['domain'] }],
  // PII rescan runs: the poll reads by _key (the scan_key); these two serve
  // the per-repo history listing and the boot sweep over interrupted runs.
  okf_pii_scan_runs: [
    { type: 'persistent', fields: ['repo_id'] },
    { type: 'persistent', fields: ['created_at'] }
  ],
  // E-1's catalogue: the name is the operator-facing key (not unique — two
  // contexts may share a name across tenants), so the index is non-unique.
  okf_evaluation_contexts: [{ type: 'persistent', fields: ['name'] }],
  // #2832: the job docs expire — every mirror write stamps a numeric
  // unix-seconds `expires_at` (services/job-registry.js JOB_DOC_TTL_SECONDS
  // past the write), and this TTL index (expireAfter 0 = expire AT the
  // stamp) is what deletes the docs nobody polls anymore.
  okf_async_jobs: [{ type: 'ttl', fields: ['expires_at'], expireAfter: 0 }]
};

// EXTERNAL collections (David, 2026-09-09: "create the required indexes and
// ensure them on startup") — owned by OTHER services, so index-only: this
// bootstrap must NEVER create them. `files` is queried by okf-server on hot
// paths (the mint Pending-zip gate and the ingest worker filter by repo_id
// on every poll); without the index those full-scan the files collection.
// Collections the OKF services touch besides the control plane (the
// migrate tier creates them too - scripts/provision/ddl/okf-server.js).
const EXTRA_COLLECTIONS = [
  'okf_repo_frontmatter',
  'okf_repositories_frontmatter_summary',
  'okf_model_configs',
  'okf_studio_drafts',
  'okf_head_test_runs'
];

const EXTERNAL_INDEXES = {
  // okf_repo_id: the stamp producer-service writes on SOURCE documents. PII
  // discovery unions it with repo_id (services/pii-service.js discoverRepoFiles)
  // — without this index that leg of the union full-scans `files`.
  files: [
    { type: 'persistent', fields: ['repo_id'] },
    { type: 'persistent', fields: ['okf_repo_id'] }
  ]
};

// Shared DB connection — cache the RESOLVED proxy (not the promise). On failure
// _db stays null, so the next call retries (a transient boot-time outage does NOT
// permanently wedge the service).
let _db = null;
async function getDb() {
  if (_db) return _db;
  _db = await dbService.getConnection('default');
  return _db;
}

/**
 * Demand the control-plane schema this service needs, and fail with it
 * NAMED when it is not there (the memory store's require_provisioned
 * pattern). The migrate tier creates the collections and their indexes
 * (scripts/provision/ddl/okf-server.js) - a runtime ensure would need DDL
 * rights the serving ArangoDB credential does not hold (#2457).
 *
 * Checked at boot, never per request: the schema is static for the
 * process life. A missing collection is a MISPROVISIONED deployment, and
 * the boot must say so by name instead of half-working.
 * @returns {Promise<string[]>} the demanded collection names
 */
async function assertSchema() {
  const db = await getDb();
  const existing = new Set((await db.listCollections()).map((c) => c.name));
  const missing = [...COLLECTIONS, ...EXTRA_COLLECTIONS].filter((name) => !existing.has(name));
  if (missing.length) {
    throw new Error(
      `the OKF schema is not provisioned (missing: ${missing.join(', ')}): ` +
        "the deployment's migrate tier provisions it (ADR-018 T15) - run the migrations for this deployment before starting okf-server"
    );
  }
  // The control-plane indexes are demanded too: a collection that exists
  // without its index boots green and degrades to full scans - exactly the
  // silent class the removed lazy ensures existed for.
  // The DEFINITION, not the fields (the DDL's own comparison): a non-unique
  // index where the service relies on uniqueness boots green and silently
  // loses the guarantee.
  const shape = (i) => JSON.stringify({ type: i.type, fields: i.fields || [], unique: !!i.unique, sparse: !!i.sparse });
  for (const [name, idxs] of Object.entries(INDEXES)) {
    const have = new Set(((await db.collection(name).indexes()) || []).map(shape));
    for (const idx of idxs) {
      if (!have.has(shape(idx))) {
        throw new Error(
          `the OKF schema is not provisioned: index ${name}(${idx.fields.join(',')}) is missing - ` +
            "the deployment's migrate tier creates it (ADR-018 T15)"
        );
      }
    }
  }
  // EXTERNAL collections are indexed, not owned: index them only when the
  // owning service has created them.
  for (const [name, idxs] of Object.entries(EXTERNAL_INDEXES)) {
    const col = db.collection(name);
    if (!(await col.exists())) continue;
    const have = new Set((await col.indexes()).map((i) => (i.fields || []).join(',')));
    for (const idx of idxs) {
      if (!have.has(idx.fields.join(','))) {
        throw new Error(
          `the OKF schema is not provisioned: index ${name}(${idx.fields.join(',')}) is missing - ` +
            "the deployment's migrate tier creates it (ADR-018 T15)"
        );
      }
    }
  }
  return [...COLLECTIONS, ...EXTRA_COLLECTIONS];
}

module.exports = { assertSchema, COLLECTIONS, EXTRA_COLLECTIONS, INDEXES, EXTERNAL_INDEXES };
