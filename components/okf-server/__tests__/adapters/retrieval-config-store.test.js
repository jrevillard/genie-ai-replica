'use strict';
// The retrieval-config store adapter's own contracts: absence vs fault, the
// optimistic-concurrency mapping, and the serving-rows projection.
const { createRetrievalConfigStore } = require('../../src/adapters/arangodb/retrieval-config-store');

function fakeDb({ doc, saveError, updateError } = {}) {
  const calls = { document: [], save: [], update: [], query: [] };
  return {
    calls,
    collection() {
      return {
        async document(key) {
          calls.document.push(key);
          if (doc !== undefined) return doc;
          throw { errorNum: 1202, message: 'document not found' };
        },
        async save(row) {
          calls.save.push(row);
          if (saveError) throw saveError;
          return { _key: row._key, _rev: '1' };
        },
        async update(key, patch, opts) {
          calls.update.push({ key, patch, opts });
          if (updateError) throw updateError;
          return { _key: key, _rev: '2' };
        }
      };
    },
    async query() {
      return { all: async () => [{ repo_id: 'r1' }] };
    }
  };
}

test('fetchConfigDoc returns the doc, null for absence, and THROWS a real fault', async () => {
  const found = createRetrievalConfigStore({ getDb: async () => fakeDb({ doc: { _key: 'k', v: 1 } }) });
  await expect(found.fetchConfigDoc('k')).resolves.toEqual({ _key: 'k', v: 1 });
  const absent = createRetrievalConfigStore({ getDb: async () => fakeDb() });
  await expect(absent.fetchConfigDoc('k')).resolves.toBeNull();
  const db = fakeDb();
  db.collection = () => ({
    async document() {
      throw { errorNum: 1205, message: 'locked' };
    }
  });
  const faulty = createRetrievalConfigStore({ getDb: async () => db });
  await expect(faulty.fetchConfigDoc('k')).rejects.toMatchObject({ errorNum: 1205 });
});

test('the create race (409 / unique violation) maps to STORE_CONFLICT with the cause attached', async () => {
  const conflict = { errorNum: 1210, code: 409, message: 'unique constraint violated' };
  const store = createRetrievalConfigStore({ getDb: async () => fakeDb({ saveError: conflict }) });
  await expect(store.saveConfigDoc('k', { v: 1 })).rejects.toMatchObject({
    code: 'STORE_CONFLICT',
    cause: conflict
  });
});

test('a REV mismatch on update maps to STORE_CONFLICT and keeps ignoreRevs:false', async () => {
  const conflict = { errorNum: 1200, code: 409, message: 'conflict' };
  const db = fakeDb({ updateError: conflict });
  const store = createRetrievalConfigStore({ getDb: async () => db });
  await expect(store.updateConfigDoc('k', { v: 2 }, 'rev-1')).rejects.toMatchObject({ code: 'STORE_CONFLICT' });
  expect(db.calls.update[0]).toEqual({ key: 'k', patch: { v: 2, _rev: 'rev-1' }, opts: { ignoreRevs: false } });
});

test('a NON-conflict write error propagates untouched', async () => {
  const locked = { errorNum: 1205, message: 'locked' };
  const store = createRetrievalConfigStore({ getDb: async () => fakeDb({ updateError: locked }) });
  await expect(store.updateConfigDoc('k', {}, 'r')).rejects.toBe(locked);
});

test('fetchServingRows returns the served projection of published repos only', async () => {
  const db = fakeDb();
  let seen = '';
  db.query = async (aql) => {
    seen = String(aql);
    return { all: async () => [{ repo_id: 'r1' }] };
  };
  const store = createRetrievalConfigStore({ getDb: async () => db });
  await expect(store.fetchServingRows()).resolves.toEqual([{ repo_id: 'r1' }]);
  expect(seen).toContain("lifecycle_state == 'publish'");
  expect(seen).toContain('ingested_at != null');
  expect(seen).toContain('deleted_at == null');
});
