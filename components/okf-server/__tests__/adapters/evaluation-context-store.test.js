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

const { arangoErr } = require('../helpers/arango-errors');
describe('adapters/arangodb evaluation-context-store', () => {
  function make(replies) {
    const db = createMockDb();
    const { issued } = captureQueries(db, replies);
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
    const { issued: issued2, store: store2 } = make([rows]);
    const out = await store2.headVersions(['r1', 'r2']);
    expect(out.get('r1')).toBe('v3');
    expect(out.get('r2')).toBeNull();
    expect(unboundValuePlaceholders(issued2[0].text, issued2[0].bindVars)).toEqual([]);
    expect(issued2[0].bindVars).toEqual({ ids: ['r1', 'r2'] });
  });

  test('fetchRepoDocs and fetchBoundSuites stay bind-covered and passthrough', async () => {
    const repoRows = [{ repo_id: 'r1', name: 'N' }];
    const boundRows = [{ _key: 'run1', kind: 'carrier' }];
    // two calls, two reply batches (FIFO)
    const { issued, store: store2 } = make([repoRows, boundRows]);
    await expect(store2.fetchRepoDocs()).resolves.toBe(repoRows);
    await expect(store2.fetchBoundSuites('ctx-1', ['carrier', 'experiment'])).resolves.toBe(boundRows);
    for (const q of issued) {
      expect(unboundValuePlaceholders(q.text, q.bindVars)).toEqual([]);
    }
    expect(issued[1].bindVars).toEqual({ id: 'ctx-1', kinds: ['carrier', 'experiment'] });
  });

  test('removeDoc deletes by id', async () => {
    const { db, store } = make();
    await store.saveDoc({ _key: 'ctx-1' });
    await store.removeDoc('ctx-1');
    expect(db._stores['okf_evaluation_contexts']).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// The same contract driven against a recording fake db: absence vs fault, the
// revision-conflict mapping, the @@collection bind key and the bulk reads.
const COLLECTION = 'okf_evaluation_contexts';

function fakeDb({ rows = [], documentAnswer, replaceError, createError } = {}) {
  const calls = { query: [], save: [], replace: [], remove: [], create: 0 };
  let exists = false;
  return {
    calls,
    listCollections: async () => (exists ? [{ name: COLLECTION }] : []),
    createCollection: async () => {
      calls.create += 1;
      if (createError) throw createError;
      exists = true;
    },
    collection(name) {
      expect(name).toBe(COLLECTION);
      return {
        async exists() {
          return exists;
        },
        async save(doc) {
          calls.save.push(doc);
          return { _key: 'k' };
        },
        async document(_id) {
          if (documentAnswer !== undefined) {
            if (documentAnswer instanceof Error) throw documentAnswer;
            return documentAnswer;
          }
          throw { errorNum: 1202, message: 'document not found' };
        },
        async replace(id, doc, opts) {
          calls.replace.push({ id, doc, opts });
          if (replaceError) throw replaceError;
          return { _key: id };
        },
        async remove(_id) {
          calls.remove.push(_id);
        }
      };
    },
    async query(aql, binds) {
      calls.query.push({ aql: String(aql), binds: binds || {} });
      return { all: async () => rows };
    }
  };
}

test('getDoc answers null for absence and THROWS a real fault', async () => {
  const found = createEvaluationContextStore({ getDb: async () => fakeDb({ documentAnswer: { _key: 'c1' } }) });
  await expect(found.getDoc('c1')).resolves.toEqual({ _key: 'c1' });
  const absent = createEvaluationContextStore({ getDb: async () => fakeDb() });
  await expect(absent.getDoc('c1')).resolves.toBeNull();
  const fault = Object.assign(new Error('locked'), { errorNum: 1205 });
  const faulty = createEvaluationContextStore({ getDb: async () => fakeDb({ documentAnswer: fault }) });
  await expect(faulty.getDoc('c1')).rejects.toMatchObject({ errorNum: 1205 });
});

test('replaceDoc maps a revision conflict to STORE_CONFLICT and keeps ignoreRevs:false', async () => {
  const conflict = { errorNum: 1200, code: 409 };
  const db = fakeDb({ replaceError: conflict });
  const store = createEvaluationContextStore({ getDb: async () => db });
  await expect(store.replaceDoc('c1', { v: 1 })).rejects.toMatchObject({ code: 'STORE_CONFLICT', cause: conflict });
  expect(db.calls.replace[0].opts).toEqual({ ignoreRevs: false });
});

test('listDocs binds the collection under the @collection KEY (the live 500)', async () => {
  const db = fakeDb({ rows: [{ _key: 'a' }] });
  const store = createEvaluationContextStore({ getDb: async () => db });
  await expect(store.listDocs()).resolves.toEqual([{ _key: 'a' }]);
  const [{ aql, binds }] = db.calls.query;
  expect(aql).toContain('@@collection');
  expect(binds).toEqual({ '@collection': COLLECTION });
});

test('the read path performs no runtime DDL (#2457) and rethrows real faults', async () => {
  // #2457 supersedes the legacy ensure-first: the migrate tier is the
  // collection's only creator and the serving credential holds no DDL
  // rights, so the adapter must never try to create it (an ensure here
  // would fail at request time on a real deployment).
  const db = fakeDb({ createError: { errorNum: 1207 } });
  const store = createEvaluationContextStore({ getDb: async () => db });
  await expect(store.listDocs()).resolves.toEqual([]);
  expect(db.calls.create).toBe(0);
  // A real fault on a read still throws (absence is the only swallowed case).
  const fault = Object.assign(new Error('locked'), { errorNum: 1205 });
  const broken = createEvaluationContextStore({ getDb: async () => fakeDb({ documentAnswer: fault }) });
  await expect(broken.getDoc('c1')).rejects.toMatchObject({ errorNum: 1205 });
});

test('headVersions binds the ids, maps by repo, and short-circuits on none', async () => {
  const db = fakeDb({ rows: [{ repo_id: 'r1', head_version: 3 }, { repo_id: 'r2' }] });
  const store = createEvaluationContextStore({ getDb: async () => db });
  const out = await store.headVersions(['r1', 'r2', null]);
  expect([...out.entries()]).toEqual([
    ['r1', 3],
    ['r2', null]
  ]);
  expect(db.calls.query[0].binds).toEqual({ ids: ['r1', 'r2'] });
  const emptyDb = fakeDb();
  const empty = createEvaluationContextStore({ getDb: async () => emptyDb });
  await expect(empty.headVersions([])).resolves.toEqual(new Map());
  expect(emptyDb.calls.query).toHaveLength(0);
});

test('fetchBoundSuites binds id and kinds and caps at 50', async () => {
  const db = fakeDb({ rows: [{ _key: 's1' }] });
  const store = createEvaluationContextStore({ getDb: async () => db });
  await expect(store.fetchBoundSuites('ctx', ['head', 'ragas'])).resolves.toEqual([{ _key: 's1' }]);
  const [{ aql, binds }] = db.calls.query;
  expect(binds).toEqual({ id: 'ctx', kinds: ['head', 'ragas'] });
  expect(aql).toContain('LIMIT 50');
});
