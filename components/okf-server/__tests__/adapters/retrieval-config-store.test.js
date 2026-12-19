'use strict';
<<<<<<< HEAD
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suite for the retrieval-config-store adapter (#2899). The contract
// the domain's optimistic-write retry rides: a document miss is a RETURNED
// null (never masked faults), a concurrent-write conflict (1210/1200/409)
// becomes the thrown {code:'STORE_CONFLICT'} with the cause attached, the
// update carries the read revision under ignoreRevs:false, and the serving
// read binds nothing (a global query).
const { createMockDb } = require('../mocks/arango-mock');
const { unboundValuePlaceholders, captureQueries } = require('../helpers/bind-coverage');
const { createRetrievalConfigStore } = require('../../src/adapters/arangodb/retrieval-config-store');

const { arangoErr } = require('../helpers/arango-errors');

const CONFLICT = { errorNum: 1210, statusCode: 409 };
const REAL_FAULT = { errorNum: 400, message: 'bad request internals' };

describe('adapters/arangodb retrieval-config-store', () => {
  test('fetchConfigDoc: the miss is null, the hit is the row, a real fault rethrows', async () => {
    const db = createMockDb();
    const store = createRetrievalConfigStore({ getDb: async () => db });
    await expect(store.fetchConfigDoc('no-such-doc')).resolves.toBeNull();
    await db.collection('okf_system_config').save({ _key: 'retrieval_config', mode: 'hybrid' });
    await expect(store.fetchConfigDoc('retrieval_config')).resolves.toMatchObject({ mode: 'hybrid' });
    const db2 = createMockDb();
    db2.collection('okf_system_config').document.mockRejectedValueOnce(arangoErr(REAL_FAULT));
    const store2 = createRetrievalConfigStore({ getDb: async () => db2 });
    await expect(store2.fetchConfigDoc('retrieval_config')).rejects.toMatchObject({ errorNum: 400 });
  });

  test('saveConfigDoc: saves with the _key; a first-write race is STORE_CONFLICT', async () => {
    const db = createMockDb();
    const store = createRetrievalConfigStore({ getDb: async () => db });
    await store.saveConfigDoc('retrieval_config', { mode: 'okf_only', revision: 1 });
    expect(db._stores['okf_system_config']['retrieval_config']).toMatchObject({
      _key: 'retrieval_config',
      mode: 'okf_only'
    });
    db.collection('okf_system_config').save.mockRejectedValueOnce(arangoErr(CONFLICT));
    await expect(store.saveConfigDoc('retrieval_config', { mode: 'hybrid' })).rejects.toMatchObject({
      code: 'STORE_CONFLICT',
      cause: expect.objectContaining({ errorNum: 1210 })
    });
  });

  test('updateConfigDoc: the read revision rides ignoreRevs:false; conflict maps to STORE_CONFLICT', async () => {
    const db = createMockDb();
    const store = createRetrievalConfigStore({ getDb: async () => db });
    await store.saveConfigDoc('retrieval_config', { mode: 'hybrid' });
    const rev = db._stores['okf_system_config']['retrieval_config']._rev;
    await store.updateConfigDoc('retrieval_config', { mode: 'okf_only' }, rev);
    const [keyArg, patchArg, optsArg] = db.collection('okf_system_config').update.mock.calls[0];
    expect(keyArg).toBe('retrieval_config');
    expect(patchArg).toMatchObject({ mode: 'okf_only', _rev: rev });
    expect(optsArg).toEqual({ ignoreRevs: false });
    // a concurrent writer won the row: the engine refuses the stale revision,
    // and the adapter must map it to the domain's retryable conflict
    db.collection('okf_system_config').update.mockRejectedValueOnce(arangoErr(CONFLICT));
    await expect(store.updateConfigDoc('retrieval_config', { mode: 'hybrid' }, 'stale-rev')).rejects.toMatchObject({
      code: 'STORE_CONFLICT'
    });
  });

  test('fetchServingRows: a global query (no placeholders) returning the cursor rows', async () => {
    const db = createMockDb();
    const rows = [{ repo_id: 'r1', name: 'N', lifecycle_state: 'publish' }];
    const { issued } = captureQueries(db, [rows]);
    const store = createRetrievalConfigStore({ getDb: async () => db });
    await expect(store.fetchServingRows()).resolves.toBe(rows);
    expect(issued).toHaveLength(1);
    expect(issued[0].text).toContain('okf_repositories');
    expect(unboundValuePlaceholders(issued[0].text, issued[0].bindVars)).toEqual([]);
  });
});
=======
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
>>>>>>> origin/main
