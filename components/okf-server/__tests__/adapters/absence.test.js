'use strict';
// The adapter tool dir's shared helpers: the duplicate-collection rule and
// the fetch-with-absence read. Each contract is pinned in both directions
// (the swallowed case AND the rethrown one) so a guard cannot regress to
// swallow-all or to a dead condition.
const {
  isArangoNotFound,
  isDuplicateCollection,
  fetchDocOrNull,
  isArangoUniqueViolation,
  createCollectionIfAbsent
} = require('../../src/adapters/arangodb/absence');
const { isExpectedAbsence, hasNotFoundStatus } = require('../../../shared/lib/arango-absence');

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

describe('isArangoNotFound — lockstep with the canonical shared classifier', () => {
  // The canonical composite: the errorNum'd verdict is isExpectedAbsence; a
  // no-errorNum error falls back to the bare 404 status. The adapter copy
  // must agree on every shape.
  const fixtures = [
    { errorNum: 1202, code: 404, message: 'document not found' },
    { errorNum: 1204, message: 'no match' },
    { errorNum: 1203, code: 404, message: 'collection or view not found' },
    { errorNum: 404, message: 'no match' },
    { errorNum: 404, message: 'not found' },
    { errorNum: 1205, code: 409, message: 'locked' },
    { code: 404, message: 'not found' },
    { statusCode: 404 },
    { code: 500, message: 'boom' },
    null
  ];

  test.each(fixtures)('agrees on %j', (err) => {
    const canonical = err && err.errorNum != null ? isExpectedAbsence(err) : hasNotFoundStatus(err);
    expect(isArangoNotFound(err)).toBe(canonical);
  });
});
