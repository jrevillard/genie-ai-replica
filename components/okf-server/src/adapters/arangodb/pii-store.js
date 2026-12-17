'use strict';

// The ArangoDB adapter for the pii store port (MR 4pi, #2711).
// { getDb, aql } injected — the ONE tagged-template query needs the aql
// helper. Every op resolves its connection per call (the 13-slice
// convention); the legacy module-level _db memo does NOT carry.

const { PORT_MEMBERS } = require('../../ports/pii-store');
const { assertPort } = require('../../domain/port-check');
const { isArangoNotFound } = require('./absence');

const META = 'okf_concepts_meta';
const REPOS = 'okf_repositories';
const FILES = 'files';
const PII_SCAN_RUNS_COLLECTION = 'okf_pii_scan_runs';

function createPiiStore({ getDb, aql }) {
  const out = {
    // firstExample that treats a not-found as null (real arangojs throws;
    // the unit mock returns null). Rejects falsy ids — an undefined bind
    // key is JSON-dropped by real arangojs, degrading the lookup to
    // repo-wide.
    findConceptRow: async (repo_id, concept_id) => {
      if (!repo_id || !concept_id) {
        throw new Error(
          'findPiiDoc requires repo_id and concept_id (got repo_id=' +
            String(repo_id) +
            ', concept_id=' +
            String(concept_id) +
            ')'
        );
      }
      try {
        return await (await getDb()).collection(META).firstExample({ repo_id, concept_id });
      } catch (err) {
        if (!isArangoNotFound(err)) throw err; // transient — surface
        return null;
      }
    },
    // Idempotent upsert: update on an existing row, save on an absent one,
    // and a unique-index violation on the concurrent-create path retries as
    // an update (the (repo_id, concept_id) index is the race guard).
    upsertConceptRow: async (repo_id, concept_id, patch) => {
      const db = await getDb();
      const col = db.collection(META);
      const existing = await out.findConceptRow(repo_id, concept_id);
      if (existing) {
        await col.update(existing._key, patch);
        return 'updated';
      }
      try {
        await col.save({ repo_id, concept_id, ...patch });
        return 'created';
      } catch (err) {
        if (err && (err.errorNum === 1210 || err.errorNum === 1185 || err.code === 409)) {
          const again = await out.findConceptRow(repo_id, concept_id);
          if (again) {
            await col.update(again._key, patch);
            return 'updated';
          }
        }
        throw err;
      }
    },
    updateConceptRow: async (key, patch) => {
      await (await getDb()).collection(META).update(key, patch);
    },
    getRepoDoc: async (repo_id) => {
      try {
        return await (await getDb()).collection(REPOS).document(repo_id);
      } catch (err) {
        if (!isArangoNotFound(err)) throw err;
        return null;
      }
    },
    updateRepoDoc: async (repo_id, patch) => {
      await (await getDb()).collection(REPOS).update(repo_id, patch);
    },
    listFlaggedConcepts: async (repo_id) =>
      await (
        await (
          await getDb()
        ).query('FOR m IN @@meta FILTER m.repo_id == @r AND m.pii_state == "hit" SORT m.concept_id RETURN m', {
          '@meta': META,
          r: repo_id
        })
      ).all(),
    countFlaggedConcepts: async (repo_id) => {
      const rows = await (
        await (
          await getDb()
        ).query(
          'FOR m IN okf_concepts_meta FILTER m.repo_id == @r AND m.pii_state == "hit" COLLECT WITH COUNT INTO c RETURN c',
          { r: repo_id }
        )
      ).all();
      // The AQL returns a bare count value ([5]); tolerate a {c} projection too.
      return (rows && rows[0] && typeof rows[0] === 'object' ? rows[0].c : rows[0]) || 0;
    },
    countConceptsByState: async (repo_id) => {
      const db = await getDb();
      const cursor = await db.query(aql`
        FOR d IN ${db.collection(META)}
          FILTER d.repo_id == ${repo_id}
          COLLECT state = d.pii_state WITH COUNT INTO n
          RETURN { state, n }
      `);
      return await cursor.all();
    },
    getFileDoc: async (file_id) => {
      return await (await getDb()).collection(FILES).firstExample({ file_id });
    },
    listRepoFileIds: async (repo_id) => {
      const db = await getDb();
      const cursor = await db.query(aql`
        FOR f IN ${db.collection(FILES)}
          FILTER f.repo_id == ${repo_id}
          SORT f.uploaded_date DESC
          RETURN f.file_id
      `);
      return await cursor.all();
    },
    listFilesByStamp: async (stamp, repo_id) => {
      // `stamp` is a module-local constant (never request input), so inlining
      // it into the AQL text is safe; the repo_id VALUE stays a bound param.
      const cursor = await (
        await getDb()
      ).query(
        'FOR f IN ' +
          FILES +
          ' FILTER f.' +
          stamp +
          ' == @repo_id SORT f.uploaded_date DESC ' +
          "RETURN KEEP(f, ['file_id', 'file_name', 'file_type', 'uploaded_date'])",
        { repo_id }
      );
      return await cursor.all();
    },
    listConceptIds: async (repo_id) => {
      if (!repo_id) return [];
      const rows = await (
        await (
          await getDb()
        ).query('FOR m IN okf_concepts_meta FILTER m.repo_id == @rid SORT m.concept_id RETURN m.concept_id', {
          rid: repo_id
        })
      ).all();
      // Tolerate both the projection (bare strings) and a full-doc return.
      return rows.map((r) => (r && typeof r === 'object' ? r.concept_id : r)).filter((c) => typeof c === 'string');
    },
    // Lazily create the run collection + its indexes (mirrors head-suite's
    // ensureCollection; the boot path in src/host/db/collections.js creates it too).
    // The once-per-process memo lives HERE (adapter-side).
    ensureScanRuns: (() => {
      let ensured = false;
      return async () => {
        if (ensured) return true;
        const db = await getDb();
        const existing = new Set((await db.listCollections()).map((c) => c.name));
        if (!existing.has(PII_SCAN_RUNS_COLLECTION)) {
          try {
            await db.createCollection(PII_SCAN_RUNS_COLLECTION);
          } catch (err) {
            // 1207 = duplicate collection: a concurrent first scan created it
            // first. Any other failure is real and propagates.
            const code = err && (err.errorNum || err.code);
            if (Number(code) !== 1207) throw err;
          }
        }
        const col = db.collection(PII_SCAN_RUNS_COLLECTION);
        const idx = (await col.indexes()).map((i) => i.fields.join(','));
        if (!idx.includes('repo_id')) {
          await col.ensureIndex({ type: 'persistent', fields: ['repo_id'] });
        }
        if (!idx.includes('created_at')) {
          await col.ensureIndex({ type: 'persistent', fields: ['created_at'] });
        }
        ensured = true;
        return true;
      };
    })(),
    saveScanRun: async (doc) => {
      await (await getDb()).collection(PII_SCAN_RUNS_COLLECTION).save(doc);
    },
    getScanRun: async (key) => {
      return await (await getDb()).collection(PII_SCAN_RUNS_COLLECTION).document(key);
    },
    replaceScanRun: async (key, doc) => {
      await (await getDb()).collection(PII_SCAN_RUNS_COLLECTION).replace(key, doc);
    },
    updateScanRunProgress: async (key, patch) => {
      await (await getDb()).collection(PII_SCAN_RUNS_COLLECTION).update(key, patch);
    },
    sweepRunningScans: async () => {
      const swept = await (
        await (
          await getDb()
        ).query(
          'FOR d IN ' +
            PII_SCAN_RUNS_COLLECTION +
            " FILTER d.status == 'running' UPDATE d WITH " +
            "{ status: 'failed', error: { code: 'PII_SCAN_INTERRUPTED', " +
            "message: 'the server restarted while this rescan was executing — start a new one' }, " +
            'completed_at: DATE_ISO8601(DATE_NOW()) } IN ' +
            PII_SCAN_RUNS_COLLECTION +
            ' RETURN 1'
        )
      ).all();
      return swept.length;
    }
  };
  assertPort(out, 'pii-store', PORT_MEMBERS);
  return out;
}

module.exports = { createPiiStore };
