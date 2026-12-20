'use strict';

// The ArangoDB adapter for the head-suite store port (wave W-A177, #3009).
// { getDb } injected; the AQL texts carried VERBATIM from
// src/domain/head-suite/service.js.

const { PORT_MEMBERS } = require('../../ports/head-suite-store');
const { assertPort } = require('../../domain/port-check');
const { fetchDocOrNull, createCollectionIfAbsent } = require('./absence');

const HEAD_TEST_RUNS_COLLECTION = 'okf_head_test_runs';

function createHeadSuiteStore({ getDb, logger }) {
  let _runsCollectionEnsured = false;
  // Shared DB connection: cache the RESOLVED handle (not the promise), like
  // audit-store. getConnection runs a health check on every call.
  let _db = null;
  async function resolveDb() {
    if (!_db) _db = await getDb();
    return _db;
  }

  const LEASE_REFRESH_AQL =
    'FOR d IN ' +
    HEAD_TEST_RUNS_COLLECTION +
    ' FILTER d._key == @key && d.liveness != null && d.liveness.instance == @instance ' +
    'UPDATE d WITH { liveness: { instance: @instance, at: @at } } IN ' +
    HEAD_TEST_RUNS_COLLECTION;
  const LEASE_RELEASE_AQL =
    'FOR d IN ' +
    HEAD_TEST_RUNS_COLLECTION +
    ' FILTER d._key == @key && d.liveness != null && d.liveness.instance == @instance ' +
    'UPDATE d WITH { liveness: null } IN ' +
    HEAD_TEST_RUNS_COLLECTION;

  const store = {
    ensureCollection: async () => {
      if (_runsCollectionEnsured) return;
      const db = await resolveDb();
      // ragas-store ensures the same shared collection; the create race is
      // tolerated by the shared rule.
      if (await createCollectionIfAbsent(db, HEAD_TEST_RUNS_COLLECTION)) {
        logger.info('head-suite.collection_created', { name: HEAD_TEST_RUNS_COLLECTION });
      }
      const col = db.collection(HEAD_TEST_RUNS_COLLECTION);
      const idx = (await col.indexes()).map((i) => i.fields.join(','));
      if (!idx.includes('repo_id')) {
        await col.ensureIndex({ type: 'persistent', fields: ['repo_id'] });
      }
      if (!idx.includes('created_at')) {
        await col.ensureIndex({ type: 'persistent', fields: ['created_at'] });
      }
      _runsCollectionEnsured = true;
    },

    fetchDoc: async (key) => fetchDocOrNull(await resolveDb(), HEAD_TEST_RUNS_COLLECTION, key),

    saveDoc: async (doc) => {
      const db = await resolveDb();
      return db.collection(HEAD_TEST_RUNS_COLLECTION).save(doc);
    },

    replaceDoc: async (key, doc, opts) => {
      const db = await resolveDb();
      const col = db.collection(HEAD_TEST_RUNS_COLLECTION);
      return opts ? col.replace(key, doc, opts) : col.replace(key, doc);
    },

    updateDoc: async (key, patch) => {
      const db = await resolveDb();
      return db.collection(HEAD_TEST_RUNS_COLLECTION).update(key, patch);
    },

    removeDoc: async (key) => {
      const db = await resolveDb();
      return db.collection(HEAD_TEST_RUNS_COLLECTION).remove(key);
    },

    removeRunsOfSuite: async (repoId, suiteKey) => {
      const db = await resolveDb();
      return (
        await db.query(
          `FOR d IN ${HEAD_TEST_RUNS_COLLECTION} FILTER d.repo_id == @rid && d.suite_key == @k && d.kind == 'run' REMOVE d IN ${HEAD_TEST_RUNS_COLLECTION} RETURN OLD`,
          { rid: repoId, k: suiteKey }
        )
      ).all();
    },

    countSuites: async (repoId) => {
      const db = await resolveDb();
      const countRows = await (
        await db.query(
          `FOR d IN ${HEAD_TEST_RUNS_COLLECTION} FILTER d.repo_id == @rid && d.kind == 'suite' COLLECT WITH COUNT INTO n RETURN n`,
          { rid: repoId }
        )
      ).all();
      return Number(countRows[0] || 0);
    },

    siblingContext: async (underTestId, { repoIds, cap } = {}) => {
      const db = await resolveDb();
      const scoped = Array.isArray(repoIds) ? repoIds : null;
      const bindVars = { me: underTestId, cap };
      if (scoped) bindVars.ids = scoped;
      return (
        await db.query(
          'FOR r IN okf_repositories ' +
            (scoped ? 'FILTER r._key IN @ids ' : '') +
            'FILTER r._key != @me FILTER r.head != null ' +
            'SORT r.name LIMIT @cap RETURN { repo_id: r._key, name: r.name, text: r.head.text || "", topics: r.frontmatter.topic || [] }',
          bindVars
        )
      ).all();
    },

    probeTopK: async (graphName, emb, k, { withFileIds = false } = {}) => {
      const db = await resolveDb();
      return (
        await db.query(
          `FOR c IN \`${graphName}_SOURCE\` ` +
            'LET s = APPROX_NEAR_COSINE(c.embedding, @emb) ' +
            'SORT s DESC LIMIT @k ' +
            (withFileIds
              ? 'RETURN { text: c.text, score: s, file_ids: c.file_ids || [] }'
              : 'RETURN { text: c.text, score: s }'),
          { emb, k }
        )
      ).all();
    },

    fileNames: async (fileIds) => {
      const db = await resolveDb();
      return (
        await db.query('FOR f IN files FILTER f._id IN @ids RETURN { id: f._id, name: f.file_name }', {
          ids: fileIds
        })
      ).all();
    },

    latestRunOfSuite: async (repoId, suiteKey) => {
      const db = await resolveDb();
      const rows = await (
        await db.query(
          `FOR r IN ${HEAD_TEST_RUNS_COLLECTION} FILTER r.repo_id == @k && r.suite_key == @s && r.kind == "run" ` +
            'SORT r.created_at DESC LIMIT 1 RETURN r',
          { k: repoId, s: suiteKey }
        )
      ).all();
      return rows[0] || null;
    },

    suiteHasRun: async (repoId, suiteKey) => {
      const db = await resolveDb();
      const runs = await (
        await db.query(
          `FOR r IN ${HEAD_TEST_RUNS_COLLECTION} FILTER r.repo_id == @k && r.suite_key == @s && r.kind == "run" ` +
            'SORT r.created_at DESC LIMIT 1 RETURN r._key',
          { k: repoId, s: suiteKey }
        )
      ).all();
      return runs.length > 0;
    },

    latestRunOfRepo: async (repoId) => {
      const db = await resolveDb();
      const rows = await (
        await db.query(
          `FOR r IN ${HEAD_TEST_RUNS_COLLECTION} FILTER r.repo_id == @k && r.kind == "run" SORT r.created_at DESC LIMIT 1 RETURN r._key`,
          { k: repoId }
        )
      ).all();
      return rows.length ? rows[0] : null;
    },

    recentRuns: async (repoId, limit) => {
      const db = await resolveDb();
      return (
        await db.query(
          `FOR r IN ${HEAD_TEST_RUNS_COLLECTION} FILTER r.repo_id == @k && r.kind == "run" SORT r.created_at DESC LIMIT @n RETURN r`,
          { k: repoId, n: limit }
        )
      ).all();
    },

    listRuns: async (repoId, kind, limit) => {
      const db = await resolveDb();
      // Bind @kind ONLY when the filter clause is present — Arango rejects
      // unused bind parameters (caught live by the MR-B smoke: kind=all 500'd
      // with "bind parameter 'kind' was not declared in the query").
      const kindFilter = kind === 'all' ? '' : 'FILTER d.kind == @kind ';
      const bindVars = { rid: repoId, lim: limit };
      if (kind !== 'all') bindVars.kind = kind;
      const cursor = await db.query(
        `FOR d IN ${HEAD_TEST_RUNS_COLLECTION} FILTER d.repo_id == @rid ` +
          kindFilter +
          'SORT d.created_at DESC LIMIT @lim RETURN MERGE(KEEP(d, ["_key", "repo_id", "kind", "suite_key", ' +
          '"name", "repo_version", "head_version", "tagset", "created_at", "created_by"]), ' +
          // 1-8g-w: the lifecycle fields ride the listing so the UI can badge
          // Running/Failed rows (a 'running' placeholder was indistinguishable
          // from a dead run) and find the in-flight run to re-attach to.
          // #2345 — the badge field is honest for EVERY completed run: a
          // stamped doc keeps its own status; a LEGACY completed run (minted
          // before runDoc stamped anything) carries no status but has a landed
          // summary — derive done for it, and only for run-kind docs.
          '{ status: d.status ? d.status : (d.kind == "run" && HAS(d.payload, "summary") ? "done" : null), ' +
          'error: HAS(d, "error") ? d.error : null, ' +
          // #2476 review round: the generation's own status rides the row so the
          // Saved-suites list can badge a FAILED generation — the hollow
          // 0-positive suite must not read as a valid one. Null for runs (they
          // carry no generation block) and for legacy suites.
          'generation_status: HAS(d.payload, "generation") ? d.payload.generation.status : null, ' +
          'summary: HAS(d.payload, "summary") ? d.payload.summary : null, ' +
          'positives: HAS(d.payload, "positive") ? LENGTH(d.payload.positive) : null, ' +
          'negatives: HAS(d.payload, "negative") ? LENGTH(d.payload.negative) : null })',
        bindVars
      );
      return cursor.all();
    },

    familyRun: async (repoId, runKey, tag) => {
      const db = await resolveDb();
      const rows = await (
        await db.query(
          runKey
            ? `FOR r IN ${HEAD_TEST_RUNS_COLLECTION} FILTER r._key == @rk && r.kind == "run" /* ${tag}-named-run */ RETURN r`
            : `FOR r IN ${HEAD_TEST_RUNS_COLLECTION} FILTER r.repo_id == @k && r.kind == "run" /* ${tag}-latest-run */ SORT r.created_at DESC LIMIT 1 RETURN r`,
          runKey ? { rk: runKey } : { k: repoId }
        )
      ).all();
      return rows[0] || null;
    },

    runningDocs: async (kind) => {
      const db = await resolveDb();
      return (
        await db.query(
          `FOR d IN ${HEAD_TEST_RUNS_COLLECTION} FILTER d.kind == '${kind}' && d.status == 'running' RETURN d`
        )
      ).all();
    },

    leaseRefresh: async (runKey, instance, at) => {
      const db = await resolveDb();
      return db.query(LEASE_REFRESH_AQL, { key: runKey, instance, at });
    },

    leaseRelease: async (runKey, instance) => {
      const db = await resolveDb();
      return db.query(LEASE_RELEASE_AQL, { key: runKey, instance });
    }
  };
  assertPort(store, 'head-suite-store', PORT_MEMBERS);
  return store;
}

module.exports = { createHeadSuiteStore };
