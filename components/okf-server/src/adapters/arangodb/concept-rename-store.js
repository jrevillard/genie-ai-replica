'use strict';

// The arangodb concept-rename-store adapter (MR 4b of the hexagonal
// carry-over, #2711). Every AQL text + bindVars moved VERBATIM from
// services/concept-rename-service.js — including the deliberate omissions
// (updated_at is NEVER in the moveRow SET: it is the drain FIFO order key,
// and a rename must not bump the row to the claim head) and the guards
// (the ingestion_log shared-id probe). Collection names are adapter
// vocabulary: the domain passes the graph name; the adapter composes the
// _SOURCE/_ENTITY/_LINKS_TO suffixed collections.

const { assertPort } = require('../../domain/port-check');
<<<<<<< HEAD
const { PORT_MEMBERS } = require('../../ports/concept-rename-store');
=======
>>>>>>> origin/main

function createConceptRenameStore({ getDb }) {
  const store = {
    async fetchRow(repoId, conceptId) {
      const db = await getDb();
      const rows = await (
        await db.query({
          query: 'FOR m IN okf_concepts_meta FILTER m.repo_id == @repo_id AND m.concept_id == @cid RETURN m',
          bindVars: { repo_id: repoId, cid: conceptId }
        })
      ).all();
      return rows[0] || null;
    },

    async countCollisions(repoId, candidateId) {
      const db = await getDb();
      const collisions = await (
        await db.query({
          query:
            'FOR m IN okf_concepts_meta FILTER m.repo_id == @repo_id AND m.concept_id == @cid COLLECT cnt = COUNT() RETURN cnt',
          bindVars: { repo_id: repoId, cid: candidateId }
        })
      ).all();
      return Number(collisions[0] || 0);
    },

    // ── 2. THE META ROW (the commit point) ────────────────────────────
    // updated_at is deliberately NOT in the SET: it is the drain FIFO
    // order key and a rename must not reorder the queue.
    async moveRow(key, newId, newPath) {
      const db = await getDb();
      await db.query({
        query:
          'FOR m IN okf_concepts_meta FILTER m._key == @key UPDATE m WITH { concept_id: @new_id, path: @new_path } IN okf_concepts_meta',
        bindVars: { key, new_id: newId, new_path: newPath }
      });
    },

    // ── 3. reverse links follow ───────────────────────────────────────
    async followReverseLinks(repoId, oldId, newId) {
      const db = await getDb();
      const r = await db.query({
        query:
          'FOR m IN okf_concepts_meta FILTER m.repo_id == @repo_id AND m.concept_id != @new_id ' +
          'FILTER m.links != null AND LENGTH(FOR l IN m.links FILTER l.to_concept_id == @old RETURN 1) > 0 ' +
<<<<<<< HEAD
          'UPDATE m WITH { links: (FOR l IN m.links RETURN { to_concept_id: (l.to_concept_id == @old ? @new_id : l.to_concept_id), label: l.label }) } ' +
=======
          'UPDATE m WITH { links: (FOR l IN m.links RETURN (l.to_concept_id == @old ? MERGE(l, { to_concept_id: @new_id }) : l)) } ' +
>>>>>>> origin/main
          'IN okf_concepts_meta RETURN m._key',
        bindVars: { repo_id: repoId, new_id: newId, old: oldId }
      });
      return ((await r.all()) || []).length;
    },

    // ── 4. graph content (best-effort) ────────────────────────────────
    // SOURCE chunks: the content-only contract keys file_id on the id.
    async findChunkIds(graphName, oldId) {
      const db = await getDb();
      return await (
        await db.query({
          query: 'FOR doc IN @@col FILTER doc.file_id == @old OR doc.metadata.file_id == @old RETURN doc._id',
          bindVars: { '@col': graphName + '_SOURCE', old: oldId }
        })
      ).all();
    },

    async moveChunks(graphName, chunkIds, newId) {
      const db = await getDb();
      await db.query({
        query:
          'FOR doc IN @@col FILTER doc._id IN @ids UPDATE doc WITH { file_id: @new, metadata: MERGE(doc.metadata || {}, { file_id: @new }) } IN @@col',
        bindVars: { '@col': graphName + '_SOURCE', ids: chunkIds, new: newId }
      });
    },

    // ENTITY vertex: safeKey hashes the id — re-key means insert under
    // the new key, re-wire the touching edges, remove the old vertex.
    async findVertex(graphName, vertexId) {
      const db = await getDb();
      return await (
        await db.query({
          query: 'FOR v IN @@col FILTER v._id == @vid RETURN v',
          bindVars: { '@col': graphName + '_ENTITY', vid: vertexId }
        })
      ).all();
    },

    async rewireLinksToEdges(graphName, oldVertexId, newVertexId) {
      const db = await getDb();
      await db.query({
        query:
          'FOR e IN @@col FILTER e._from == @vid || e._to == @vid ' +
          'UPDATE e WITH { _from: (e._from == @vid ? @nvid : e._from), _to: (e._to == @vid ? @nvid : e._to) } IN @@col',
        bindVars: { '@col': graphName + '_LINKS_TO', vid: oldVertexId, nvid: newVertexId }
      });
    },

    async insertEntity(graphName, doc) {
      const db = await getDb();
      await db.query({
        query: 'INSERT @doc IN @@col',
        bindVars: { '@col': graphName + '_ENTITY', doc }
      });
    },

    async removeEntity(graphName, vertexKey) {
      const db = await getDb();
      await db.query({
        query: 'REMOVE @key IN @@col',
        bindVars: { '@col': graphName + '_ENTITY', key: vertexKey }
      });
    },

    // ── 5. ingestion_log follow (shared-id guarded) ───────────────────
    async followIngestionLog(repoId, oldId, newId) {
      const db = await getDb();
      const r = await db.query({
        query:
          'LET shared = LENGTH(FOR m IN okf_concepts_meta FILTER m.repo_id != @repo_id AND m.concept_id == @old RETURN 1) ' +
          'FILTER shared == 0 ' +
          'FOR log IN ingestion_log FILTER log.file_id == @old ' +
          'UPDATE log WITH { file_id: @new } IN ingestion_log RETURN OLD.file_id',
        bindVars: { repo_id: repoId, old: oldId, new: newId }
      });
      return ((await r.all()) || []).length;
    }
  };
<<<<<<< HEAD
  assertPort(store, 'concept-rename-store', PORT_MEMBERS);
=======
  assertPort(store, 'concept-rename-store', [
    'fetchRow',
    'countCollisions',
    'moveRow',
    'followReverseLinks',
    'findChunkIds',
    'moveChunks',
    'findVertex',
    'rewireLinksToEdges',
    'insertEntity',
    'removeEntity',
    'followIngestionLog'
  ]);
>>>>>>> origin/main
  return store;
}

module.exports = { createConceptRenameStore };
