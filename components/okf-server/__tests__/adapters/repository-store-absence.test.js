'use strict';
// The repository-store adapter classifies absence through the canonical
// strict classifier (./absence → shared/lib/arango-absence.js): a document
// miss (1202/1204, or errorNum 404 'no match') is null; a missing collection
// (1203, which rides HTTP 404) and a non-'no match' 404 are FAULTS.
const { createRepositoryStore } = require('../../src/adapters/arangodb/repository-store');

function storeWith(error) {
  const db = {
    collection: () => ({
      document: async () => {
        throw error;
      },
      firstExample: async () => {
        throw error;
      }
    })
  };
  return createRepositoryStore({ getDb: async () => db, ensureTreeIndex: async () => {} });
}

describe('repository-store absence classification', () => {
  test('a document miss (1202 / 404 no-match) is null on both readers', async () => {
    const miss = Object.assign(new Error('document not found'), { errorNum: 1202, code: 404 });
    await expect(storeWith(miss).findDoc('r1')).resolves.toBeNull();
    await expect(storeWith(miss).findByExample({ _key: 'r1' })).resolves.toBeNull();
    const bareMiss = { errorNum: 1202 };
    await expect(storeWith(bareMiss).findDoc('r1')).resolves.toBeNull();
    await expect(storeWith(bareMiss).findByExample({ _key: 'r1' })).resolves.toBeNull();
    const noMatch = Object.assign(new Error('no match'), { errorNum: 404 });
    await expect(storeWith(noMatch).findDoc('r1')).resolves.toBeNull();
    await expect(storeWith(noMatch).findByExample({ _key: 'r1' })).resolves.toBeNull();
  });

  test('a missing collection (1203 riding HTTP 404) is a fault on both readers', async () => {
    const noCollection = Object.assign(new Error('collection or view not found'), { errorNum: 1203, code: 404 });
    await expect(storeWith(noCollection).findDoc('r1')).rejects.toMatchObject({ errorNum: 1203 });
    await expect(storeWith(noCollection).findByExample({ _key: 'r1' })).rejects.toMatchObject({ errorNum: 1203 });
  });

  test('a 404 without the canonical no-match verdict is a fault on both readers', async () => {
    const route = Object.assign(new Error('not found'), { errorNum: 404 });
    await expect(storeWith(route).findDoc('r1')).rejects.toMatchObject({ errorNum: 404 });
    await expect(storeWith(route).findByExample({ _key: 'r1' })).rejects.toMatchObject({ errorNum: 404 });
  });

  test('a bare 404 status without errorNum stays the adapter no-errorNum fallback', async () => {
    const bare = { code: 404 };
    await expect(storeWith(bare).findDoc('r1')).resolves.toBeNull();
    await expect(storeWith(bare).findByExample({ _key: 'r1' })).resolves.toBeNull();
  });
});
