// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Shared ArangoDB error classifiers (Story 2.9.2 review fix — was duplicated
// verbatim in concept-meta-service and pii-service). STRICT matching by
// errorNum/code only: message-regex matching (/no match|not found/i) classified
// transient infrastructure failures (collection-not-found, gateway
// route-not-found) as document-absent, masking outages as creates.

/**
 * arangojs "not found" — the row simply is not there. This is a NORMAL
 * application outcome, not a fault.
 *
 * MEASURED against the live driver (arangojs 10.1.2, ArangoDB):
 *
 *   collection.document('MISSING_KEY') -> errorNum 1202, code 404
 *   collection('nope').document('x')   -> errorNum 1203, code 404
 *
 * And encoded in the fixtures of concept-meta-service.test.js (which cannot be
 * reproduced locally — firstExample was REMOVED in arangojs 10, so its throw
 * cannot be provoked from this driver):
 *
 *   collection.firstExample(no match)  -> ArangoError 'no match', errorNum 1204
 *
 * So TWO codes mean "absent": 1202 (document not found) and 1204 (a query
 * matched nothing). Both are genuine, and 1204 must stay.
 *
 * WHY errorNum IS NOW AUTHORITATIVE, AND WHY THAT MATTERS (!1072):
 * 1202 (row absent), 1204 (no match) and 1203 (COLLECTION absent) all arrive
 * with `code === 404`, so keying on the HTTP status alone cannot tell them
 * apart — it classifies a missing COLLECTION as "document absent". That is
 * precisely the masking this file's header warns about, reintroduced through a
 * different key: 18 call sites do `if (!isArangoNotFound(err)) throw err` /
 * `if (isArangoNotFound(err)) return null`, so a collection-level fault would be
 * reported to every caller as "no row" — an outage silently rendered as an
 * empty result. 1203 is excluded below, and the status is used only as a
 * fallback for driver errors that carry no errorNum at all.
 *
 * ARANGODB 3.12 (Quran Core import, 2026-11-02, live-reproduced on the local
 * build): the 3.12 server reimplemented the simple-query API, and a
 * firstExample miss now answers errorNum **404** with errorMessage 'no match'
 * — the 3.11 server answered errorNum 1204 for the SAME call (the shape the
 * fixtures above pin). errorNum 404 alone is NOT trusted — a missing
 * collection or a wrong route can carry it too — so the verdict needs BOTH
 * the echoed 404 AND the server's own 'no match' errorMessage. 1203 keeps its
 * own errorNum and stays excluded.
 */
// ABSENCE CLASSIFIER (DW-433 / #1163): the errorNum semantics — measured
// above — have ONE owner, shared/lib/arango-absence.js (its deep import
// lives in the legacy-path shim's build(): this factory receives the pair
// injected). This file keeps only its
// no-errorNum arm, the STATUS fallback, where it deliberately diverges from
// the canonical (there, a bare 404 without the server's 'no match' message
// stays a fault). repository-service.js ARANGO_NOT_FOUND / notFoundAsNull
// remains the OLDER, LAXER control-flow twin (bare 404 and /not found/i
// count), kept deliberately for the registry CRUD paths.
//
// Leaf wave L13 (#2711): the classifier family leaves services/ as a pure
// domain factory. The canonical absence pair (shared-lib/arango-absence —
// the ONE owner of the errorNum semantics per the header) injects at
// first touch, the same injection the ceiling's parsePositiveInt takes;
// the transient classes stay a DOMAIN-internal import (C1-legal). Every
// predicate here is pure over its argument — no state, no world.
const { isRetriableUpstreamError, RETRIABLE_STATUS } = require('./model-config/llm-transient-errors');

