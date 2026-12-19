'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The ArangoDB evaluation-context-store adapter (MR 4k of the hexagonal
<<<<<<< HEAD
// carry-over, #2711) — the queries moved VERBATIM from
// services/evaluation-context-service.js; the through-shim suites
=======
// carry-over, #2711) — the queries moved VERBATIM from the wiring that the
// barrel's evaluationContextService() now composes; the through-shim suites
>>>>>>> origin/main
// sequence mockDb.query responses by call order, so the op ORDER is part
// of the contract. CLASSIFICATION RULE: absence is a RETURNED null (the
// strict document read, classified by the canonical isArangoNotFound —
// the ./absence twin rule); the guarded replace
// classifies the revision conflict as a thrown Error{code:'STORE_CONFLICT'}
// with the cause attached (the version-store convention) — the domain
// maps it to 409 CONTEXT_MODIFIED; everything else THROWS.

<<<<<<< HEAD
const { isArangoConflict, isArangoNotFound } = require('./absence');
=======
const { isArangoConflict, createCollectionIfAbsent, fetchDocOrNull } = require('./absence');
>>>>>>> origin/main

const COLLECTION = 'okf_evaluation_contexts';

function createEvaluationContextStore({ getDb }) {
<<<<<<< HEAD
  // No runtime DDL (#2457): the migrate tier is the collection's only
  // creator, and the boot schema gate (db/collections.js) refuses a
  // misprovisioned deployment by name. The serving credential holds no
  // DDL rights, so an ensure here would fail at request time instead.
  async function saveDoc(doc) {
    const db = await getDb();
    const col = db.collection(COLLECTION);
=======
  let _ensured = false;
  async function ensureCollection(db) {
    // Once per process: the listing inside createCollectionIfAbsent is not
    // free, and every read on this store would pay it.
    if (!_ensured) {
      await createCollectionIfAbsent(db, COLLECTION);
      _ensured = true;
    }
    return db.collection(COLLECTION);
  }

  async function saveDoc(doc) {
    const db = await getDb();
    const col = await ensureCollection(db);
>>>>>>> origin/main
    await col.save(doc);
  }

  async function getDoc(id) {
    const db = await getDb();
<<<<<<< HEAD
    const col = db.collection(COLLECTION);
    try {
      return await col.document(id);
    } catch (err) {
      // The canonical absence classifier (the ./absence twin rule): a
      // miss answers null and the domain throws CONTEXT_NOT_FOUND; a real
      // fault still throws.
      if (isArangoNotFound(err)) {
        return null;
      }
      throw err;
    }
=======
    await ensureCollection(db);
    // The canonical absence classifier (the ./absence twin rule): a miss
    // answers null and the domain throws CONTEXT_NOT_FOUND; a real fault
    // still throws.
    return fetchDocOrNull(db, COLLECTION, id);
>>>>>>> origin/main
  }

  async function replaceDoc(id, doc) {
    const db = await getDb();
    const col = db.collection(COLLECTION);
    try {
      await col.replace(id, doc, { ignoreRevs: false });
    } catch (err) {
      if (isArangoConflict(err)) {
        const e = new Error('evaluation context ' + id + ' was modified by another writer');
        e.code = 'STORE_CONFLICT';
        e.cause = err;
        throw e;
      }
      throw err;
    }
  }

  async function removeDoc(id) {
    const db = await getDb();
    await db.collection(COLLECTION).remove(id);
  }

  async function listDocs() {
    const db = await getDb();
<<<<<<< HEAD
=======
    await ensureCollection(db);
>>>>>>> origin/main
    // `@@collection` is a COLLECTION-NAME bind parameter: the engine reads its
    // value under the key `@collection` — the sigil stays in the key. The key
    // `collection` leaves the placeholder empty and the engine refuses the
    // whole query ("no value specified for declared bind parameter
    // '@collection'") — measured live on 2026-11-22, which answered HTTP 500
    // on this endpoint while every unit test was green.
    const cursor = await db.query('FOR c IN @@collection SORT c.created_at DESC RETURN c', {
      '@collection': COLLECTION
    });
    const rows = await cursor.all();
    return rows;
  }

  async function headVersions(repoIds) {
    const db = await getDb();
    const ids = (repoIds || []).filter(Boolean);
    const out = new Map();
    if (!ids.length) return out;
    const cursor = await db.query(
      'FOR r IN okf_repositories FILTER r._key IN @ids ' +
        'RETURN { repo_id: r._key, head_version: r.head ? r.head.version : null }',
      { ids }
    );
    for (const row of (await cursor.all()) || []) {
      if (row && row.repo_id) out.set(row.repo_id, row.head_version === undefined ? null : row.head_version);
    }
    return out;
  }

  async function fetchRepoDocs() {
    const db = await getDb();
    const rows = await (
      await db.query(
        'FOR r IN okf_repositories FILTER r.deleted_at == null SORT r.name ASC ' +
          "RETURN KEEP(r, ['repo_id', 'name', 'domain', 'version', 'acl'])"
      )
    ).all();
    return rows;
  }

  async function fetchBoundSuites(id, kinds) {
    const db = await getDb();
    const bound = await (
      await db.query(
        'FOR d IN okf_head_test_runs FILTER d.payload && d.payload.context && d.payload.context.id == @id ' +
          'FILTER d.kind IN @kinds ' +
          'SORT d.created_at DESC LIMIT 50 RETURN KEEP(d, ["_key", "kind", "suite_key", "name"])',
        { id, kinds }
      )
    ).all();
    return bound;
  }

  return { saveDoc, getDoc, replaceDoc, removeDoc, listDocs, headVersions, fetchRepoDocs, fetchBoundSuites };
}

module.exports = { createEvaluationContextStore };
