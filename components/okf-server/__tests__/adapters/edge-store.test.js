'use strict';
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
});
