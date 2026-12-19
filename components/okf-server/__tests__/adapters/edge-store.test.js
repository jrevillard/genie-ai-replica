'use strict';
<<<<<<< HEAD
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suite for the edge-store adapter (#2899). The contract the author
// + parser edge writers ride: meta reads bind repo/concept, the graph-suffixed
// collection names, the overwrite shapes ({overwrite:true} saves,
// {overwriteMode:'update'} for the entity merge), the swallowed removal race
// (a failing remove must not fail the write), and the first-write null of
// fetchEdgeCreatedAt.
const { createMockDb } = require('../mocks/arango-mock');
const { unboundValuePlaceholders, captureQueries } = require('../helpers/bind-coverage');
const { createEdgeStore } = require('../../src/adapters/arangodb/edge-store');

describe('adapters/arangodb edge-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const store = createEdgeStore({ getDb: async () => db });
    return { db, issued, store };
  }

  test('the five query ops are fully bind-covered', async () => {
    const { issued, store } = make();
    await store.fetchAuthorRows('r1');
    await store.fetchConceptIds('r1');
    await store.fetchMetaRow('r1', 'c1');
    await store.probeRepoConceptIds('r1', ['c1', 'c2']);
    await store.fetchParserEdgeKeys('g1', 'e1');
    expect(issued).toHaveLength(5);
    for (const q of issued) {
      expect(unboundValuePlaceholders(q.text, q.bindVars)).toEqual([]);
    }
    expect(issued[3].bindVars).toEqual({ repo_id: 'r1', candidates: ['c1', 'c2'] });
    expect(issued[4].text).toContain('`g1_LINKS_TO`'); // the backtick-quoted graph collection
  });

  test('fetchRepoDoc resolves the row or null on absence', async () => {
    const { db, store } = make();
    await expect(store.fetchRepoDoc('gone')).resolves.toBeNull();
    await db.collection('okf_repositories').save({ repo_id: 'r1', name: 'N' });
    await expect(store.fetchRepoDoc('r1')).resolves.toMatchObject({ name: 'N' });
  });

  test('removeEdgeByKey swallows the removal race (the legacy contract)', async () => {
    const { db, store } = make();
    // removing a missing edge throws in the driver — the adapter must not
    await expect(store.removeEdgeByKey('g1', 'no-such-key')).resolves.toBeUndefined();
    await db.collection('g1_LINKS_TO').save({ _key: 'k1', _from: 'a', _to: 'b' });
    await expect(store.removeEdgeByKey('g1', 'k1')).resolves.toBeUndefined();
    expect(db._stores['g1_LINKS_TO']).toEqual({});
  });

  test('the saves carry the overwrite shapes the merge semantics need', async () => {
    const { db, store } = make();
    await store.saveEntity('g1', { _key: 'v1', label: 'L' });
    expect(db.collection('g1_ENTITY').save).toHaveBeenCalledWith(
      { _key: 'v1', label: 'L' },
      { overwriteMode: 'update' }
    );
    await store.saveAuthorEdge('g1', { _from: 'a', _to: 'b' });
    expect(db.collection('g1_LINKS_TO').save).toHaveBeenCalledWith({ _from: 'a', _to: 'b' }, { overwrite: true });
    await store.saveEdge('g1', { _from: 'c', _to: 'd' });
    expect(db.collection('g1_LINKS_TO').save).toHaveBeenLastCalledWith({ _from: 'c', _to: 'd' }, { overwrite: true });
  });

  test('fetchEdgeCreatedAt: the edge doc, null on first write', async () => {
    const { db, store } = make();
    await expect(store.fetchEdgeCreatedAt('g1', 'missing')).resolves.toBeNull();
    await db.collection('g1_LINKS_TO').save({ _key: 'k1', created_at: 't1' });
    await expect(store.fetchEdgeCreatedAt('g1', 'k1')).resolves.toMatchObject({ created_at: 't1' });
  });
=======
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
>>>>>>> origin/main
});
