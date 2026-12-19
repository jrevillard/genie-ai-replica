'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suite for the arangodb absence classifiers (#2899). These route
// every adapter's absence-vs-fault decision; a wrong verdict either masks a
// real fault as "row absent" (data loss spelled as success) or surfaces a
// normal absence as a 500. The deliberate exclusions are the contract:
// 1203 (collection not found) is NOT document absence, and 404 alone is not
// absence without the server's own 'no match' message.
const {
  isArangoNotFound,
  isArangoConflict,
  isArangoCollectionNotFound,
  isArangoUniqueViolation
} = require('../../src/adapters/arangodb/absence');

describe('adapters/arangodb absence classifiers', () => {
  test('isExpectedAbsence: the document-absence vocabulary only', () => {
    // 1202/1204 — the strict document misses
    expect(isArangoNotFound({ errorNum: 1202 })).toBe(true);
    expect(isArangoNotFound({ errorNum: 1204 })).toBe(true);
    // arangojs 3.12's firstExample miss: 404 + the server's own message
    expect(isArangoNotFound({ errorNum: 404, message: 'no match' })).toBe(true);
    expect(isArangoNotFound({ errorNum: 404, message: '  No Match  ' })).toBe(true);
    // 404 WITHOUT the message is NOT absence (a missing route carries 404 too)
    expect(isArangoNotFound({ errorNum: 404, message: 'route not found' })).toBe(false);
    // any other errorNum is a real fault
    expect(isArangoNotFound({ errorNum: 1203 })).toBe(false);
    expect(isArangoNotFound({ errorNum: 1210 })).toBe(false);
    expect(isArangoNotFound(null)).toBe(false);
    expect(isArangoNotFound(undefined)).toBe(false);
  });

  test('isArangoNotFound: delegates on errorNum, falls back to bare status without one', () => {
    // an errorNum'd verdict ALWAYS wins — even a 404 status with a non-absence errorNum
    expect(isArangoNotFound({ errorNum: 400, statusCode: 404 })).toBe(false);
    // driver-level errors carry no errorNum: the status decides
    expect(isArangoNotFound({ statusCode: 404 })).toBe(true);
    expect(isArangoNotFound({ code: 404 })).toBe(true);
    expect(isArangoNotFound({ statusCode: 409 })).toBe(false);
    expect(isArangoNotFound(new Error('boom'))).toBe(false);
  });

  test('isArangoConflict: 1200 or any 409 spelling', () => {
    expect(isArangoConflict({ errorNum: 1200 })).toBe(true);
    expect(isArangoConflict({ code: 409 })).toBe(true);
    expect(isArangoConflict({ statusCode: 409 })).toBe(true);
    expect(isArangoConflict({ errorNum: 1204 })).toBe(false);
    expect(isArangoConflict(null)).toBe(false);
  });

  test('isArangoCollectionNotFound: 1203 exactly (never a document absence)', () => {
    expect(isArangoCollectionNotFound({ errorNum: 1203 })).toBe(true);
    expect(isArangoCollectionNotFound({ errorNum: 1204 })).toBe(false);
    expect(isArangoCollectionNotFound({ statusCode: 404 })).toBe(false);
    expect(isArangoCollectionNotFound(null)).toBe(false);
  });

  test('isArangoUniqueViolation: 1210/1185 or HTTP 409', () => {
    expect(isArangoUniqueViolation({ errorNum: 1210 })).toBe(true);
    expect(isArangoUniqueViolation({ errorNum: 1185 })).toBe(true);
    expect(isArangoUniqueViolation({ code: 409 })).toBe(true);
    expect(isArangoUniqueViolation({ errorNum: 1204 })).toBe(false);
    expect(isArangoUniqueViolation(null)).toBe(false);
  });
});
