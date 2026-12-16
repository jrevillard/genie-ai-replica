'use strict';

// The ArangoDB adapter for the topic-link store port (MR 4p, #2711).
// { getDb } injected; every op resolves its connection per call — the
// 13-slice convention. queryRows owns the awaited-cursor shape once.

const { PORT_MEMBERS } = require('../../ports/topic-link-store');
const { assertPort } = require('../../domain/port-check');

const CONCEPTS_AQL =
  'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.index_status != "rejected" SORT m.concept_id ' +
  'RETURN { concept_id: m.concept_id, title: m.title, summary: m.summary, labels: m.labels, ' +
  'tags: m.tags, links: m.links, is_index: m.is_index, body: m.body }';

function createTopicLinkStore({ getDb }) {
  const queryRows = async (aql, binds) => {
    const db = await getDb();
    // .all() belongs on the AWAITED CURSOR, never on the promise: the live
    // 500 of 2026-11-28 ("db.query(...).all is not a function") — owned here,
    // once, for every caller of the port.
    const rows = await (await db.query(aql, binds)).all();
    return rows || [];
  };
  const store = {
    loadConcepts: (repoId) => queryRows(CONCEPTS_AQL, { r: repoId }),
    queryRows
  };
  assertPort(store, 'topic-link-store', PORT_MEMBERS);
  return store;
}

module.exports = { createTopicLinkStore };