function createArangoErrors({ isExpectedAbsence, hasNotFoundStatus }) {
  function isArangoNotFound(err) {
    if (!err) return false;
    if (err.errorNum != null) return isExpectedAbsence(err);
    // No errorNum (raw HTTP, or a driver-level error): fall back to the status.
    return hasNotFoundStatus(err);
  }

  /** COLLECTION-level absence (errorNum 1203 — arangojs COLLECTION_NOT_FOUND,
   * also VIEW_NOT_FOUND): the named collection or view does not exist.
   * Deliberately NOT part of isArangoNotFound: for the document-absent call
   * sites a missing collection is a FAULT (the masking this file's header
   * warns about), so 1203 stays excluded there. This twin exists for the call
   * sites where collection absence is an EXPECTED state — the graph endpoint
   * rewrite over a fresh / never-ingested repo's not-yet-created edge
   * collections is the live case. Verified live (2026-11-03, the settle wedge):
   * a query naming a missing collection raises ArangoError errorNum 1203,
   * message 'collection or view not found'. THE CALL SITE decides whether
   * collection absence is expected (continue) or a fault (throw) — this
   * predicate only classifies. */
  function isArangoCollectionNotFound(err) {
    return !!(err && err.errorNum === 1203);
  }

  /** Unique-constraint violation (errorNum 1210/1185 or HTTP 409) - the
   * unique-index race guard. A bare HTTP 409 is only consulted when the
   * driver gave no errorNum: a 1200 revision conflict or a 1205 locked
   * collection is a different fault. Twin of the adapter copy in
   * src/adapters/arangodb/absence.js - the two must classify identically. */
  function isArangoUniqueViolation(err) {
    if (!err) return false;
    const n = err.errorNum != null ? Number(err.errorNum) : null;
    if (n != null) return n === 1210 || n === 1185;
    return err.code === 409 || err.statusCode === 409;
  }

  /** Concurrent-modification conflict (errorNum 1200, HTTP 409) — the
   * optimistic-concurrency (`ignoreRevs: false`) precondition guard. ONLY to be
   * tested against driver errors from collection writes, never app-level 409s. */
  function isArangoConflict(err) {
    return !!(err && (err.errorNum === 1200 || err.code === 409 || err.statusCode === 409));
  }

  /** Connection-class failure: the request (very likely) never reached the
   * server, the response never came back, or the server answered with a
   * transient gateway status — the operation's effect is UNKNOWN, and for
   * idempotent statements safe to retry. DELEGATES the shared transient
   * classes (socket codes, 429/502/503/504 response statuses, the abort
   * message regexes) to the in-component home llm-transient-errors.js — one
   * home per transient class — and adds only the DB-side extras. THIS file's
   * own additions match strictly on err.code / numeric status (a message that
   * merely contains a code word is not evidence of a transport failure); the
   * ONE message-regex exception is the shared classifier's own, learned from
   * the live stream-abort incident and owned by llm-transient-errors.js. The
   * cross-component consolidation into shared/lib is a separate step. */
  const EXTRA_CONNECTION_CODES = new Set(['ENOTFOUND', 'EHOSTUNREACH', 'EAI_AGAIN']);
  function isConnectionError(err) {
    if (!err) return false;
    if (err.name === 'AbortError') return true;
    if (isRetriableUpstreamError(err)) return true;
    if (err.code && EXTRA_CONNECTION_CODES.has(String(err.code).toUpperCase())) return true;
    // The status travels in different fields depending on the layer: axios
    // puts it on err.response.status, the arangojs driver on err.code
    // (ArangoError{errorNum, code:503}) or err.response.statusCode
    // (HttpError{code:502, response:{statusCode:502}}). Scan every candidate —
    // a present-but-statusless response must not short-circuit the chain.
    const candidates = [err.response?.status, err.response?.statusCode, err.status, err.statusCode, err.code];
    return candidates.some((s) => typeof s === 'number' && RETRIABLE_STATUS.has(s));
  }

  /** Document-lock timeout — the concurrent-writer contention class (#2536,
   * live 2026-12-11: "AQL: timeout waiting to lock key ... [UpdateNode]").
   * Deliberately a NARROW message match, and an honest exception to this
   * file's strict-errorNum rule: no stable errorNum for this class is on
   * record (the incident's ArangoError carries the class in the server's own
   * message; the number was not captured), and the failure direction is
   * benign — a misclassification only changes the HTTP status of an
   * ALREADY-failing request (409 instead of 500), never fabricates a
   * success (the masking the header warns about was absence-classification:
   * an outage read as "no rows"). The regex is literal — the server names
   * the class. */
  function isArangoLockTimeout(err) {
    return !!(err && typeof err.message === 'string' && /timeout waiting to lock/i.test(err.message));
  }
  return {
    isArangoNotFound,
    isArangoCollectionNotFound,
    isArangoUniqueViolation,
    isArangoConflict,
    isArangoLockTimeout,
    isConnectionError
  };
}

module.exports = { createArangoErrors };
