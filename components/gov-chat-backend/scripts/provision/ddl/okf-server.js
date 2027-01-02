'use strict';

/**
 * The OKF server's ArangoDB schema (#2457): every collection and index its
 * modules used to ensure lazily at runtime (the boot ensure in
 * db/collections.js included). The migrate tier is their only creator now -
 * a runtime ensure needs DDL rights the serving credential does not hold
 * (measured on ArangoDB 3.12: database ro + collection rw is refused index
 * creation, and every create is refused).
 *
 * The definitions are transcribed from the source modules - this file runs
 * in the migrations image, which ships only the backend's scripts/, so it
 * cannot require okf-server's own. okf-server's __tests__ compare the
 * service-side constants with this list (a drift fails there, not at
 * deploy).
 */

const COLLECTIONS = [
  'okf_repositories',
  'okf_concepts_meta',
  'okf_audit_logs',
  'okf_sources',
  'okf_versions',
  'okf_bundle_manifest',
  'okf_system_config',
  'okf_pii_scan_runs',
  'okf_evaluation_contexts',
  'okf_head_tuning_ledger',
  'okf_async_jobs',
  'okf_conversion_arms'
];

/** collection -> [index definitions] (db/collections.js INDEXES + the
 * per-service lazy indexes, exact field lists). */
const INDEXES = {
  okf_head_tuning_ledger: [
    { type: 'persistent', fields: ['repo_id'] },
    { type: 'persistent', fields: ['applied_at'] }
  ],
  okf_repositories: [
    { type: 'persistent', fields: ['graph_name'], unique: true },
    { type: 'persistent', fields: ['domain'] },
    { type: 'persistent', fields: ['name', 'domain', 'deleted_at'], unique: true }
  ],
  okf_concepts_meta: [
    { type: 'persistent', fields: ['repo_id'] },
    { type: 'persistent', fields: ['repo_id', 'concept_id'], unique: true },
    { type: 'persistent', fields: ['concept_id'] },
    { type: 'persistent', fields: ['index_status', 'updated_at'] },
    { type: 'persistent', fields: ['repo_id', 'index_status', 'updated_at'] },
    // #3392: the fair claim's lost-ack adopt probe (worker_claimed_by.nonce).
    { type: 'persistent', fields: ['worker_claimed_by.nonce'], sparse: true }
  ],
  okf_versions: [
    { type: 'persistent', fields: ['repo_id'] },
    { type: 'persistent', fields: ['repo_id', 'bundle_version'], unique: true }
  ],
  okf_audit_logs: [
    { type: 'persistent', fields: ['ts'] },
    { type: 'persistent', fields: ['repo_id', 'ts'] }
  ],
  okf_sources: [{ type: 'persistent', fields: ['repo_id'], unique: true }],
  okf_bundle_manifest: [{ type: 'persistent', fields: ['domain'] }],
  okf_pii_scan_runs: [
    { type: 'persistent', fields: ['repo_id'] },
    { type: 'persistent', fields: ['created_at'] }
  ],
  okf_evaluation_contexts: [{ type: 'persistent', fields: ['name'] }],
  okf_async_jobs: [{ type: 'ttl', fields: ['expires_at'], expireAfter: 0, sparse: true }],
  okf_repo_frontmatter: [
    { type: 'persistent', fields: ['repo_id'] },
    { type: 'persistent', fields: ['repo_id', 'field'] }
  ],
  okf_model_configs: [{ type: 'persistent', fields: ['name'], unique: true }],
  okf_studio_drafts: [{ type: 'persistent', fields: ['updated_at'] }],
  okf_head_test_runs: [
    { type: 'persistent', fields: ['repo_id'] },
    { type: 'persistent', fields: ['created_at'] },
    { type: 'persistent', fields: ['repo_id', 'kind'] },
    { type: 'persistent', fields: ['kind', 'status'] }
  ]
};

/** EXTERNAL collections - owned by another service, indexed only when they
 * exist (the boot ensure's shape). */
const EXTERNAL_INDEXES = {
  files: [
    { type: 'persistent', fields: ['repo_id'] },
    { type: 'persistent', fields: ['okf_repo_id'] }
  ]
};

