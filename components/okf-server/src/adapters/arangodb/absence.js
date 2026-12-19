'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// ArangoDB error-class twins for the adapter tool dir (MR 4c founded this
// file with the STRICT absence classifier; MR 4e adds the conflict class).
// C3 forbids an adapter importing anything beyond ports/, domain/ and its
// own tool directory — so the classifiers the legacy modules took from
// okf-server/services/arango-errors.js (which delegates to
// shared/lib/arango-absence.js) travel here VERBATIM.
//
// TWIN RULE (lockstep edit): shared/lib/arango-absence.js is canonical;
// okf-server/services/arango-errors.js is the control-flow owner; THIS file
// is the adapter-local copy for src/adapters/arangodb/*. A semantic change
// to any of them must be found-and-fixed in all three — the same lockstep
// rule repository-store.js documents for its LAX twin (ARANGO_NOT_FOUND).
// The #1350 unification item absorbs these copies when the adapters grow a
// shared tool layer.

function isExpectedAbsence(error) {
  if (!error) return false;
  if (error.errorNum === 1202 || error.errorNum === 1204) return true;
  // ArangoDB 3.12 reimplemented the simple-query API: a firstExample miss
  // answers errorNum 404 with errorMessage 'no match' (the 3.11 server
  // answered 1204 — live-reproduced on the local build, Quran Core import
  // 2026-11-02). 404 alone is NOT absence (a missing collection or route can
  // carry it) — the verdict needs the server's own 'no match' message too.
  if (
    error.errorNum === 404 &&
    String(error.message || '')
      .trim()
      .toLowerCase() === 'no match'
  ) {
    return true;
  }
  if (error.errorNum != null) return false; // 1203 and friends are real faults
  return (
    String(error.message || '')
      .trim()
      .toLowerCase() === 'no match'
  );
}

function hasNotFoundStatus(error) {
  return !!error && (error.statusCode === 404 || error.code === 404);
}

/**
 * arangojs "not found" — the row simply is not there. This is a NORMAL
 * application outcome, not a fault. The errorNum'd verdict delegates to
 * isExpectedAbsence (the canonical's body, inlined); the no-errorNum arm
 * falls back to the bare status, exactly as services/arango-errors.js does.
 */
function isArangoNotFound(err) {
  if (!err) return false;
  if (err.errorNum != null) return isExpectedAbsence(err);
  // No errorNum (raw HTTP, or a driver-level error): fall back to the status.
  return hasNotFoundStatus(err);
}

/**
 * Concurrent-modification conflict (errorNum 1200, HTTP 409) — the
 * optimistic-concurrency (`ignoreRevs: false`) precondition guard. ONLY to be
 * tested against driver errors from collection writes, never app-level 409s.
 * Verbatim twin of services/arango-errors.js isArangoConflict.
 */
function isArangoConflict(err) {
  return !!(err && (err.errorNum === 1200 || err.code === 409 || err.statusCode === 409));
}

/**
 * COLLECTION-level absence (errorNum 1203 — arangojs COLLECTION_NOT_FOUND,
 * also VIEW_NOT_FOUND): the named collection or view does not exist.
 * Deliberately NOT part of isArangoNotFound (a missing collection is a FAULT
 * for the document-absent call sites); the graph endpoint rewrite is the call
 * site where collection absence is EXPECTED (a fresh / never-ingested repo).
 * Verbatim twin of services/arango-errors.js isArangoCollectionNotFound
 * (MR 4h adds it to this tool dir; the twin rule above applies).
 */
function isArangoCollectionNotFound(err) {
  return !!(err && err.errorNum === 1203);
}

/**
 * Unique-constraint violation (errorNum 1210/1185 or HTTP 409) — the
<<<<<<< HEAD
 * unique-index race guard. Verbatim twin of services/arango-errors.js
=======
 * unique-index race guard. Verbatim twin of src/domain/arango-errors.js
>>>>>>> origin/main
 * isArangoUniqueViolation (MR 4i adds it to this tool dir; the twin rule
 * above applies).
 */
function isArangoUniqueViolation(err) {
<<<<<<< HEAD
  return !!(err && (err.errorNum === 1210 || err.errorNum === 1185 || err.code === 409));
}

module.exports = { isArangoNotFound, isArangoConflict, isArangoCollectionNotFound, isArangoUniqueViolation };
=======
  if (!err) return false;
  // Normalized: a driver that stringifies the code ('1210') is the same race.
  const n = err.errorNum != null ? Number(err.errorNum) : null;
  // A 409 with an errorNum that is NOT a unique violation (1200 revision
  // conflict, 1205 collection locked) is a different fault: the status is
  // only consulted when the driver gave no errorNum at all.
  if (n != null) return n === 1210 || n === 1185;
  return err.code === 409 || err.statusCode === 409;
}

/**
 * Duplicate collection (errorNum 1207, which rides HTTP 409 - a bare 409
 * without 1207 is NOT treated as a duplicate) on a createCollection
 * race: another request created it first, which is fine. NO twin exists in
 * services/arango-errors.js or shared/lib today - this is the adapter tool
 * dir's own rule (the ensure-first stores share it). Any other error is
 * real and must propagate.
 */
function isDuplicateCollection(err) {
  return !!(err && Number(err.errorNum || err.code) === 1207);
}

/**
 * A missing graph definition answers errorNum 1924 (riding HTTP 404) on both
 * the graph handle and the gharial route. isArangoNotFound deliberately covers
 * only the document-level absence, so the graph spelling is classified here.
 */
function isGraphGone(err) {
  return isArangoNotFound(err) || !!(err && err.errorNum === 1924);
}

/**
 * Document read that maps absence to null and rethrows everything else -
 * the fetch-then-classify copy the arangodb stores share, in one place.
 * A store whose read projects or classifies differently keeps its own (the
 * list here would go stale - grep the adapters). The driver call shape stays exactly
 * `db.collection(collection).document(id)` (the through-shim suites route
 * the arango mock by statement shape).
 *
 * @param {object} db the arango db handle
 * @param {string} collection
 * @param {string} id
 * @returns {Promise<object|null>}
 */
async function fetchDocOrNull(db, collection, id) {
  try {
    return await db.collection(collection).document(id);
  } catch (err) {
    if (!isArangoNotFound(err)) throw err;
    return null;
  }
}

/**
 * Ensure a collection exists, tolerating the create race - the ONE rule the
 * ensure-first stores share. Answers whether THIS call created it (the
 * ..._collection_created log reads that), never whether it exists.
 *
 * @param {object} db
 * @param {string} name
 * @returns {Promise<boolean>} true when this call created the collection
 */
async function createCollectionIfAbsent(db, name) {
  const existing = new Set((await db.listCollections()).map((c) => c.name));
  if (existing.has(name)) return false;
  try {
    await db.createCollection(name);
    return true;
  } catch (err) {
    // a concurrent first request created it - any other failure propagates
    if (!isDuplicateCollection(err)) throw err;
    return false;
  }
}

module.exports = {
  isArangoNotFound,
  isArangoConflict,
  isArangoCollectionNotFound,
  isGraphGone,
  isArangoUniqueViolation,
  isDuplicateCollection,
  fetchDocOrNull,
  createCollectionIfAbsent
};
>>>>>>> origin/main
