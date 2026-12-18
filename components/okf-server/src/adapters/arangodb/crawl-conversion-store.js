'use strict';

// The arangodb crawl-conversion-store adapter (MR 4j of the hexagonal
// carry-over, #2711). Every query text moved VERBATIM from
// services/crawl-conversion-service.js — the conversion MERGE patch, the
// source_document stamp, the boot sweep's TERMINAL-based exclusion (the
// 2026-10-12 lesson: enumerate terminal, never active). Absence via the
// adapter-local twin (./absence.js — the C3 rule). Every op THROWS; the
// keep-soft policy is the domain's.

const { assertPort } = require('../../domain/port-check');
const { fetchDocOrNull } = require('./absence');

const COLLECTION = 'okf_repositories';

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
      // Only the fields the AQL references: an unused bind is a server error,
      // and the domain's stamp is fail-soft (the loss would be silent).
      const { file_id, file_name, size_bytes, file_type, uploaded_date, url, crawl_job_id, generated_at } = fields;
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
        { repo_id: repoId, file_id, file_name, size_bytes, file_type, uploaded_date, url, crawl_job_id, generated_at }
      );
    },

    async sweepInterrupted(terminalStates) {
      const db = await getDb();
      await db.query(
        `
      FOR r IN ${COLLECTION}
        FILTER r.conversion != null
          && r.conversion.status != null
          && r.conversion.status NOT IN @terminal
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
  return store;
}

module.exports = { createCrawlConversionStore };
