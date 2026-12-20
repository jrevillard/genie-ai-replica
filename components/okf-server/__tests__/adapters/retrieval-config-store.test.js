'use strict';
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

  test('updateConfigDoc: a NON-conflict write error propagates untouched', async () => {
    const db = createMockDb();
    const store = createRetrievalConfigStore({ getDb: async () => db });
    const locked = arangoErr({ errorNum: 1205, message: 'locked' });
    db.collection('okf_system_config').update.mockRejectedValueOnce(locked);
    await expect(store.updateConfigDoc('retrieval_config', {}, 'r')).rejects.toBe(locked);
  });

  test('fetchServingRows: a global query (no placeholders) over published repos only', async () => {
    const db = createMockDb();
    const rows = [{ repo_id: 'r1', name: 'N', lifecycle_state: 'publish' }];
    const { issued } = captureQueries(db, [rows]);
    const store = createRetrievalConfigStore({ getDb: async () => db });
    await expect(store.fetchServingRows()).resolves.toBe(rows);
    expect(issued).toHaveLength(1);
    const text = issued[0].text;
    expect(text).toContain('okf_repositories');
    expect(text).toContain("lifecycle_state == 'publish'");
    expect(text).toContain('ingested_at != null');
    expect(text).toContain('deleted_at == null');
    expect(unboundValuePlaceholders(text, issued[0].bindVars)).toEqual([]);
  });
});
