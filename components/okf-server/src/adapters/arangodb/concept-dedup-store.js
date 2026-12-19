'use strict';

// The arangodb concept-dedup-store adapter (MR 4d of the hexagonal
// carry-over, #2711). Both query texts + bindVars moved VERBATIM from
// services/concept-dedup-service.js — INCLUDING the two-argument
// db.query(text, bindVars) call shape (not the {query, bindVars} object
// form the other adapters carry): the through-shim suite routes on the
// 'LET n' text prefix.

const { assertPort } = require('../../domain/port-check');
const { PORT_MEMBERS } = require('../../ports/concept-dedup-store');

<<<<<<< HEAD
function createConceptDedupStore({ getDb, eligibleRow }) {
  // The eligible-row fragment is injected by the host (it belongs to
  // lib/eligible-row.js; an adapter reaches no legacy helper, gate C3) and
  // closed over here: one path for one string, and the ops keep their plain
  // signatures.
  const store = {
    async repoVersionStamp(repoId) {
      // One AGGREGATE row - count + max(updated_at) - not a corpus read.
      const db = await getDb();
      const rows = await (
        await db.query(
          `LET n = (FOR m IN okf_concepts_meta FILTER ${eligibleRow} COLLECT WITH COUNT INTO n RETURN n) ` +
            `LET t = (FOR m IN okf_concepts_meta FILTER ${eligibleRow} SORT m.updated_at DESC LIMIT 1 RETURN m.updated_at) ` +
=======
function createConceptDedupStore({ getDb }) {
  const store = {
    async repoVersionStamp(repoId) {
      const db = await getDb();
      const rows = await (
        await db.query(
          'LET n = (FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.index_status != "rejected" COLLECT WITH COUNT INTO n RETURN n) ' +
            'LET t = (FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.index_status != "rejected" SORT m.updated_at DESC LIMIT 1 RETURN m.updated_at) ' +
>>>>>>> origin/main
            'RETURN { count: n[0], stamp: t[0] }',
          { r: repoId }
        )
      ).all();
      return rows[0] || {};
    },

<<<<<<< HEAD
    async loadDedupPage(repoId, lastId, page) {
      const db = await getDb();
      // #2579 - the concept_id KEYSET (the same walk lib/concept-meta-loader
      // gives the validation report): the page starts AFTER the last id of
      // the previous one, so a corpus moving under the load cannot shift it.
      // The row filter is the closed-over eligible-row fragment (#2698).
      return await (
        await db.query(
          `FOR m IN okf_concepts_meta FILTER ${eligibleRow} ` +
            'AND m.concept_id > @last SORT m.concept_id LIMIT @page ' +
            'RETURN { concept_id: m.concept_id, title: m.title, links: m.links, body: m.body, updated_at: m.updated_at }',
          { r: repoId, last: lastId, page }
=======
    async loadDedupPage(repoId, offset, page) {
      const db = await getDb();
      return await (
        await db.query(
          'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.index_status != "rejected" SORT m.concept_id LIMIT @offset, @page ' +
            'RETURN { concept_id: m.concept_id, title: m.title, links: m.links, body: m.body, updated_at: m.updated_at }',
          { r: repoId, offset, page }
>>>>>>> origin/main
        )
      ).all();
    }
  };
  assertPort(store, 'concept-dedup-store', PORT_MEMBERS);
  return store;
}

module.exports = { createConceptDedupStore };
