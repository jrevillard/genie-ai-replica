'use strict';

// The arangodb edge-store adapter (MR 4f of the hexagonal carry-over,
// #2711). Every query text and save shape moved VERBATIM from
// services/edge-service.js — including the backtick-quoted collection in
// the parser-key listing (the graph name interpolates into the FROM), the
// {overwriteMode: 'update'} partial merges, and the {overwrite: true} edge
// saves. Absence via the adapter-local twin (./absence.js — the C3 rule).

const { assertPort } = require('../../domain/port-check');
<<<<<<< HEAD
const { PORT_MEMBERS } = require('../../ports/edge-store');
const { repoDocOrNull } = require('./repo-doc');
=======
const { fetchDocOrNull } = require('./absence');
>>>>>>> origin/main

function createEdgeStore({ getDb }) {
  const store = {
    async fetchRepoDoc(repoId) {
<<<<<<< HEAD
      return repoDocOrNull(getDb, 'okf_repositories', repoId);
=======
      const db = await getDb();
      return fetchDocOrNull(db, 'okf_repositories', repoId);
>>>>>>> origin/main
    },

    async fetchAuthorRows(repoId) {
      const db = await getDb();
      return await (
        await db.query(
          'FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND IS_ARRAY(m.links) RETURN KEEP(m, ["concept_id", "links", "bundle_version"])',
          { rid: repoId }
        )
      ).all();
    },

    async fetchConceptIds(repoId) {
      const db = await getDb();
      return await (
        await db.query('FOR m IN okf_concepts_meta FILTER m.repo_id == @rid RETURN m.concept_id', { rid: repoId })
      ).all();
    },

    async fetchMetaRow(repoId, cid) {
      const db = await getDb();
      return await (
        await db.query(
          'FOR m IN okf_concepts_meta FILTER m.repo_id == @repo_id AND m.concept_id == @cid LIMIT 1 ' +
            'RETURN KEEP(m, ["concept_id", "title", "labels", "links", "bundle_version", "is_index"])',
          { repo_id: repoId, cid }
        )
      ).all();
    },

    async probeRepoConceptIds(repoId, candidates) {
      const db = await getDb();
      return await (
        await db.query(
          'FOR c IN @candidates FOR m IN okf_concepts_meta FILTER m.repo_id == @repo_id AND m.concept_id == c RETURN m.concept_id',
          { repo_id: repoId, candidates }
        )
      ).all();
    },

    async fetchParserEdgeKeys(graph, sourceEntity) {
      const db = await getDb();
      return await (
        await db.query(
          'FOR e IN `' + graph + "_LINKS_TO` FILTER e._from == @src AND e.source != 'author' RETURN e._key",
          { src: sourceEntity }
        )
      ).all();
    },

    async removeEdgeByKey(graph, key) {
      const db = await getDb();
      try {
        await db.collection(graph + '_LINKS_TO').remove(key);
      } catch {
        /* the legacy swallow — a removal race must not fail the write */
      }
    },

    async saveEntity(graph, doc) {
      const db = await getDb();
      return await db.collection(graph + '_ENTITY').save(doc, { overwriteMode: 'update' });
    },

    async saveAuthorEdge(graph, doc) {
      const db = await getDb();
      return await db.collection(graph + '_LINKS_TO').save(doc, { overwrite: true });
    },

    async fetchEdgeCreatedAt(graph, edgeKey) {
      const db = await getDb();
      try {
        return await db.collection(graph + '_LINKS_TO').document(edgeKey);
      } catch {
        return null; /* first write — the legacy swallow carried */
      }
    },

    async saveEdge(graph, doc) {
      const db = await getDb();
      return await db.collection(graph + '_LINKS_TO').save(doc, { overwrite: true });
    }
  };
<<<<<<< HEAD
  assertPort(store, 'edge-store', PORT_MEMBERS);
=======
  assertPort(store, 'edge-store', [
    'fetchRepoDoc',
    'fetchAuthorRows',
    'fetchConceptIds',
    'fetchMetaRow',
    'probeRepoConceptIds',
    'fetchParserEdgeKeys',
    'removeEdgeByKey',
    'saveEntity',
    'saveAuthorEdge',
    'fetchEdgeCreatedAt',
    'saveEdge'
  ]);
>>>>>>> origin/main
  return store;
}

module.exports = { createEdgeStore };
