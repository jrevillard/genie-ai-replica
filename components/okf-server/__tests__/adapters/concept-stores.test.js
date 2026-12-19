'use strict';
<<<<<<< HEAD
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suites for the concept-dedup-store and concept-rename-store
// adapters (#2899). The dedup store carries the deliberate TWO-ARGUMENT
// db.query(text, bindVars) call shape — pinned here, because reading a
// {query, bindVars} object as bind vars (the driver's object-form rule)
// is exactly the mis-call the statement-text-routed shim mocks could never
// see. The rename store pins every op's bind coverage: the followReverseLinks
// AQL declared @new while binding new_id — the unbound-placeholder bug this
// suite exists to catch (#2899's motivating class).
const { createMockDb } = require('../mocks/arango-mock');
const { unboundValuePlaceholders, captureQueries, queryShapeOf } = require('../helpers/bind-coverage');
const { createConceptDedupStore } = require('../../src/adapters/arangodb/concept-dedup-store');
const { createConceptRenameStore } = require('../../src/adapters/arangodb/concept-rename-store');

const ELIGIBLE = 'm.repo_id == @r';

describe('adapters/arangodb concept-dedup-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const rawCalls = [];
    // The sanctioned wrapper (helpers/bind-coverage.js jsdoc): the capture
    // stays the owner; this layer only records the RAW call shapes — the
    // two-argument vs object form the dedup store carries deliberately.
    const base = db.query.getMockImplementation();
    db.query.mockImplementation(async (q, bindVars) => {
      rawCalls.push(queryShapeOf(q, bindVars));
      return base(q, bindVars);
    });
    const store = createConceptDedupStore({ getDb: async () => db, eligibleRow: ELIGIBLE });
    return { db, issued, rawCalls, store };
  }

  test('both ops keep the deliberate two-argument db.query(text, bindVars) shape', async () => {
    const { rawCalls, store } = make();
    await store.repoVersionStamp('r1');
    await store.loadDedupPage('r1', 'a', 50);
    expect(rawCalls).toHaveLength(2);
    expect(rawCalls[0].firstArgIsString).toBe(true);
    expect(rawCalls[1].firstArgIsString).toBe(true);
    expect(rawCalls[0].bindVars).toEqual({ r: 'r1' });
    expect(rawCalls[1].bindVars).toEqual({ r: 'r1', last: 'a', page: 50 });
  });

  test('repoVersionStamp returns the aggregate row verbatim, {} on none', async () => {
    const db = createMockDb();
    db.query.mockImplementationOnce(async () => ({ all: async () => [{ count: 7, stamp: '2026-12-01' }] }));
    const store = createConceptDedupStore({ getDb: async () => db, eligibleRow: ELIGIBLE });
    await expect(store.repoVersionStamp('r1')).resolves.toEqual({ count: 7, stamp: '2026-12-01' });
    db.query.mockImplementationOnce(async () => ({ all: async () => [] }));
    await expect(store.repoVersionStamp('r2')).resolves.toEqual({});
  });

  test('loadDedupPage returns the cursor rows verbatim', async () => {
    const db = createMockDb();
    const page = [{ concept_id: 'a', title: null, links: [], body: 'x', updated_at: 'u' }];
    db.query.mockImplementationOnce(async () => ({ all: async () => page }));
    const store = createConceptDedupStore({ getDb: async () => db, eligibleRow: ELIGIBLE });
    await expect(store.loadDedupPage('r1', '', 50)).resolves.toBe(page);
  });

  test('every query the store issues is fully bind-covered', async () => {
    const { issued, store } = make();
    await store.repoVersionStamp('r1');
    await store.loadDedupPage('r1', 'zz', 50);
    for (const q of issued) {
      expect(q.text).toContain(ELIGIBLE); // the injected fragment rode the query
      expect(unboundValuePlaceholders(q.text, q.bindVars)).toEqual([]);
    }
  });
});

describe('adapters/arangodb concept-rename-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const store = createConceptRenameStore({ getDb: async () => db });
    return { db, issued, store };
  }

  test('every op issues a fully bind-covered query (the @new regression)', async () => {
    const { issued, store } = make();
    await store.fetchRow('r1', 'c1');
    await store.countCollisions('r1', 'c2');
    await store.moveRow('k1', 'c2', 'p2');
    await store.followReverseLinks('r1', 'c1', 'c2');
    await store.findChunkIds('g1', 'c1');
    await store.moveChunks('g1', ['id1'], 'c2');
    await store.findVertex('g1', 'v1');
    await store.rewireLinksToEdges('g1', 'v1', 'v2');
    await store.insertEntity('g1', { _key: 'v2' });
    await store.removeEntity('g1', 'v1');
    await store.followIngestionLog('r1', 'c1', 'c2');
    expect(issued).toHaveLength(11);
    for (const q of issued) {
      expect(unboundValuePlaceholders(q.text, q.bindVars)).toEqual([]);
    }
  });

  test('the collection binds carry the graph-suffixed names', async () => {
    const { issued, store } = make();
    await store.findChunkIds('g1', 'c1');
    await store.findVertex('g1', 'v1');
    await store.rewireLinksToEdges('g1', 'v1', 'v2');
    await store.insertEntity('g1', {});
    await store.removeEntity('g1', 'k');
    expect(issued[0].bindVars['@col']).toBe('g1_SOURCE');
    expect(issued[1].bindVars['@col']).toBe('g1_ENTITY');
    expect(issued[2].bindVars['@col']).toBe('g1_LINKS_TO');
    expect(issued[3].bindVars['@col']).toBe('g1_ENTITY');
    expect(issued[4].bindVars['@col']).toBe('g1_ENTITY');
    // the collection-bind keys keep the sigil (the engine's rule)
    for (const q of issued) {
      expect(Object.keys(q.bindVars).some((k) => k === 'col')).toBe(false);
    }
  });

  test('fetchRow returns the row or null; countCollisions coerces to Number', async () => {
    const db = createMockDb();
    const store = createConceptRenameStore({ getDb: async () => db });
    db.query
      .mockImplementationOnce(async () => ({ all: async () => [{ _key: 'k1', concept_id: 'c1' }] }))
      .mockImplementationOnce(async () => ({ all: async () => [2] }))
      .mockImplementationOnce(async () => ({ all: async () => [] }))
      .mockImplementationOnce(async () => ({ all: async () => [] }));
    await expect(store.fetchRow('r1', 'c1')).resolves.toEqual({ _key: 'k1', concept_id: 'c1' });
    await expect(store.countCollisions('r1', 'c1')).resolves.toBe(2);
    await expect(store.fetchRow('r1', 'gone')).resolves.toBeNull();
    await expect(store.countCollisions('r1', 'gone')).resolves.toBe(0);
  });

  test('followReverseLinks and followIngestionLog return the moved-row counts', async () => {
    const db = createMockDb();
    const store = createConceptRenameStore({ getDb: async () => db });
    const keys = ['k1', 'k2', 'k3'];
    db.query
      .mockImplementationOnce(async () => ({ all: async () => keys }))
      .mockImplementationOnce(async () => ({ all: async () => ['log1'] }));
    await expect(store.followReverseLinks('r1', 'c1', 'c2')).resolves.toBe(3);
    await expect(store.followIngestionLog('r1', 'c1', 'c2')).resolves.toBe(1);
  });
