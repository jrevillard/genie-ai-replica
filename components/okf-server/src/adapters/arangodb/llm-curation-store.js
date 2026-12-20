'use strict';

// The ArangoDB adapter for the llm-curation store port (wave W-A177, #3009).
// { getDb } injected; the AQL texts carried VERBATIM from
// src/domain/llm-curation/service.js.

const { PORT_MEMBERS } = require('../../ports/llm-curation-store');
const { assertPort } = require('../../domain/port-check');

/** ONE authoritative count of labelled CURATABLE concepts for a repo, computed
 * in the database (COLLECT WITH COUNT — no documents crossing the wire). */
const LABELLED_COUNT_AQL =
  'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.index_status != "rejected" ' +
  'FILTER !m.is_index && IS_ARRAY(m.labels) && LENGTH(m.labels) > 0 ' +
  'COLLECT WITH COUNT INTO labelled RETURN labelled';

function createLlmCurationStore({ getDb }) {
  const store = {
    countLabelled: async (repoId) => {
      const db = await getDb('default');
      const res = await (await db.query(LABELLED_COUNT_AQL, { r: repoId })).all();
      const n = Array.isArray(res) && res[0] && res[0].labelled != null ? Number(res[0].labelled) : 0;
      return Number.isFinite(n) ? n : 0;
    },
    serviceCategories: async () => {
      const db = await getDb('default');
      return (await db.query('FOR c IN serviceCategories RETURN {key: c._key, name: c.nameEN}')).all();
    },
    servicesOfCategory: async (categoryId) => {
      const db = await getDb('default');
      return (
        await db.query('FOR s IN services FILTER s.categoryId == @k SORT s.nameEN RETURN s.nameEN', {
          k: categoryId
        })
      ).all();
    },
    conceptRows: async (repoId) => {
      const db = await getDb('default');
      return (
        await db.query(
          'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.index_status != "rejected" SORT m.concept_id RETURN m',
          { r: repoId }
        )
      ).all();
    },
    conceptRowsForPropose: async (repoId, conceptId) => {
      const db = await getDb('default');
      const query = conceptId
        ? 'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.concept_id == @c SORT m.concept_id RETURN m'
        : 'FOR m IN okf_concepts_meta FILTER m.repo_id == @r SORT m.concept_id RETURN m';
      const bindVars = conceptId ? { r: repoId, c: conceptId } : { r: repoId };
      return (await db.query(query, bindVars)).all();
    },
    conceptSelf: async (repoId, conceptId) => {
      const db = await getDb('default');
      return (
        await (
          await db.query(
            'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.concept_id == @c RETURN { concept_id: m.concept_id, title: m.title, body: m.body, links: m.links }',
            { r: repoId, c: conceptId }
          )
        ).all()
      )[0];
    },
    conceptPeers: async (repoId, conceptId) => {
      const db = await getDb('default');
      return (
        await (
          await db.query(
            'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.concept_id != @c SORT m.concept_id RETURN { id: m.concept_id, title: m.title }',
            { r: repoId, c: conceptId }
          )
        ).all()
      ).slice(0, 200);
    },
    patchConceptMeta: async (key, patch) => {
      const db = await getDb('default');
      return db.collection('okf_concepts_meta').update(key, patch);
    }
  };
  assertPort(store, 'llm-curation-store', PORT_MEMBERS);
  return store;
}

module.exports = { createLlmCurationStore };
