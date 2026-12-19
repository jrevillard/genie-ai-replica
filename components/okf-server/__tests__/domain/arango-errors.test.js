'use strict';

// Seam suite for the DOMAIN arango-errors factory (leaf wave L13, #2711).
// Requires the real factory directly and injects the canonical absence
// pair (shared-lib/arango-absence at the shim boundary) as fakes — the
// delegation contract is the thing this suite pins: WHICH arm of each
// predicate delegates, and which classes are decided locally. The
// measured errorNum semantics in the factory header stay with the legacy
// suite through the shim.

const { createArangoErrors } = require('../../src/domain/arango-errors');

function make({ expectedAbsence, notFoundStatus } = {}) {
  const calls = { expected: [], status: [] };
  const svc = createArangoErrors({
    // The default mirror of the CANONICAL owner's verdict: every errorNum
    // is expected absence EXCEPT 1203 — the exclusion lives in the shared
    // pair, not in this factory (the factory only delegates).
    isExpectedAbsence: (err) => {
      calls.expected.push(err);
      if (expectedAbsence !== undefined) return expectedAbsence;
      return err.errorNum !== 1203;
    },
    hasNotFoundStatus: (err) => {
      calls.status.push(err);
      return notFoundStatus !== undefined ? notFoundStatus : true;
    }
  });
  return { svc, calls };
}

describe('arango-errors domain factory (L13)', () => {
  test('document absence delegates ONLY the errorNum arm to the canonical owner; 1203 stays a collection fault', () => {
    const { svc, calls } = make();
    expect(svc.isArangoNotFound({ errorNum: 1202, code: 404 })).toBe(true);
    expect(svc.isArangoNotFound({ errorNum: 1204 })).toBe(true);
    expect(calls.expected).toHaveLength(2); // both delegated, errorNum side
    expect(calls.status).toHaveLength(0); // the status arm never fired
    // 1203 (COLLECTION_NOT_FOUND) is EXCLUDED from document absence — the
    // masking the header warns about — but the exclusion lives in the
    // canonical pair: the factory DELEGATED the 1203 error (it reached the
    // injected predicate) rather than special-casing it locally.
    expect(svc.isArangoNotFound({ errorNum: 1203, code: 404 })).toBe(false);
    expect(calls.expected.some((e) => e.errorNum === 1203)).toBe(true);
    expect(svc.isArangoCollectionNotFound({ errorNum: 1203 })).toBe(true);
    expect(svc.isArangoCollectionNotFound({ errorNum: 1202 })).toBe(false);
  });

  test('falsy error and the no-errorNum arm behave both ways', () => {
    // A falsy error is never absent (the !err guard precedes delegation).
    const { svc, calls } = make({ expectedAbsence: false });
    expect(svc.isArangoNotFound(null)).toBe(false);
    expect(calls.expected).toHaveLength(0);
    // No errorNum (raw HTTP / driver-level): the status fallback decides —
    // and its verdict is the verdict.
    expect(svc.isArangoNotFound({ code: 404 })).toBe(true);
    expect(calls.status).toHaveLength(1);
    const neg = make({ notFoundStatus: false });
    expect(neg.svc.isArangoNotFound({ code: 404 })).toBe(false);
    expect(neg.svc.isArangoNotFound({ response: { statusCode: 404 } })).toBe(false);
  });

  test('unique violations and conflicts classify by number or status, locally', () => {
    const { svc } = make({ expectedAbsence: false, notFoundStatus: false });
    expect(svc.isArangoUniqueViolation({ errorNum: 1210 })).toBe(true);
    expect(svc.isArangoUniqueViolation({ errorNum: 1185 })).toBe(true);
    expect(svc.isArangoUniqueViolation({ code: 409 })).toBe(true);
    // the adapter twin (src/adapters/arangodb/absence.js) classifies a bare
    // statusCode 409 the same way; the two must not diverge
    expect(svc.isArangoUniqueViolation({ statusCode: 409 })).toBe(true);
    expect(svc.isArangoUniqueViolation({ errorNum: 1202 })).toBe(false);
    expect(svc.isArangoConflict({ errorNum: 1200 })).toBe(true);
    expect(svc.isArangoConflict({ code: 409 })).toBe(true);
    expect(svc.isArangoConflict({ statusCode: 409 })).toBe(true);
    expect(svc.isArangoConflict({ errorNum: 1210 })).toBe(false);
  });

  test('the lock-timeout class is the narrow server-message match (#2536)', () => {
    const { svc } = make();
    expect(svc.isArangoLockTimeout({ message: 'AQL: timeout waiting to lock key doc-1 [UpdateNode]' })).toBe(true);
    expect(svc.isArangoLockTimeout({ message: 'some other failure' })).toBe(false);
    expect(svc.isArangoLockTimeout({})).toBe(false);
    expect(svc.isArangoLockTimeout(null)).toBe(false);
  });

  test('connection classes: abort, transport codes, numeric retri statuses — never message words', () => {
    const { svc } = make();
    expect(svc.isConnectionError({ name: 'AbortError' })).toBe(true);
    expect(svc.isConnectionError({ code: 'ENOTFOUND' })).toBe(true);
    expect(svc.isConnectionError({ code: 'EHOSTUNREACH' })).toBe(true);
    expect(svc.isConnectionError({ code: 'EAI_AGAIN' })).toBe(true);
    // The status travels in different fields per layer — all candidates scan.
    expect(svc.isConnectionError({ response: { status: 503 } })).toBe(true);
    expect(svc.isConnectionError({ response: { statusCode: 502 } })).toBe(true);
    expect(svc.isConnectionError({ code: 503 })).toBe(true); // arangojs ArangoError shape
    expect(svc.isConnectionError({ status: 429 })).toBe(true);
    // A message that merely CONTAINS a code word is not evidence.
    expect(svc.isConnectionError({ message: 'gateway returned 503 somewhere' })).toBe(false);
    expect(svc.isConnectionError({ code: '400' })).toBe(false); // string, not the number
    expect(svc.isConnectionError(null)).toBe(false);
  });
});
