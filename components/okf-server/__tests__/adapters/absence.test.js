'use strict';
<<<<<<< HEAD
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
=======
// The adapter tool dir's shared helpers: the duplicate-collection rule and
// the fetch-with-absence read. Each contract is pinned in both directions
// (the swallowed case AND the rethrown one) so a guard cannot regress to
// swallow-all or to a dead condition.
const {
  isDuplicateCollection,
  fetchDocOrNull,
  isArangoUniqueViolation,
  createCollectionIfAbsent
} = require('../../src/adapters/arangodb/absence');

describe('isDuplicateCollection', () => {
  test('1207 by errorNum (the arangojs shape carries it)', () => {
    expect(isDuplicateCollection({ errorNum: 1207 })).toBe(true);
    // the full driver shape: errorNum plus the HTTP status
    expect(isDuplicateCollection({ errorNum: 1207, code: 409 })).toBe(true);
    // WITHOUT the errorNum a 409 is NOT assumed to be the create race: it
    // could be any conflict, and the caller rethrows what it cannot classify
    expect(isDuplicateCollection({ code: 409 })).toBe(false);
    expect(isDuplicateCollection({ statusCode: 409 })).toBe(false);
  });

  test('any other error is NOT swallowed', () => {
    expect(isDuplicateCollection({ errorNum: 403 })).toBe(false);
    expect(isDuplicateCollection(new Error('connection refused'))).toBe(false);
    expect(isDuplicateCollection(null)).toBe(false);
  });
});

describe('fetchDocOrNull', () => {
  test('a real fault is rethrown, not mapped to null', async () => {
    const db = {
      collection: () => ({
        document: async () => {
          throw { errorNum: 1203, message: 'collection not found' };
        }
      })
    };
    await expect(fetchDocOrNull(db, 'okf_repositories', 'r1')).rejects.toMatchObject({ errorNum: 1203 });
  });

  test('the driver call shape is the plain document(id) read', async () => {
    const document = jest.fn(async () => ({ _key: 'r1' }));
    const collection = jest.fn(() => ({ document }));
    await fetchDocOrNull({ collection }, 'okf_repositories', 'r1');
    expect(collection).toHaveBeenCalledWith('okf_repositories');
    expect(document).toHaveBeenCalledWith('r1');
  });
});

describe('isArangoUniqueViolation', () => {
  test('the race shapes: numeric or stringified 1210/1185, and a bare HTTP 409', () => {
    expect(isArangoUniqueViolation({ errorNum: 1210 })).toBe(true);
    expect(isArangoUniqueViolation({ errorNum: '1210' })).toBe(true);
    expect(isArangoUniqueViolation({ errorNum: 1185 })).toBe(true);
    expect(isArangoUniqueViolation({ code: 409 })).toBe(true);
    expect(isArangoUniqueViolation({ statusCode: 409 })).toBe(true);
  });

  test('anything else is not a unique violation', () => {
    expect(isArangoUniqueViolation({ errorNum: 1205 })).toBe(false);
    expect(isArangoUniqueViolation(new Error('down'))).toBe(false);
    expect(isArangoUniqueViolation(null)).toBe(false);
  });
});

describe('createCollectionIfAbsent', () => {
  const db = ({ existing = [], createError } = {}) => ({
    listCollections: async () => existing.map((name) => ({ name })),
    createCollection: jest.fn(async () => {
      if (createError) throw createError;
      return 1;
    })
  });

  test('answers whether THIS call created it', async () => {
    const fresh = db();
    await expect(createCollectionIfAbsent(fresh, 'c')).resolves.toBe(true);
    expect(fresh.createCollection).toHaveBeenCalledWith('c');
    const there = db({ existing: ['c'] });
    await expect(createCollectionIfAbsent(there, 'c')).resolves.toBe(false);
    expect(there.createCollection).not.toHaveBeenCalled();
  });

  test('the create race (1207) is tolerated and answered false; any other error propagates', async () => {
    await expect(createCollectionIfAbsent(db({ createError: { errorNum: 1207 } }), 'c')).resolves.toBe(false);
    await expect(createCollectionIfAbsent(db({ createError: { errorNum: 1205 } }), 'c')).rejects.toMatchObject({
      errorNum: 1205
    });
  });
});
>>>>>>> origin/main
