'use strict';

// Lazy Proxy shim at the LEGACY path (leaf wave L13, #2711) — the
// classifier family's DOMAIN factory lives in
// src/domain/arango-errors.js; the full design commentary (the measured
// errorNum semantics and the masking history) follows, verbatim from the
// pre-move module.
//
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
// above — have ONE owner, shared/lib/arango-absence.js (deep import below:
// this component never loads the shared barrel). This file keeps only its
// no-errorNum arm, the STATUS fallback, where it deliberately diverges from
// the canonical (there, a bare 404 without the server's 'no match' message
// stays a fault). repository-service.js ARANGO_NOT_FOUND / notFoundAsNull
// remains the OLDER, LAXER control-flow twin (bare 404 and /not found/i
// count), kept deliberately for the registry CRUD paths.
//
// Doctrine (24 prior slices): lazy then-guard, write-through MUTABLE
// STATIC_VALUES (none here — every legacy export is a function), ownKeys
// dedupe, gOPD VALUE descriptors, NO bind in the get trap — and ONE
// composed instance per process. The deps inject at first touch: the
// canonical absence pair from shared-lib/arango-absence (the ONE owner
// of the errorNum semantics — the deep import the header mandates).

const STATIC_VALUES = {};
let cached = null;
const promote = (name) =>
  function () {
    const { svc } = build();
    return svc[name].apply(svc, arguments);
  };

function build() {
  if (cached) return cached;
  const { isExpectedAbsence, hasNotFoundStatus } = require('../shared-lib/arango-absence');
  const { createArangoErrors } = require('../src/domain/arango-errors');
  const svc = createArangoErrors({ isExpectedAbsence, hasNotFoundStatus });
  Object.assign(STATIC_VALUES, {
    isArangoNotFound: promote('isArangoNotFound'),
    isArangoCollectionNotFound: promote('isArangoCollectionNotFound'),
    isArangoUniqueViolation: promote('isArangoUniqueViolation'),
    isArangoConflict: promote('isArangoConflict'),
    isArangoLockTimeout: promote('isArangoLockTimeout'),
    isConnectionError: promote('isConnectionError')
  });
  cached = { svc };
  return cached;
}

const proxy = new Proxy(
  {},
  {
    get(target, prop) {
      if (prop === 'util.inspect.custom' || prop === '__esModule') return undefined;
      build();
      if (prop in STATIC_VALUES) return STATIC_VALUES[prop];
      const { svc } = cached;
      if (prop in svc) return svc[prop];
      return undefined;
    },
    set(target, prop, value) {
      // write-through: jest.spyOn / manual rewrites land in STATIC_VALUES so
      // later reads see them.
      build();
      STATIC_VALUES[prop] = value;
      return true;
    },
    has(target, prop) {
      build();
      if (prop in STATIC_VALUES) return true;
      return prop in cached.svc;
    },
    ownKeys() {
      build();
      return [...new Set([...Reflect.ownKeys(STATIC_VALUES), ...Reflect.ownKeys(cached.svc)])];
    },
    getOwnPropertyDescriptor(target, prop) {
      build();
      if (prop in STATIC_VALUES) {
        return { value: STATIC_VALUES[prop], writable: true, enumerable: true, configurable: true };
      }
      if (cached && prop in cached.svc) {
        return { value: cached.svc[prop], writable: true, enumerable: true, configurable: true };
      }
      return undefined;
    }
  }
);
module.exports = proxy;
