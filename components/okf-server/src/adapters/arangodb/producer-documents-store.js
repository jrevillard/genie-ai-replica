'use strict';

const { assertPort } = require('../../domain/port-check');
const { PORT_MEMBERS } = require('../../ports/producer-documents-store');

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The ArangoDB producer-documents-store adapter (MR 4l of the hexagonal
// carry-over, #2711) — the queries moved VERBATIM from
// services/producer-service.js (the legacy shim, deleted in #3207); the
// producer-documents suite sequences
// mockDb.query responses by call order, so the op ORDER is part of the
// contract. CLASSIFICATION RULE: absence is a RETURNED null/false (the
// canonical isArangoNotFound verdict); the failure vocabulary
// (SOURCE_REPO_VANISHED / SOURCE_STAMP_FAILED) is the DOMAIN's; a real
// fault THROWS.

const { isArangoNotFound } = require('./absence');

const COLLECTION = 'okf_repositories';

function createProducerDocumentsStore({ getDb }) {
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

  async function closeConversionIfOwned(repoId, startedAt, patch, restore, now) {
    const db = await getDb();
    const cursor = await db.query(
      `LET doc = DOCUMENT(${COLLECTION}, @repo_id)
       FILTER doc != null
       FILTER doc.conversion != null && doc.conversion.status == 'queued' && doc.conversion.started_at == @startedAt
       UPDATE doc WITH { conversion: @patch, updated_at: @now } IN ${COLLECTION}
       OPTIONS { mergeObjects: @mergeObjects }
       RETURN 1`,
      { repo_id: repoId, patch, now, startedAt, mergeObjects: !restore }
    );
    const rows = await cursor.all();
    return !!(rows && rows.length);
  }

  async function patchConversion(repoId, patch, now) {
    const db = await getDb();
    await db.query(
      `LET doc = DOCUMENT(${COLLECTION}, @repo_id)
       FILTER doc != null
       UPDATE doc WITH { conversion: @patch, updated_at: @now } IN ${COLLECTION}`,
      { repo_id: repoId || '', patch, now }
    );
  }

  async function fetchRepoDoc(repoId) {
    const db = await getDb();
    let repo = null;
    try {
      repo = await db.collection(COLLECTION).document(repoId);
    } catch (err) {
      if (!isArangoNotFound(err)) throw err;
    }
    return repo;
  }

  async function repoDocExists(key) {
    const db = await getDb();
    try {
      return !!(await db.collection(COLLECTION).document(key));
    } catch {
      return false; // tombstoned/gone — the stale-stamp self-heal
    }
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

  async function probeConnection() {
    await getDb();
  }

  const store = {
    probeConnection,
    patchConversionReturningOld,
    closeConversionIfOwned,
    patchConversion,
    fetchRepoDoc,
    repoDocExists,
    upsertSourceDocuments,
    fetchDuplicateContentRow
  };
  assertPort(store, 'producer-documents-store', PORT_MEMBERS);
  return store;
}

module.exports = { createProducerDocumentsStore };
