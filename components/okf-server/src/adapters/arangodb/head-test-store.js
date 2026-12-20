'use strict';

// The ArangoDB adapter for the head-test store port (wave W-A177, #3009).
// { getDb } injected; the AQL texts carried VERBATIM from
// src/domain/head-test/service.js.

const { PORT_MEMBERS } = require('../../ports/head-test-store');
const { assertPort } = require('../../domain/port-check');

function createHeadTestStore({ getDb }) {
  const store = {
    probeGraphScores: async (graphName, queryVec, k) => {
      const db = await getDb();
      const aql =
        'FOR doc IN `' +
        graphName +
        '_SOURCE` ' +
        'LET s = APPROX_NEAR_COSINE(doc.embedding, @emb) ' +
        'SORT s DESC LIMIT @k RETURN s';
      const cursor = await db.query(aql, { emb: queryVec, k });
      const rows = await cursor.all();
      return rows.map((r) => (typeof r === 'number' ? r : Number(r)) || 0);
    },
    siblingRows: async (underTestId, repoIds) => {
      const db = await getDb();
      const scoped = Array.isArray(repoIds) ? repoIds : null;
      const aql =
        'FOR r IN okf_repositories FILTER r._key != @me FILTER r.head != null ' +
        (scoped ? 'FILTER r._key IN @ids ' : '') +
        'SORT r.name RETURN KEEP(r, ["_key", "name", "lifecycle_state", "ingested_at", "ingested_graph_name", "version"])';
      const cursor = await db.query(aql, scoped ? { me: underTestId, ids: scoped } : { me: underTestId });
      return cursor.all();
    },
    siblingHeads: async (ids) => {
      const db = await getDb();
      const cursor = await db.query(
        'FOR r IN okf_repositories FILTER r._key IN @ids RETURN {_key: r._key, head: r.head}',
        { ids }
      );
      return cursor.all();
    },
    latestRun: async (repoId) => {
      const db = await getDb();
      const cursor = await db.query(
        'FOR d IN okf_head_test_runs FILTER d.repo_id == @rid AND d.kind == "run" ' +
          'SORT d.created_at DESC LIMIT 1 RETURN d',
        { rid: repoId }
      );
      const runs = await cursor.all();
      return runs[0] || null;
    }
  };
  assertPort(store, 'head-test-store', PORT_MEMBERS);
  return store;
}

module.exports = { createHeadTestStore };
