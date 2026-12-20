'use strict';

// The ArangoDB adapter for the lifecycle store port (wave W-A177, #3009).
// { getDb } injected; the AQL texts carried VERBATIM from
// src/domain/lifecycle/service.js.

const { PORT_MEMBERS } = require('../../ports/lifecycle-store');
const { assertPort } = require('../../domain/port-check');
const { fetchDocOrNull } = require('./absence');

const REPOS = 'okf_repositories';
const META = 'okf_concepts_meta';

function createLifecycleStore({ getDb }) {
  const store = {
    fetchRepo: async (repoId) => {
      const db = await getDb();
      return fetchDocOrNull(db, REPOS, repoId);
    },
    claimSettleLease: async (repoId, leaseMs) => {
      const db = await getDb();
      const claim = await (
        await db.query(
          'FOR r IN okf_repositories ' +
            'FILTER r._key == @rid AND r.rag_drain_active == true ' +
            'AND (r.settle_claimed_at == null OR DATE_TIMESTAMP(r.settle_claimed_at) < DATE_NOW() - @leaseMs) ' +
            'UPDATE r WITH { settle_claimed_at: DATE_ISO8601(DATE_NOW()) } IN okf_repositories RETURN 1',
          { rid: repoId, leaseMs }
        )
      ).all();
      return claim.length === 1;
    },
    releaseSettleLease: async (repoId) => {
      const db = await getDb();
      return db.collection(REPOS).update(repoId, { settle_claimed_at: null });
    },
    patchRepo: async (repoId, patch) => {
      const db = await getDb();
      return db.collection(REPOS).update(repoId, patch);
    },
    countConcepts: async (repoId) => {
      const db = await getDb();
      return (
        await (
          await db.query(`FOR m IN ${META} FILTER m.repo_id == @repo_id COLLECT WITH COUNT INTO c RETURN c`, {
            repo_id: repoId
          })
        ).all()
      )[0];
    },
    repoBundles: async (repoId) => {
      const db = await getDb();
      const existingBundles = await (
        await db.query('FOR r IN okf_repositories FILTER r._key == @rid RETURN r.bundles', { rid: repoId })
      ).all();
      return (existingBundles && existingBundles[0]) || [];
    },
    repoFrontmatter: async (repoId) => {
      const db = await getDb();
      const repoRow = await (
        await db.query('FOR r IN okf_repositories FILTER r._key == @rid RETURN r.frontmatter', {
          rid: repoId
        })
      ).all();
      return (repoRow && repoRow[0]) || null;
    },
    failedConceptRows: async (repoId) => {
      const db = await getDb();
      return (
        await db.query(
          "FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND m.index_status == 'failed' " +
            "RETURN {concept_id: m.concept_id, error: LEFT(m.last_error || '', 300)}",
          { rid: repoId }
        )
      ).all();
    }
  };
  assertPort(store, 'lifecycle-store', PORT_MEMBERS);
  return store;
}

module.exports = { createLifecycleStore };
