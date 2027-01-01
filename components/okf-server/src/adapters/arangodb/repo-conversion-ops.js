'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The SHARED okf_repositories record/source ops — the three AQL statements
// BOTH conversion writers need (the documents import since the hexagon's
// MR 4l, the crawl import since issue #1791 entered the same source model):
//
//   patchConversionReturningOld — the queued write + the RETURN OLD snapshot
//     a refused start restores;
//   upsertSourceDocuments      — the durable source_documents[] list the
//     DUPLICATE_CONTENT gate and the SOURCES-BUSY lifecycle gate read;
//   fetchDuplicateContentRow   — the gate query itself.
//
// The query texts moved VERBATIM from services/producer-documents-store.js
// (the hexagonal carry-over, #2711): the producer suite sequences responses
// by CALL ORDER and the gate-modeling mocks parse the STATEMENT TEXT, so a
// paraphrase would break every suite that pins the contract. Absence is a
// RETURNED null/false (the canonical isArangoNotFound verdict); every op
// THROWS on a real fault — the domain owns the failure vocabulary.

const COLLECTION = 'okf_repositories';

function createRepoConversionOps({ getDb }) {
  async function patchConversionReturningOld(repoId, patch, now) {
    const db = await getDb();
    const cursor = await db.query(
      `LET doc = DOCUMENT(${COLLECTION}, @repo_id)
       FILTER doc != null
       UPDATE doc WITH { conversion: @patch, updated_at: @now } IN ${COLLECTION}
       RETURN OLD.conversion`,
      { repo_id: repoId, patch, now }
    );
    const rows = await cursor.all();
    const previous = rows && rows[0];
    return previous === undefined ? null : previous;
  }

  async function upsertSourceDocuments(repoId, fileIds, docs, now) {
    const db = await getDb();
    const written = await db.query(
      `LET doc = DOCUMENT(${COLLECTION}, @repo_id)
       FILTER doc != null
       LET kept = (
         FOR s IN (doc.source_documents || [])
           FILTER s.file_id NOT IN @file_ids
           RETURN s
       )
       UPDATE doc WITH {
         source_documents: APPEND(kept, @docs),
         updated_at: @now
       } IN ${COLLECTION}
       RETURN 1`,
      { repo_id: repoId, now, file_ids: fileIds, docs }
    );
    const rows = await written.all();
    return !!(rows && rows.length);
  }

  async function fetchDuplicateContentRow(repoId, hashes) {
    const db = await getDb();
    const dupRows = await db.query(
      `FOR r IN ${COLLECTION}
         FILTER r.deleted_at == null AND r.repo_id != @rid AND r.lifecycle_state != 'retracted'
         LET dupFiles = (
           FOR s IN (r.source_documents || [])
             FILTER s.file_hash != null AND POSITION(@hashes, s.file_hash)
             RETURN {file_id: s.file_id, file_name: s.file_name}
         )
         FILTER LENGTH(dupFiles) > 0
         SORT r.created_at
         LIMIT 1
         RETURN {repo_id: r.repo_id, name: r.name, dupFiles}`,
      { rid: repoId, hashes }
    );
    return (await dupRows.all())[0];
  }

  return { patchConversionReturningOld, upsertSourceDocuments, fetchDuplicateContentRow };
}

module.exports = { createRepoConversionOps };
