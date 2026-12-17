'use strict';
// The edge-store adapter's own contracts. Two legacy swallows travel with
// the move (a removal race, a first-write read) - this suite pins their
// exact breadth so a future edit cannot silently widen them, plus every
// query's binds.
const { createEdgeStore } = require('../../src/adapters/arangodb/edge-store');

const REPO = 'repo-1';

function fakeDb() {
  const calls = { query: [], remove: [], save: [] };
  return {
    calls,
    async query(aql, binds) {
      calls.query.push({ aql: String(aql), binds: binds || {} });
      return { all: async () => [{ concept_id: 'c1' }] };
    },
    collection(name) {
      return {
        async remove(key) {
          calls.remove.push({ name, key });
        },
        async save(doc, opts) {
          calls.save.push({ name, doc, opts });
          return doc;
        },
        async document(key) {
          return { _key: key, created_at: 't' };
        }
      };
    }
  };
}

test('every read binds the repo id it filters on (never interpolates it)', async () => {
  const db = fakeDb();
  const store = createEdgeStore({ getDb: async () => db });
  await store.fetchAuthorRows(REPO);
  await store.fetchConceptIds(REPO);
  await store.fetchMetaRow(REPO, 'c1');
  await store.probeRepoConceptIds(REPO, ['c1', 'c2']);
  await store.fetchParserEdgeKeys('OKF_repo-1_v1', 'ent/1');
  expect(db.calls.query).toHaveLength(5);
  // the first four filter on the repo id; the fifth interpolates the graph
  // name (which contains it) into a collection name - pinned below instead.
  for (const { aql, binds } of db.calls.query.slice(0, 4)) {
    // the id is a bind, never a literal in the statement
    expect(aql).not.toMatch(new RegExp(`['\`"]${REPO}['\`"]`));
    expect(Object.values(binds)).toContain(REPO);
    for (const m of aql.matchAll(/@(\w+)/g)) {
      expect(Object.keys(binds)).toContain(m[1]);
    }
  }
  // the collection bind, where the graph name is interpolated into a
  // backtick-quoted collection, is deliberately TEXT (ArangoDB cannot bind a
  // collection inside backticks) - the graph name is server-generated.
  const parser = db.calls.query[4];
  expect(parser.aql).toContain('`OKF_repo-1_v1_LINKS_TO`');
  expect(parser.binds).toEqual({ src: 'ent/1' });
});

test('fetchRepoDoc answers null for an absent repository', async () => {
  const db = fakeDb();
  db.collection = () => ({
    document: async () => {
      throw { errorNum: 1202, message: 'document not found' };
    }
  });
  const store = createEdgeStore({ getDb: async () => db });
  await expect(store.fetchRepoDoc(REPO)).resolves.toBeNull();
});

test('the saves carry the overwrite options the writes rely on', async () => {
  const db = fakeDb();
  const store = createEdgeStore({ getDb: async () => db });
  await store.saveEntity('g', { k: 1 });
  await store.saveAuthorEdge('g', { k: 2 });
  await store.saveEdge('g', { k: 3 });
  expect(db.calls.save[0]).toMatchObject({ name: 'g_ENTITY', opts: { overwriteMode: 'update' } });
  expect(db.calls.save[1]).toMatchObject({ name: 'g_LINKS_TO', opts: { overwrite: true } });
  expect(db.calls.save[2]).toMatchObject({ name: 'g_LINKS_TO', opts: { overwrite: true } });
});

test('fetchEdgeCreatedAt answers null on ANY read failure (the legacy swallow, pinned as-is)', async () => {
  const db = fakeDb();
  const store = createEdgeStore({ getDb: async () => db });
  await expect(store.fetchEdgeCreatedAt('g', 'e1')).resolves.toEqual({ _key: 'e1', created_at: 't' });
  db.collection = () => ({
    document: async () => {
      throw { errorNum: 1203, message: 'collection not found' };
    }
  });
  // NOTE: the catch is bare - a non-absence failure is swallowed too. That is
  // the legacy behaviour migrated verbatim; this test records it, so changing
  // it is a deliberate, visible edit.
  await expect(store.fetchEdgeCreatedAt('g', 'e1')).resolves.toBeNull();
});

test('removeEdgeByKey swallows any removal failure (pinned as-is)', async () => {
  const db = fakeDb();
  const store = createEdgeStore({ getDb: async () => db });
  await expect(store.removeEdgeByKey('g', 'e1')).resolves.toBeUndefined();
  expect(db.calls.remove).toEqual([{ name: 'g_LINKS_TO', key: 'e1' }]);
  db.collection = () => ({
    async remove() {
      throw { errorNum: 1205, message: 'locked' };
    }
  });
  await expect(store.removeEdgeByKey('g', 'e1')).resolves.toBeUndefined();
});
