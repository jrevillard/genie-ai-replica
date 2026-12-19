'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suite for the evaluation-context-store adapter (#2899). The
// classification rules the domain's 409/404 mapping rides: a document miss
// is a RETURNED null, a guarded replace with a stale revision throws
// {code:'STORE_CONFLICT'} with the cause attached, everything else throws.
// The @@collection bind keeps the sigil in its key (the measured-live rule:
// the bare key leaves the placeholder empty and the engine refuses the
// whole query).
const { createMockDb } = require('../mocks/arango-mock');
const { unboundValuePlaceholders, captureQueries } = require('../helpers/bind-coverage');
const { createEvaluationContextStore } = require('../../src/adapters/arangodb/evaluation-context-store');

function arangoErr(shape) {
  const e = new Error(shape.message || 'arango');
  Object.assign(e, shape);
  return e;
}

describe('adapters/arangodb evaluation-context-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const store = createEvaluationContextStore({ getDb: async () => db });
    return { db, issued, store };
  }

  test('getDoc: the hit, the null miss, the rethrown real fault', async () => {
    const { db, store } = make();
    await store.saveDoc({ _key: 'ctx-1', kind: 'carrier' });
    await expect(store.getDoc('ctx-1')).resolves.toMatchObject({ kind: 'carrier' });
    await expect(store.getDoc('nope')).resolves.toBeNull();
    db.collection('okf_evaluation_contexts').document.mockRejectedValueOnce(arangoErr({ errorNum: 400 }));
    await expect(store.getDoc('ctx-1')).rejects.toMatchObject({ errorNum: 400 });
  });

  test('replaceDoc: a stale revision is STORE_CONFLICT with the cause attached', async () => {
    const { db, store } = make();
    await store.saveDoc({ _key: 'ctx-1', version: 1 });
    const rev = db._stores['okf_evaluation_contexts']['ctx-1']._rev;
    await store.replaceDoc('ctx-1', { _key: 'ctx-1', version: 2, _rev: rev });
    await expect(store.replaceDoc('ctx-1', { _key: 'ctx-1', version: 3, _rev: rev })).rejects.toMatchObject({
      code: 'STORE_CONFLICT',
      message: expect.stringContaining('modified by another writer')
    });
  });

  test('listDocs keeps the sigil in the @@collection bind key and returns the cursor rows', async () => {
    const { issued, store } = make();
    await store.saveDoc({ _key: 'a', created_at: 't2' });
    await store.saveDoc({ _key: 'b', created_at: 't1' });
    const rows = await store.listDocs();
    // the capture answers no rows: the claim here is the BIND, not the scan
    expect(rows).toEqual([]);
    expect(issued[0].bindVars).toEqual({ '@collection': 'okf_evaluation_contexts' });
    expect(issued[0].text).toContain('@@collection');
    expect(unboundValuePlaceholders(issued[0].text, issued[0].bindVars)).toEqual([]);
  });

  test('headVersions: empty input answers an empty Map without a query; rows land keyed by repo', async () => {
    const { issued, store } = make();
    await expect(store.headVersions([])).resolves.toEqual(new Map());
    expect(issued).toHaveLength(0);
    const rows = [
      { repo_id: 'r1', head_version: 'v3' },
      { repo_id: 'r2', head_version: null }
    ];
    const db2 = createMockDb();
    const cap2 = captureQueries(db2, [rows]);
    const store2 = createEvaluationContextStore({ getDb: async () => db2 });
    const out = await store2.headVersions(['r1', 'r2']);
    expect(out.get('r1')).toBe('v3');
    expect(out.get('r2')).toBeNull();
    expect(unboundValuePlaceholders(cap2.issued[0].text, cap2.issued[0].bindVars)).toEqual([]);
    expect(cap2.issued[0].bindVars).toEqual({ ids: ['r1', 'r2'] });
  });

  test('fetchRepoDocs and fetchBoundSuites stay bind-covered and passthrough', async () => {
    const repoRows = [{ repo_id: 'r1', name: 'N' }];
    const boundRows = [{ _key: 'run1', kind: 'carrier' }];
    // two calls, two reply batches (FIFO)
    const db2 = createMockDb();
    const cap2 = captureQueries(db2, [repoRows, boundRows]);
    const store2 = createEvaluationContextStore({ getDb: async () => db2 });
    await expect(store2.fetchRepoDocs()).resolves.toBe(repoRows);
    await expect(store2.fetchBoundSuites('ctx-1', ['carrier', 'experiment'])).resolves.toBe(boundRows);
    for (const q of cap2.issued) {
      expect(unboundValuePlaceholders(q.text, q.bindVars)).toEqual([]);
    }
    expect(cap2.issued[1].bindVars).toEqual({ id: 'ctx-1', kinds: ['carrier', 'experiment'] });
  });

  test('removeDoc deletes by id', async () => {
    const { db, store } = make();
    await store.saveDoc({ _key: 'ctx-1' });
    await store.removeDoc('ctx-1');
    expect(db._stores['okf_evaluation_contexts']).toEqual({});
  });
});
