'use strict';

// The arangodb version-store adapter (MR 4i of the hexagonal carry-over,
// #2711). Every query text moved VERBATIM from services/version-service.js —
// the fp:2 fingerprint read, the SORT/KEEP snapshot, the pii_resolutions
// join (client-side since-cutoff), the WS3 KEEP list. Absence via the
// adapter-local twin (./absence.js — the C3 rule); the unique-violation
// classification (the self-heal key) travels as Error{code:'STORE_CONFLICT'}.

const { assertPort } = require('../../domain/port-check');
<<<<<<< HEAD
const { PORT_MEMBERS } = require('../../ports/version-store');
const { isArangoNotFound, isArangoUniqueViolation } = require('./absence');
const { repoDocOrNull } = require('./repo-doc');
=======
const { isArangoNotFound, isArangoUniqueViolation, fetchDocOrNull } = require('./absence');
>>>>>>> origin/main

const VERSIONS = 'okf_versions';
const REPOS = 'okf_repositories';
const META = 'okf_concepts_meta';

function createVersionStore({ getDb }) {
  const store = {
    async fetchRepoDoc(repoId) {
<<<<<<< HEAD
      return repoDocOrNull(getDb, REPOS, repoId);
=======
      const db = await getDb();
      return fetchDocOrNull(db, REPOS, repoId);
>>>>>>> origin/main
    },

    async fetchCurrentFingerprintRows(repoId) {
      const db = await getDb();
      return await (
        await db.query(
          `FOR m IN ${META} FILTER m.repo_id == @repo_id
         RETURN { concept_id: m.concept_id, content_hash: m.content_hash, pii_state: m.pii_state, conformance_issues: m.conformance_issues, pii_hits_summary: m.pii_hits_summary }`,
          { repo_id: repoId }
        )
      ).all();
    },

    async fetchManifest(key) {
      const db = await getDb();
<<<<<<< HEAD
      try {
        return await db.collection(VERSIONS).document(key);
      } catch (err) {
        if (!isArangoNotFound(err)) throw err;
        return null;
      }
=======
      return fetchDocOrNull(db, VERSIONS, key);
>>>>>>> origin/main
    },

    async hasPendingBundles(repoId) {
      const db = await getDb();
      return await (
        await db.query(
          `FOR f IN files FILTER f.repo_id == @repo_id AND f.dataprep.status == 'Pending' LIMIT 1 RETURN 1`,
          { repo_id: repoId }
        )
      ).all();
    },

    async snapshotConcepts(repoId) {
      const db = await getDb();
      const cursor = await db.query(
        `FOR m IN ${META} FILTER m.repo_id == @repo_id SORT m.concept_id ASC ` +
          'RETURN KEEP(m, ["concept_id", "title", "content_hash", "index_status", "conformance_issues", "pii_state", "pii_hits_summary"])',
        { repo_id: repoId }
      );
      return cursor.all();
    },

    async collectLedgerRows(repoId) {
      const db = await getDb();
      return await (
        await db.query(
          `FOR m IN ${META} FILTER m.repo_id == @repo_id AND IS_ARRAY(m.pii_resolutions)
         FOR r IN m.pii_resolutions
           SORT r.at ASC
           RETURN { concept_id: m.concept_id, action: r.action, type: r.type,
                    where: r.where, before: r.before, after: r.after, at: r.at, actor: r.actor }`,
          { repo_id: repoId }
        )
      ).all();
    },

    async saveManifest(manifest) {
      const db = await getDb();
      try {
        return await db.collection(VERSIONS).save(manifest);
      } catch (err) {
        if (isArangoUniqueViolation(err)) {
          throw Object.assign(new Error('unique constraint violated'), { code: 'STORE_CONFLICT', cause: err });
        }
        throw err;
      }
    },

    async bumpRepoCounter(repoId, patch) {
      const db = await getDb();
      return await db.collection(REPOS).update(repoId, patch);
    },

    async listManifests(repoId) {
      const db = await getDb();
      const cursor = await db.query(
        // WS3 (David, 2026-09-25): include the per-version bundle tracking fields
        // (bundle_file_id, bundle_file_name, ingest_status, concepts_indexed,
        // concepts_failed) so the Versions menu can render a download link per
        // bundle and the ingest outcome (completed / partial-failed / failed).
        // Fields are nullable for legacy manifests minted before this commit.
        `FOR v IN ${VERSIONS} FILTER v.repo_id == @repo_id SORT v.bundle_version DESC ` +
          'RETURN KEEP(v, ["bundle_version", "okf_tag", "trigger", "source_ref", "curator", "minted_at", "concept_count", "bundle_file_id", "bundle_file_name", "bundle_stored_at", "ingest_status", "concepts_indexed", "concepts_failed", "settled_at"])',
        { repo_id: repoId }
      );
      return cursor.all();
    },

    async updateManifest(key, patch) {
      const db = await getDb();
      try {
        return await db.collection(VERSIONS).update(key, patch);
      } catch (err) {
        if (isArangoNotFound(err)) return { absent: true };
        throw err;
      }
    }
  };
<<<<<<< HEAD
  assertPort(store, 'version-store', PORT_MEMBERS);
=======
  assertPort(store, 'version-store', [
    'fetchRepoDoc',
    'fetchCurrentFingerprintRows',
    'fetchManifest',
    'hasPendingBundles',
    'snapshotConcepts',
    'collectLedgerRows',
    'saveManifest',
    'bumpRepoCounter',
    'listManifests',
    'updateManifest'
  ]);
>>>>>>> origin/main
  return store;
}

module.exports = { createVersionStore };
