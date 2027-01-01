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
// The three okf_repositories ops BOTH conversion writers share (the queued
// write's RETURN OLD snapshot, the durable source_documents upsert, the
// duplicate-content gate query) — one implementation, moved verbatim from
// this file so the statement texts the gate-modeling mocks parse stay
// byte-identical.
const { createRepoConversionOps } = require('./repo-conversion-ops');

const COLLECTION = 'okf_repositories';

function createProducerDocumentsStore({ getDb }) {
  const {
    patchConversionReturningOld,
    upsertSourceDocuments,
    fetchDuplicateContentRow
  } = createRepoConversionOps({ getDb });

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