/** Collections the OKF services touch besides the control plane. */
const EXTRA_COLLECTIONS = [
  'okf_repo_frontmatter',
  'okf_repositories_frontmatter_summary',
  'okf_model_configs',
  'okf_studio_drafts',
  'okf_head_test_runs'
];

const shape = (i) => JSON.stringify({ type: i.type, fields: i.fields || [], unique: !!i.unique, sparse: !!i.sparse });

// The job-doc retention (#2832), transcribed from okf-server's
// services/job-registry.js — the migrations image cannot require it. The
// transcription is drift-guarded in okf-server's
// __tests__/db-collections-schema.test.js, like the collections and
// indexes above.
const JOB_DOC_TTL_SECONDS = 7 * 24 * 60 * 60;

async function ensure(db, name, indexes) {
  const col = db.collection(name);
  if (!(await col.exists())) await col.create();
  // The DEFINITION, not the fields: an older deployment may carry a
  // non-unique index on the same fields, and ensureIndex-by-name would keep
  // it (the first definition wins) and silently drop the uniqueness the
  // service relies on. A same-fields index with a different definition is
  // dropped first, then recreated.
  const existing = (await col.indexes()) || [];
  for (const idx of indexes || []) {
    const same = existing.find((i) => JSON.stringify(i.fields || []) === JSON.stringify(idx.fields || []));
    if (same && shape(same) === shape(idx)) continue;
    if (same && same.name) await col.dropIndex(same.name);
    await col.ensureIndex(idx);
  }
}

module.exports = {
  async up(db) {
    for (const name of [...COLLECTIONS, ...EXTRA_COLLECTIONS]) {
      await ensure(db, name, INDEXES[name]);
    }
    // #2898: the okf_async_jobs TTL index skips every doc whose
    // `expires_at` is missing (or non-numeric), so the corpus written
    // BEFORE the index existed — exactly the accumulated terminal docs and
    // dead replicas' stale 'running' docs #2832 targets — survives every
    // sweep forever. Stamp now + retention on each doc the index cannot
    // read: a doc a live replica still owns is re-stamped by its next
    // mirror write (every write stamps the field), and a dead one's doc
    // ages out with the rest.
    const jobs = db.collection('okf_async_jobs');
    if (await jobs.exists()) {
      await db.query(
        'FOR d IN okf_async_jobs FILTER !IS_NUMBER(d.expires_at) ' +
          'UPDATE d WITH { expires_at: @expires_at } IN okf_async_jobs',
        { expires_at: Math.floor(Date.now() / 1000) + JOB_DOC_TTL_SECONDS }
      );
    }
    // EXTERNAL collections: index-only when the owning service created them.
    // NEVER drop here: document-repository owns this collection and its
    // indexes - a same-fields index with a different definition is reported,
    // not rewritten under a serving service.
    for (const [name, idxs] of Object.entries(EXTERNAL_INDEXES)) {
      const col = db.collection(name);
      if (!(await col.exists())) continue;
      const existing = (await col.indexes()) || [];
      for (const idx of idxs) {
        if (existing.some((i) => shape(i) === shape(idx))) continue;
        const same = existing.find((i) => JSON.stringify(i.fields || []) === JSON.stringify(idx.fields || []));
        if (same) {
          // The collection is document-repository's: its schema is not ours to
          // rewrite, and the index is an optimization of okf-server's PII
          // discovery - a mismatch warns instead of failing the whole install.
          console.warn(
            `  WARNING: ${name} carries an index on ${(idx.fields || []).join(',')} with a different definition than okf-server expects ` +
              `(${JSON.stringify(same)} vs ${JSON.stringify(idx)}): document-repository owns it - fix its DDL, okf-server does not rewrite it`
          );
          continue;
        }
        await col.ensureIndex(idx);
      }
    }
  },
  COLLECTIONS,
  INDEXES,
  EXTRA_COLLECTIONS,
  EXTERNAL_INDEXES,
  JOB_DOC_TTL_SECONDS
};
