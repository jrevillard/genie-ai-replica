'use strict';

// The ArangoDB adapter for the ragas store port (wave W-A177, #3009).
// { getDb } injected; the AQL texts carried VERBATIM from
// src/domain/ragas/suite.js and src/domain/ragas/attribution.js.

const { PORT_MEMBERS } = require('../../ports/ragas-store');
const { assertPort } = require('../../domain/port-check');
const { fetchDocOrNull, createCollectionIfAbsent } = require('./absence');

const COLLECTION = 'okf_head_test_runs'; // kinds: ragas_suite | ragas_run | ragas_explain

function createRagasStore({ getDb, logger }) {
  let _collectionEnsured = false;
  // Shared DB connection: cache the RESOLVED handle (not the promise), like
  // audit-store. getConnection runs a health check on every call.
  let _db = null;
  async function resolveDb() {
    if (!_db) _db = await getDb();
    return _db;
  }

  const store = {
    ensureCollection: async () => {
      if (_collectionEnsured) return;
      const db = await resolveDb();
      // head-suite-store ensures the same shared collection — the create race
      // is tolerated by the shared rule, not by a per-adapter catch.
      if (await createCollectionIfAbsent(db, COLLECTION)) {
        logger.info('ragas-suite.collection_created', { name: COLLECTION });
      }
      const col = db.collection(COLLECTION);
      const idx = (await col.indexes()).map((i) => i.fields.join(','));
      if (!idx.includes('repo_id')) await col.ensureIndex({ type: 'persistent', fields: ['repo_id'] });
      if (!idx.includes('created_at')) await col.ensureIndex({ type: 'persistent', fields: ['created_at'] });
      // Compound indexes for the ragas query shapes: listing filters repo_id +
      // kind (listRuns and the per-kind latest-run/latest-explain lookups); the
      // boot sweep and orphan reap filter kind + status with NO repo_id, which
      // would otherwise full-scan the shared okf_head_test_runs collection.
      if (!idx.includes('repo_id,kind')) await col.ensureIndex({ type: 'persistent', fields: ['repo_id', 'kind'] });
      if (!idx.includes('kind,status')) await col.ensureIndex({ type: 'persistent', fields: ['kind', 'status'] });
      _collectionEnsured = true;
    },

    fetchDoc: async (key) => fetchDocOrNull(await resolveDb(), COLLECTION, key),

    saveDoc: async (doc) => {
      const db = await resolveDb();
      return db.collection(COLLECTION).save(doc);
    },

    replaceDoc: async (key, doc) => {
      const db = await resolveDb();
      return db.collection(COLLECTION).replace(key, doc);
    },

    updateDoc: async (key, patch) => {
      const db = await resolveDb();
      return db.collection(COLLECTION).update(key, patch);
    },

    removeSuiteDocs: async (repoId, suiteKey) => {
      const db = await resolveDb();
      const cursor = await db.query(
        `FOR d IN ${COLLECTION} FILTER d.repo_id == @rid AND d.suite_key == @sk REMOVE d IN ${COLLECTION}`,
        { rid: repoId, sk: suiteKey }
      );
      return cursor.all();
    },

    removeRunAndExplains: async (repoId, suiteKey, runKey) => {
      const db = await resolveDb();
      const cursor = await db.query(
        `FOR d IN ${COLLECTION} FILTER d.repo_id == @rid AND d.suite_key == @sk AND (d._key == @rk OR (d.kind == 'ragas_explain' AND d.payload.run_key == @rk)) REMOVE d IN ${COLLECTION}`,
        { rid: repoId, sk: suiteKey, rk: runKey }
      );
      return cursor.all();
    },

    listRuns: async (repoId, kinds, limit) => {
      const db = await resolveDb();
      const cursor = await db.query(
        `FOR d IN ${COLLECTION} FILTER d.repo_id == @rid AND d.kind IN @kinds ` +
          'SORT d.created_at DESC LIMIT @lim RETURN MERGE(KEEP(d, ["_key", "repo_id", "kind", "suite_key", ' +
          '"name", "repo_ids", "created_at", "created_by", "metrics"]), ' +
          '{ status: d.status || null, error: HAS(d, "error") ? d.error : null, progress: d.progress || null, ' +
          'summary: HAS(d.payload, "summary") ? d.payload.summary : null, ' +
          'entries: HAS(d.payload, "entries") ? LENGTH(d.payload.entries) : null, ' +
          'judge_pick: HAS(d, "payload") && HAS(d.payload, "fidelity") && HAS(d.payload.fidelity, "judge") && ' +
          'HAS(d.payload.fidelity.judge, "pick") ? d.payload.fidelity.judge.pick : null, ' +
          'judge_model: HAS(d, "payload") && HAS(d.payload, "fidelity") && HAS(d.payload.fidelity, "judge") ? ' +
          '(d.payload.fidelity.judge.model || null) : null, ' +
          'judge_config: HAS(d, "payload") && HAS(d.payload, "fidelity") && HAS(d.payload.fidelity, "judge") ? ' +
          '(d.payload.fidelity.judge.config || null) : null, ' +
          'judge_source: HAS(d, "payload") && HAS(d.payload, "fidelity") && HAS(d.payload.fidelity, "judge") ? ' +
          '(d.payload.fidelity.judge.source || null) : null, ' +
          'rescore_of: HAS(d, "payload") && HAS(d.payload, "fidelity") ? ' +
          '(d.payload.fidelity.rescore_of || null) : null })',
        { rid: repoId, kinds, lim: limit }
      );
      return cursor.all();
    },

    latestDoneRunKey: async (repoId, suiteKey) => {
      const db = await resolveDb();
      const rows = await (
        await db.query(
          `FOR d IN ${COLLECTION} FILTER d.repo_id == @rid AND d.suite_key == @sk AND d.kind == "ragas_run" AND d.status == "done" ` +
            'SORT d.created_at DESC LIMIT 1 RETURN d._key',
          { rid: repoId, sk: suiteKey }
        )
      ).all();
      return rows.length ? rows[0] : null;
    },

    latestExplain: async (repoId, suiteKey, runKey) => {
      const db = await resolveDb();
      const rows = await (
        await db.query(
          `FOR d IN ${COLLECTION} FILTER d.repo_id == @rid AND d.suite_key == @sk AND d.kind == "ragas_explain" AND d.payload.run_key == @rk ` +
            'SORT d.created_at DESC LIMIT 1 RETURN d',
          { rid: repoId, sk: suiteKey, rk: runKey }
        )
      ).all();
      return rows.length ? rows[0] : null;
    },

    secondJudgeRun: async (repoId, suiteKey, runKey, parentKey) => {
      const db = await resolveDb();
      const rows = await (
        await db.query(
          `FOR d IN ${COLLECTION} FILTER d.repo_id == @rid AND d.suite_key == @sk AND d.kind == "ragas_run" ` +
            'AND d.status == "done" AND d._key != @rk AND (d.payload.fidelity.rescore_of == @rk OR d._key == @parent) ' +
            'SORT d.created_at DESC LIMIT 1 RETURN d',
          { rid: repoId, sk: suiteKey, rk: runKey, parent: parentKey }
        )
      ).all();
      return rows.length ? rows[0] : null;
    },

    runningRuns: async () => {
      const db = await resolveDb();
      const cursor = await db.query(
        `FOR d IN ${COLLECTION} FILTER d.kind == "ragas_run" AND d.status == "running" RETURN KEEP(d, ["_key", "suite_key", "sidecar_job_id", "liveness"])`
      );
      return cursor.all();
    },

    runningExplains: async () => {
      const db = await resolveDb();
      return (
        await db.query(
          `FOR d IN ${COLLECTION} FILTER d.kind == "ragas_explain" AND d.status == "running" RETURN KEEP(d, ["_key", "suite_key", "liveness"])`
        )
      ).all();
    },

    graphNames: async (repoIds) => {
      const db = await resolveDb();
      // Independent per-repo reads: run them concurrently, keep the input order.
      const perRepo = await Promise.all(
        repoIds.map(async (rid) => {
          const rows = await (
            await db.query(
              'FOR m IN okf_concepts_meta FILTER m.repo_id == @rid AND m.graph_name != null ' +
                'COLLECT g = m.graph_name RETURN g',
              { rid }
            )
          ).all();
          return rows.length ? rows[0] : null;
        })
      );
      return perRepo.filter((n) => n !== null);
    },

    corpusChunkCount: async (graph) => {
      const db = await resolveDb();
      const countRows = await (
        await db.query(`FOR c IN \`${graph}_SOURCE\` FILTER c.text != null COLLECT WITH COUNT INTO n RETURN n`)
      ).all();
      return Number(countRows[0] || 0);
    },

    corpusChunkKeys: async (graph) => {
      const db = await resolveDb();
      return (
        await (await db.query(`FOR c IN \`${graph}_SOURCE\` FILTER c.text != null SORT c._key RETURN c._key`)).all()
      ).map(String);
    },

    corpusChunks: async (graph, limit) => {
      const db = await resolveDb();
      return (
        await db.query(
          `FOR c IN \`${graph}_SOURCE\` FILTER c.text != null SORT c._key LIMIT @lim ` +
            'RETURN { key: c._key, text: c.text }',
          { lim: limit }
        )
      ).all();
    },

    corpusChunksByKeys: async (graph, keys) => {
      const db = await resolveDb();
      return (
        await db.query(
          `FOR c IN \`${graph}_SOURCE\` FILTER c._key IN @keys SORT c._key RETURN { key: c._key, text: c.text }`,
          { keys }
        )
      ).all();
    },

    retrieveTopK: async (graph, emb, k) => {
      const db = await resolveDb();
      const cursor = await db.query(
        `FOR c IN \`${graph}_SOURCE\` ` +
          'LET s = APPROX_NEAR_COSINE(c.embedding, @emb) ' +
          'SORT s DESC LIMIT @k ' +
          'RETURN { key: c._key, text: c.text, score: s }',
        { emb, k }
      );
      return cursor.all();
    },

    containmentChunks: async (graph, probes, max) => {
      const db = await resolveDb();
      return (
        await db.query(
          `FOR c IN \`${graph}_SOURCE\` ` +
            'LET lc = LOWER(c.text) ' +
            'LET hits = (FOR x IN @probes FILTER CONTAINS(lc, x.needle) RETURN x.pid) ' +
            'FILTER LENGTH(hits) > 0 ' +
            'LIMIT @max ' +
            'RETURN { key: c._key, text: c.text, hits: hits }',
          { probes, max }
        )
      ).all();
    },

    rankProbeRows: async (graph, emb, limit) => {
      const db = await resolveDb();
      return (
        await db.query(
          `FOR c IN \`${graph}_SOURCE\` ` +
            'LET s = APPROX_NEAR_COSINE(c.embedding, @emb) ' +
            'SORT s DESC LIMIT @lim ' +
            'RETURN { key: c._key, score: s }',
          { emb, lim: limit }
        )
      ).all();
    }
  };
  assertPort(store, 'ragas-store', PORT_MEMBERS);
  return store;
}

module.exports = { createRagasStore };
