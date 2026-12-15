// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The STRICT ArangoDB absence classifier, as an ADAPTER-LOCAL twin (MR 4c,
// the hexagonal carry-over #2711). C3 forbids an adapter importing anything
// beyond ports/, domain/ and its own tool directory — so the classifier the
// legacy module took from okf-server/services/arango-errors.js (which
// delegates the errorNum'd verdict to shared/lib/arango-absence.js) travels
// here VERBATIM: both delegated predicates inlined unchanged, the no-errorNum
// status fallback composed exactly as the control-flow owner composes it.
//
// TWIN RULE (lockstep edit): shared/lib/arango-absence.js is canonical;
// okf-server/services/arango-errors.js is the control-flow owner; THIS file
// is the adapter-local copy for src/adapters/arangodb/*. A semantic change
// to any of them must be found-and-fixed in all three — the same lockstep
// rule repository-store.js documents for its LAX twin (ARANGO_NOT_FOUND).
// The #1350 unification item absorbs this copy when the adapters grow a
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

module.exports = { isArangoNotFound };
