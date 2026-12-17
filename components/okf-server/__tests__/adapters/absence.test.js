'use strict';
// The adapter tool dir's shared helpers: the duplicate-collection rule and
// the fetch-with-absence read. Each contract is pinned in both directions
// (the swallowed case AND the rethrown one) so a guard cannot regress to
// swallow-all or to a dead condition.
const { isDuplicateCollection, fetchDocOrNull } = require('../../src/adapters/arangodb/absence');

describe('isDuplicateCollection', () => {
  test('1207 by errorNum, or by HTTP code when the errorNum was lost', () => {
    expect(isDuplicateCollection({ errorNum: 1207 })).toBe(true);
    expect(isDuplicateCollection({ code: 1207 })).toBe(true);
    // the wrapped shape arangojs can give: HTTP 409 with the errorNum kept
    expect(isDuplicateCollection({ errorNum: 1207, code: 409 })).toBe(true);
  });

  test('any other error is NOT swallowed', () => {
    expect(isDuplicateCollection({ errorNum: 403 })).toBe(false);
    expect(isDuplicateCollection(new Error('connection refused'))).toBe(false);
    expect(isDuplicateCollection(null)).toBe(false);
  });
});

describe('fetchDocOrNull', () => {
  test('an absent document answers null', async () => {
    const db = {
      collection: () => ({
        document: async () => {
          throw { errorNum: 1202, message: 'document not found' };
        }
      })
    };
    await expect(fetchDocOrNull(db, 'okf_repositories', 'r1')).resolves.toBeNull();
  });

  test('a present document is returned verbatim', async () => {
    const doc = { _key: 'r1', name: 'x' };
    const db = { collection: () => ({ document: async () => doc }) };
    await expect(fetchDocOrNull(db, 'okf_repositories', 'r1')).resolves.toBe(doc);
  });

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
