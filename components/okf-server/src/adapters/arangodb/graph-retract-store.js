'use strict';

// The arangodb graph-retract-store adapter (MR 4c of the hexagonal
// carry-over, #2711). Every query, route shape and error classification
// moved VERBATIM from services/graph-retract-service.js — including the aql
// template literals (semantically identical: AQL is whitespace-insensitive
// and the binds are positional, so the reflowed templates answer the same
// query — the route strings and error classification are byte-verbatim) and
// the 2026-11-22 lessons (listGraphs is the droppable-names route; the old
// unbound-@@collections AQL sweep never ran).

const { aql } = require('arangojs');
const { assertPort } = require('../../domain/port-check');
const { isArangoNotFound } = require('./absence');

function createGraphRetractStore({ getDb }) {
  const store = {
    async fetchRepoDoc(repoId) {
      const db = await getDb();
      try {
        return await db.collection('okf_repositories').document(repoId);
      } catch (err) {
        if (!isArangoNotFound(err)) throw err;
        return null;
      }
    },

    async listGraphs() {
      const db = await getDb();
      return (await db.listGraphs()) || [];
    },

    // CASCADE DROP (dropCollections=true — same ArangoDB hard rule as the
    // delete cascade: the definition goes first, errorNum 1942 otherwise).
    async dropGraphCascade(graph) {
      const db = await getDb();
      try {
        await db.route('_api/gharial/' + encodeURIComponent(graph) + '?dropCollections=true').delete();
        return true;
      } catch (err) {
        if (!isArangoNotFound(err)) throw err;
        return false;
      }
    },

    async dropCollection(name) {
      const db = await getDb();
      try {
        await db.collection(name).drop();
        return true;
      } catch (err) {
        if (!isArangoNotFound(err)) throw err;
        return false;
      }
    },

    // 3. The repo's concept meta rows died with the graph — remove them.
    async removeMetaByRepo(repoId) {
      const db = await getDb();
      const removed = await (
        await db.query(
          aql`FOR m IN okf_concepts_meta FILTER m.repo_id == ${repoId}
          REMOVE m IN okf_concepts_meta RETURN OLD`
        )
      ).all();
      return removed.length;
    },

    // 4. Dangling files docs (they point at the dropped graph) — remove them.
    async removeFilesByRepo(repoId) {
      const db = await getDb();
      const removed = await (
        await db.query(
          aql`FOR f IN files FILTER f.repo_id == ${repoId}
          REMOVE f IN files RETURN OLD`
        )
      ).all();
      return removed.length;
    },

    // 5. The repo's version manifests (Story 2.9.7): a deleted repository's
    // manifests are repo-scoped data — they go with the teardown (retention of
    // LIVE repos' superseded versions is 4.6's concern, not this path).
    async removeVersionsByRepo(repoId) {
      const db = await getDb();
      const removed = await (
        await db.query(
          aql`FOR v IN okf_versions FILTER v.repo_id == ${repoId}
          REMOVE v IN okf_versions RETURN OLD`
        )
      ).all();
      return removed.length;
    },

    // 6. The repo's bundle manifest (B+C+E, 2026-08-24): the okf_bundle_manifest
    // doc is repo-scoped (_key = repo_id) — it goes with the teardown. Without
    // this purge a deleted repo's manifest lingers in discoverRepos and crowds
    // the k-clamped candidate slice (live-caught 2026-08-25: stale manifests
    // from crashed smoke runs displaced the live repos).
    async removeBundleManifestByKey(repoId) {
      const db = await getDb();
      const removed = await (
        await db.query(
          aql`FOR d IN okf_bundle_manifest FILTER d._key == ${repoId}
          REMOVE d IN okf_bundle_manifest RETURN OLD`
        )
      ).all();
      return removed.length;
    }
  };
  assertPort(store, 'graph-retract-store', [
    'fetchRepoDoc',
    'listGraphs',
    'dropGraphCascade',
    'dropCollection',
    'removeMetaByRepo',
    'removeFilesByRepo',
    'removeVersionsByRepo',
    'removeBundleManifestByKey'
  ]);
  return store;
}

module.exports = { createGraphRetractStore };
