'use strict';

// The arangodb backing-file-store adapter (MR 4g of the hexagonal
// carry-over, #2711). Every query text moved VERBATIM from
// services/backing-file-service.js — the multi-line statement shapes
// included (the through-shim suites route the arango mock by statement
// shape). Absence on the repo-doc read via the adapter-local twin
// (./absence.js — the C3 rule; the legacy import was
// services/arango-errors, same body, see the twin rule there).

const { assertPort } = require('../../domain/port-check');
const { isArangoNotFound } = require('./absence');

const COLLECTION = 'okf_repositories';

function createBackingFileStore({ getDb }) {
  const store = {
    async listFilesByRepoId(repoId) {
      const db = await getDb();
      return await (
        await db.query(
          `FOR f IN files FILTER f.repo_id == @repo_id RETURN {file_id: f.file_id, file_name: f.file_name,
        is_bundle: f.is_bundle, dataprep: f.dataprep}`,
          { repo_id: repoId }
        )
      ).all();
    },

    async listFilesByOkfRepoId(repoId) {
      const db = await getDb();
      return await (
        await db.query(
          `FOR f IN files FILTER f.okf_repo_id == @repo_id RETURN {file_id: f.file_id, file_name: f.file_name,
        is_bundle: f.is_bundle, dataprep: f.dataprep}`,
          { repo_id: repoId }
        )
      ).all();
    },

    async fetchRepoDoc(repoId) {
      const db = await getDb();
      try {
        return await db.collection(COLLECTION).document(repoId);
      } catch (err) {
        if (!isArangoNotFound(err)) throw err;
        return null;
      }
    },

    async findFileById(fileId) {
      const db = await getDb();
      return await (
        await db.query(
          `FOR f IN files FILTER f.file_id == @fid LIMIT 1 RETURN {file_id: f.file_id,
        file_name: f.file_name, is_bundle: f.is_bundle, dataprep: f.dataprep}`,
          { fid: fileId }
        )
      ).all();
    },

    async otherLiveRepo(repoId, fileId) {
      const db = await getDb();
      const cursor = await db.query(
        `FOR r IN ${COLLECTION}
         FILTER r.deleted_at == null && r.repo_id != @repo_id
         FILTER (LENGTH(r.source_documents || []) != 0)
         FOR s IN r.source_documents
           FILTER s.file_id == @file_id
         RETURN r.repo_id`,
        { repo_id: repoId, file_id: fileId }
      );
      const rows = await cursor.all();
      return rows.length ? rows[0].repo_id : null;
    },

    async clearOkfRepoStamp(repoId, fileId) {
      const db = await getDb();
      // arangojs cursors are lazy — the query does not execute until consumed,
      // so the .all() is load-bearing, not decoration.
      const updated = await (
        await db.query(
          `FOR f IN files FILTER f.file_id == @file_id && f.okf_repo_id == @repo_id
           UPDATE f WITH { okf_repo_id: null } IN files RETURN LENGTH(f)`,
          { file_id: fileId, repo_id: repoId }
        )
      ).all();
      return updated ? updated.length : 0;
    }
  };
  assertPort(store, 'backing-file-store', [
    'listFilesByRepoId',
    'listFilesByOkfRepoId',
    'fetchRepoDoc',
    'findFileById',
    'otherLiveRepo',
    'clearOkfRepoStamp'
  ]);
  return store;
}

module.exports = { createBackingFileStore };