=======
// The concept-dedup and concept-rename stores: every statement's binds must be
// exactly what its AQL reads (ArangoDB rejects both an unbound placeholder and
// an unused bind), and the rename's collection binds are keyed with the @.
const { createConceptDedupStore } = require('../../src/adapters/arangodb/concept-dedup-store');
const { createConceptRenameStore } = require('../../src/adapters/arangodb/concept-rename-store');

function fakeDb(rows = []) {
  const calls = [];
  return {
    calls,
    async query(q, binds) {
      const aql = q && q.query ? String(q.query) : String(q);
      const b = q && q.bindVars ? q.bindVars : binds || {};
      calls.push({ aql, binds: b });
      return { all: async () => rows };
    }
  };
}

/** ArangoDB's bind rules, checked the way the server checks them:
 *  every @name (and @@name) placeholder is supplied, and every supplied bind
 *  is referenced. */
function expectBindsConsistent({ aql, binds }) {
  // @@col is a COLLECTION placeholder; the driver's bind key is '@col'.
  const placeholders = new Set([...aql.matchAll(/@@?(\w+)/g)].map((m) => m[0].slice(1)));
  for (const p of placeholders) expect(Object.keys(binds)).toContain(p);
  // bind keys are already the placeholder key: 'old' for @old, '@col' for @@col
  for (const k of Object.keys(binds)) {
    expect(placeholders.has(k)).toBe(true);
  }
}

test('concept-dedup: both reads bind the repo id and page the same way', async () => {
  const db = fakeDb([{ count: 3, stamp: 't' }]);
  const store = createConceptDedupStore({ getDb: async () => db });
  await expect(store.repoVersionStamp('r1')).resolves.toEqual({ count: 3, stamp: 't' });
  await store.loadDedupPage('r1', 40, 20);
  expect(db.calls.map((c) => c.binds)).toEqual([{ r: 'r1' }, { r: 'r1', offset: 40, page: 20 }]);
  for (const call of db.calls) expectBindsConsistent(call);
  expect(db.calls[1].aql).toContain('LIMIT @offset, @page');
});

test('concept-dedup: an empty answer is {} for the stamp and [] for the page', async () => {
  const store = createConceptDedupStore({ getDb: async () => fakeDb([]) });
  await expect(store.repoVersionStamp('r1')).resolves.toEqual({});
  await expect(store.loadDedupPage('r1', 0, 10)).resolves.toEqual([]);
});

test('concept-rename: every statement declares exactly the binds it reads', async () => {
  const db = fakeDb([{ _key: 'k' }]);
  const store = createConceptRenameStore({ getDb: async () => db });
  await store.fetchRow('r1', 'c1');
  await store.countCollisions('r1', 'c2');
  await store.moveRow('k1', 'new', 'new/path.md');
  await store.followReverseLinks('r1', 'old', 'new');
  await store.findChunkIds('G', 'old');
  await store.moveChunks('G', ['G_SOURCE/1'], 'new');
  await store.findVertex('G', 'G_ENTITY/1');
  expect(db.calls.length).toBe(7);
  for (const call of db.calls) expectBindsConsistent(call);
});

test('concept-rename: fetchRow answers null and countCollisions coerces', async () => {
  const empty = createConceptRenameStore({ getDb: async () => fakeDb([]) });
  await expect(empty.fetchRow('r1', 'c1')).resolves.toBeNull();
  await expect(empty.countCollisions('r1', 'c2')).resolves.toBe(0);
  const store = createConceptRenameStore({ getDb: async () => fakeDb(['4']) });
  await expect(store.countCollisions('r1', 'c2')).resolves.toBe(4);
});

test('concept-rename: moveRow never touches updated_at (the drain FIFO key)', async () => {
  const db = fakeDb();
  const store = createConceptRenameStore({ getDb: async () => db });
  await store.moveRow('k1', 'new', 'new/path.md');
  expect(db.calls[0].aql).toContain('concept_id: @new_id, path: @new_path');
  expect(db.calls[0].aql).not.toContain('updated_at');
>>>>>>> origin/main
});
