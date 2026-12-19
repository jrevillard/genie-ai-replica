'use strict';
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
});
