'use strict';

// The arangodb concept-dedup-store adapter (MR 4d of the hexagonal
// carry-over, #2711). Both query texts + bindVars moved VERBATIM from
// services/concept-dedup-service.js — INCLUDING the two-argument
// db.query(text, bindVars) call shape (not the {query, bindVars} object
// form the other adapters carry): the through-shim suite routes on the
// 'LET n' text prefix.

const { assertPort } = require('../../domain/port-check');
const { PORT_MEMBERS } = require('../../ports/concept-dedup-store');

function createConceptDedupStore({ getDb }) {
  const store = {
    async repoVersionStamp(repoId) {
      const db = await getDb();
      const rows = await (
        await db.query(
          'LET n = (FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.index_status != "rejected" COLLECT WITH COUNT INTO n RETURN n) ' +
            'LET t = (FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.index_status != "rejected" SORT m.updated_at DESC LIMIT 1 RETURN m.updated_at) ' +
            'RETURN { count: n[0], stamp: t[0] }',
          { r: repoId }
        )
      ).all();
      return rows[0] || {};
    },

    async loadDedupPage(repoId, offset, page) {
      const db = await getDb();
      return await (
        await db.query(
          'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.index_status != "rejected" SORT m.concept_id LIMIT @offset, @page ' +
            'RETURN { concept_id: m.concept_id, title: m.title, links: m.links, body: m.body, updated_at: m.updated_at }',
          { r: repoId, offset, page }
        )
      ).all();
    }
  };
  assertPort(store, 'concept-dedup-store', PORT_MEMBERS);
  return store;
}

module.exports = { createConceptDedupStore };
