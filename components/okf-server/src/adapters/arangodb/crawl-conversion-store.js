'use strict';

// The arangodb crawl-conversion-store adapter (MR 4j of the hexagonal
// carry-over, #2711). Every query text moved VERBATIM from
// services/crawl-conversion-service.js — the conversion MERGE patch, the
// source_document stamp, the boot sweep's TERMINAL-based exclusion (the
// 2026-10-12 lesson: enumerate terminal, never active). Absence via the
// adapter-local twin (./absence.js — the C3 rule). Every op THROWS; the
// keep-soft policy is the domain's.

const { assertPort } = require('../../domain/port-check');
<<<<<<< HEAD
const { PORT_MEMBERS } = require('../../ports/crawl-conversion-store');
const { isArangoNotFound } = require('./absence');
const { repoDocOrNull } = require('./repo-doc');

const COLLECTION = 'okf_repositories';
// The durable arm registry (#2525): one doc per stranded conversion, keyed
// repo:started_at. Declared in db/collections.js (the boot schema gate).
const ARM_COLLECTION = 'okf_conversion_arms';
=======
const { fetchDocOrNull } = require('./absence');

const COLLECTION = 'okf_repositories';
>>>>>>> origin/main

function createCrawlConversionStore({ getDb }) {
  const store = {
    async patchConversionRecord(repoId, patch) {
      const db = await getDb();
      await db.query(
        `
      LET doc = DOCUMENT(${COLLECTION}, @repo_id)
      FILTER doc != null
      UPDATE doc WITH { conversion: MERGE(IS_NULL(doc.conversion) ? {} : doc.conversion, @patch) } IN ${COLLECTION}
    `,
        { repo_id: repoId, patch: patch }
      );
    },

    async stampSourceRow(repoId, fields) {
      const db = await getDb();
<<<<<<< HEAD
=======
      // Only the fields the AQL references: an unused bind is a server error,
      // and the domain's stamp is fail-soft (the loss would be silent).
      const { file_id, file_name, size_bytes, file_type, uploaded_date, url, crawl_job_id, generated_at } = fields;
>>>>>>> origin/main
      await db.query(
        `LET doc = DOCUMENT(${COLLECTION}, @repo_id)
       FILTER doc != null
       UPDATE doc WITH {
         source_document: {
           kind: 'crawl',
           file_id: @file_id,
           file_name: @file_name,
           size_bytes: @size_bytes,
           file_type: @file_type,
           uploaded_date: @uploaded_date,
           url: @url,
           crawl_job_id: @crawl_job_id,
           generated_at: @generated_at
         },
         updated_at: @generated_at
       } IN ${COLLECTION}`,
<<<<<<< HEAD
        fields
      );
    },

    async sweepInterrupted(terminalStates, { leaseClauses = [], bindVars = {}, failure = null } = {}) {
      const db = await getDb();
      // The ONE stranded-close statement, TWO lease rules (#2520/#2523/#2525,
      // #2554): the sweep passes the reaper's clause (a lease NOBODY holds),
      // the read-path self-heal its own (a present, aged lease). Records and
      // payload are the same; only the lease rule differs.
      const clauses = leaseClauses.map((c) => `        ${c}`).join('\n');
      const payload = failure
        ? `MERGE(r.conversion, @failure)`
        : `MERGE(r.conversion, {
          status: 'failed',
          stage: 'failed',
          error: 'interrupted by server restart — start the conversion again',
          code: 'CONVERSION_FAILED',
          summary: null,
          finished_at: DATE_ISO8601(DATE_NOW())
        })`;
=======
        { repo_id: repoId, file_id, file_name, size_bytes, file_type, uploaded_date, url, crawl_job_id, generated_at }
      );
    },

    async sweepInterrupted(terminalStates) {
      const db = await getDb();
>>>>>>> origin/main
      await db.query(
        `
      FOR r IN ${COLLECTION}
        FILTER r.conversion != null
          && r.conversion.status != null
          && r.conversion.status NOT IN @terminal
<<<<<<< HEAD
${clauses}
        UPDATE r WITH { conversion: ${payload} } IN ${COLLECTION}
    `,
        { ...bindVars, terminal: terminalStates, ...(failure ? { failure } : {}) }
      );
    },

    async closeConversionOwned(repoId, startedAt, patch, replace = false) {
      // OWNERSHIP-scoped close (#2523/#2524): lands only on THIS run's record
      // (the token every write of the run carries), so a live conversion in
      // the same slot survives. Resolves true when a row was written.
      const db = await getDb();
      const cursor = await db.query(
        `LET doc = DOCUMENT(${COLLECTION}, @repo_id)
         FILTER doc != null
         FILTER doc.conversion != null && doc.conversion.started_at == @startedAt
         UPDATE doc WITH { conversion: @patch, updated_at: @now } IN ${COLLECTION}
         OPTIONS { mergeObjects: @mergeObjects }
         RETURN 1`,
        {
          repo_id: repoId,
          startedAt,
          patch,
          now: new Date().toISOString(),
          mergeObjects: !replace
        }
      );
      const rows = await cursor.all();
      return !!(rows && rows.length);
    },

    async leaseClaim(repoId, leaseField, claim) {
      const db = await getDb();
      await db.query(claim.aql(COLLECTION, leaseField), {
        repo_id: repoId,
        instance: claim.instance,
        at: claim.at,
        staleBefore: claim.staleBefore
      });
    },

    async leaseRelease(repoId, leaseField, release) {
      const db = await getDb();
      await db.query(release.aql(COLLECTION, leaseField), {
        repo_id: repoId,
        instance: release.instance
      });
    },

    async leaseRenew(repos, leaseField, renew) {
      const db = await getDb();
      await db.query(renew.aql(COLLECTION, leaseField), {
        repos,
        instance: renew.instance,
        at: renew.at,
        staleBefore: renew.staleBefore
      });
    },

    async saveArm(key, arm) {
      const db = await getDb();
      await db.collection(ARM_COLLECTION).save(
        {
          _key: key,
          repo_id: arm.repo_id,
          started_at: arm.started_at,
          patch: arm.patch,
          replace: arm.replace,
          at: new Date().toISOString()
        },
        { overwriteMode: 'update' }
      );
    },

    async readArms() {
      const db = await getDb();
      const cursor = await db.query('FOR a IN @@arms RETURN a', { '@arms': ARM_COLLECTION });
      const rows = await cursor.all();
      return Array.isArray(rows) ? rows : [];
    },

    async removeArm(key) {
      const db = await getDb();
      try {
        await db.collection(ARM_COLLECTION).remove(key);
      } catch (err) {
        // A missing arm is not an error: another replica's sweep may have
        // consumed it first - the removal's designed outcome.
        if (!isArangoNotFound(err)) throw err;
      }
    },

    async fetchRepoDoc(repoId) {
      return repoDocOrNull(getDb, COLLECTION, repoId);
    }
  };
  assertPort(store, 'crawl-conversion-store', PORT_MEMBERS);
=======
        UPDATE r WITH { conversion: MERGE(r.conversion, {
          status: 'failed',
          stage: 'failed',
          error: 'interrupted by server restart — start the conversion again',
          code: 'CONVERSION_FAILED',
          summary: null,
          finished_at: DATE_ISO8601(DATE_NOW())
        })} IN ${COLLECTION}
    `,
        { terminal: terminalStates }
      );
    },

    async fetchRepoDoc(repoId) {
      const db = await getDb();
      return fetchDocOrNull(db, COLLECTION, repoId);
    }
  };
  assertPort(store, 'crawl-conversion-store', [
    'patchConversionRecord',
    'stampSourceRow',
    'sweepInterrupted',
    'fetchRepoDoc'
  ]);
>>>>>>> origin/main
  return store;
}

module.exports = { createCrawlConversionStore };
