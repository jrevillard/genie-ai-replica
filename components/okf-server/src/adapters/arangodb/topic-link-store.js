'use strict';

// The ArangoDB adapter for the topic-link store port (MR 4p, #2711).
// { getDb } injected; every op resolves its connection per call - the
// 13-slice convention. The run-state/lease AQL lives HERE (it moved out of
// the domain in the #2901 review): the statements' invariants are pinned by
// __tests__/adapters/topic-link-store.test.js.

const { PORT_MEMBERS } = require('../../ports/topic-link-store');
const { assertPort } = require('../../domain/port-check');
const { ELIGIBLE_ROW_STRICT } = require('../../domain/eligible-row');

const REPOS_COLLECTION = 'okf_repositories';

// One PAGE per pass, keyset on concept_id (#2695): the whole eligible corpus
// is read in bounded passes, never one unbounded read. The cursor is the
// database's own order on concept_id (unique per repository).
const CONCEPT_PAGE = 400;
const CONCEPTS_AQL =
  `FOR m IN okf_concepts_meta FILTER ${ELIGIBLE_ROW_STRICT} ` +
  'AND m.concept_id > @last SORT m.concept_id LIMIT @page ' +
  'RETURN { concept_id: m.concept_id, title: m.title, summary: m.summary, labels: m.labels, ' +
  'tags: m.tags, links: m.links, is_index: m.is_index, body: m.body }';

/** DOCUMENT(collection, key) - BOTH arguments are bound, and they are NOT the
 * same value: ArangoDB reads the FIRST slot as the collection name. A live
 * probe (2026-10-11) caught the first draft binding the repo id to both, so
 * the lookup silently matched nothing and returned 0 documents - no error,
 * the run state just never landed. `_key === repo_id` for this collection. */
const RUN_STATE_AQL =
  'LET doc = DOCUMENT(@collection, @repo_id) FILTER doc != null UPDATE doc WITH { topic_links: @patch } IN ' +
  REPOS_COLLECTION +
  ' RETURN doc';

/** The run state read (start/resume) - a projection, never the cursor. The 3s POLL reads the lease alone (LEASE_READ_AQL). */
const RUN_STATE_READ_AQL =
  'LET doc = DOCUMENT(@collection, @repo_id) FILTER doc != null ' +
  'RETURN { topic_links: doc.topic_links, heartbeat: doc.topic_links_heartbeat }';

/** The LEASE only: the cursor grows with the run (~20 KB over a 1,002-batch
 * pass) while the editor polls every 3 s - the poll must not fetch it. */
const LEASE_READ_AQL =
  'LET doc = DOCUMENT(@collection, @repo_id) FILTER doc != null ' + 'RETURN { heartbeat: doc.topic_links_heartbeat }';

/** Claim the lease. DATE_TIMESTAMP + DATE_NOW are the vocabulary ArangoDB
 * 3.12.4 has - DATE_PARSE is NOT (every start threw); a new date function
 * must not be introduced on the assumption that a newer database has it. */
const LEASE_TAKE_AQL =
  'LET doc = DOCUMENT(@collection, @repo_id) FILTER doc != null ' +
  'FILTER doc.topic_links_heartbeat == null || doc.topic_links_heartbeat.instance == @instance || ' +
  'DATE_TIMESTAMP(doc.topic_links_heartbeat.at) == null || ' +
  'DATE_TIMESTAMP(doc.topic_links_heartbeat.at) < DATE_NOW() - @fresh_ms ' +
  'UPDATE doc WITH { topic_links_heartbeat: @hb } IN ' +
  REPOS_COLLECTION +
  ' RETURN doc';

const LEASE_REFRESH_AQL =
  'LET doc = DOCUMENT(@collection, @repo_id) FILTER doc != null ' +
  'FILTER doc.topic_links_heartbeat != null && doc.topic_links_heartbeat.instance == @instance ' +
  'UPDATE doc WITH { topic_links_heartbeat: @hb } IN ' +
  REPOS_COLLECTION +
  ' RETURN doc';

const LEASE_RELEASE_AQL =
  'LET doc = DOCUMENT(@collection, @repo_id) FILTER doc != null ' +
  'FILTER doc.topic_links_heartbeat != null && doc.topic_links_heartbeat.instance == @instance ' +
  'UPDATE doc WITH { topic_links_heartbeat: null } IN ' +
  REPOS_COLLECTION +
  ' RETURN doc';

function createTopicLinkStore({ getDb }) {
  // .all() belongs on the AWAITED CURSOR, never on the promise: the live
  // 500 of 2026-11-28 ("db.query(...).all is not a function").
  const queryRows = async (aql, binds) => {
    const db = await getDb();
    const rows = await (await db.query(aql, binds)).all();
    return rows || [];
  };
  const writeLease = async (aql, binds) => (await queryRows(aql, binds)).length > 0;
  const store = {
    loadConcepts: async (repoId) => {
      const out = [];
      let last = '';
      for (;;) {
        const page = await queryRows(CONCEPTS_AQL, { r: repoId, last, page: CONCEPT_PAGE });
        out.push(...page);
        if (page.length < CONCEPT_PAGE) return out;
        last = page[page.length - 1].concept_id;
      }
    },
    patchRunState: async (repoId, patch) => {
      await queryRows(RUN_STATE_AQL, { collection: REPOS_COLLECTION, repo_id: repoId, patch });
    },
    readRunState: async (repoId) => {
      const rows = await queryRows(RUN_STATE_READ_AQL, { collection: REPOS_COLLECTION, repo_id: repoId });
      return rows[0] || null;
    },
    readLease: async (repoId) => {
      const rows = await queryRows(LEASE_READ_AQL, { collection: REPOS_COLLECTION, repo_id: repoId });
      return rows[0] ? rows[0].heartbeat || null : null;
    },
    takeLease: ({ repo_id, instance, hb, fresh_ms }) =>
      writeLease(LEASE_TAKE_AQL, { collection: REPOS_COLLECTION, repo_id, instance, hb, fresh_ms }),
    refreshLease: ({ repo_id, instance, hb }) =>
      writeLease(LEASE_REFRESH_AQL, { collection: REPOS_COLLECTION, repo_id, instance, hb }),
    releaseLease: async ({ repo_id, instance }) => {
      await writeLease(LEASE_RELEASE_AQL, { collection: REPOS_COLLECTION, repo_id, instance });
    }
  };
  assertPort(store, 'topic-link-store', PORT_MEMBERS);
  return store;
}

module.exports = {
  createTopicLinkStore,
  CONCEPTS_AQL,
  // The statements, exported for the adapter's own tests (the domain no
  // longer sees them).
  RUN_STATE_AQL,
  RUN_STATE_READ_AQL,
  LEASE_READ_AQL,
  LEASE_TAKE_AQL,
  LEASE_REFRESH_AQL,
  LEASE_RELEASE_AQL,
  REPOS_COLLECTION
};
