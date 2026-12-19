'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suite for the graph-retract-store adapter (#2899). The teardown
// contract: the cascade drop rides the gharial route with dropCollections
// (definition first — errorNum 1942 otherwise), absence on the drop routes
// answers FALSE (already gone), a real fault rethrows, the sweep REMOVEs
// report their removed-row counts, and listGraphs is the droppable-names
// route (the 2026-11-22 lesson — never an unbound-@@collections AQL sweep).
const { createMockDb } = require('../mocks/arango-mock');
const { unboundValuePlaceholders, captureQueries } = require('../helpers/bind-coverage');
const { createGraphRetractStore } = require('../../src/adapters/arangodb/graph-retract-store');

function arangoErr(errorNum) {
  const e = new Error('arango ' + errorNum);
  e.errorNum = errorNum;
  return e;
}

describe('adapters/arangodb graph-retract-store', () => {
  function make() {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const store = createGraphRetractStore({ getDb: async () => db });
    return { db, issued, store };
  }

  test('dropGraphCascade drops through the gharial route with dropCollections; absence is false', async () => {
    const { db, store } = make();
    await expect(store.dropGraphCascade('g1')).resolves.toBe(true);
    expect(db.route).toHaveBeenCalledWith('_api/gharial/g1?dropCollections=true');
    // the route handle the adapter USED (the mock builds a fresh one per call)
    const handle = db.route.mock.results[0].value;
    expect(handle.delete).toHaveBeenCalledTimes(1);
    // absence without an errorNum (a driver-level 404): the strict
    // classifier's status fallback answers it
    db.route.mockImplementationOnce(() => {
      const e = new Error('request failed with status code 404');
      e.statusCode = 404;
      throw e;
    });
    await expect(store.dropGraphCascade('gone')).resolves.toBe(false);
  });

  test('dropGraphCascade rethrows a real fault (404 message-less is NOT absence here)', async () => {
    const { db, store } = make();
    // the strict classifier needs the server's 'no match' message on a 404
    db.route.mockImplementationOnce(() => {
      const e = arangoErr(404);
      e.message = 'not found';
      throw e;
    });
    await expect(store.dropGraphCascade('g2')).rejects.toMatchObject({ errorNum: 404 });
  });

  test('dropCollection: true on a drop, false when already absent', async () => {
    const { db, store } = make();
    await db.collection('g1_SOURCE').save({ _key: 'x' });
    await expect(store.dropCollection('g1_SOURCE')).resolves.toBe(true);
    expect(db._stores['g1_SOURCE']).toBeUndefined();
    await expect(store.dropCollection('g1_SOURCE')).resolves.toBe(false);
  });

  test('the four sweep REMOVEs report their removed-row counts and bind repo_id', async () => {
    const db = createMockDb();
    const { issued } = captureQueries(db, [[{}], [{}, {}], [], []]);
    const store = createGraphRetractStore({ getDb: async () => db });
    await expect(store.removeMetaByRepo('r1')).resolves.toBe(1);
    await expect(store.removeFilesByRepo('r1')).resolves.toBe(2);
    await expect(store.removeVersionsByRepo('r1')).resolves.toBe(0);
    await expect(store.removeBundleManifestByKey('r1')).resolves.toBe(0);
    expect(issued).toHaveLength(4);
    for (const q of issued) {
      expect(unboundValuePlaceholders(q.text, q.bindVars)).toEqual([]);
      expect(q.text).toMatch(/REMOVE/);
    }
    // the aql templates ride positional binds: every declared value has a key
    for (const q of issued) {
      expect(Object.keys(q.bindVars).length).toBeGreaterThanOrEqual(1);
    }
  });

  test('fetchRepoDoc and listGraphs stay on the injected db', async () => {
    const { db, store } = make();
    await expect(store.listGraphs()).resolves.toEqual([]);
    await expect(store.fetchRepoDoc('r9')).resolves.toBeNull();
    await db.collection('okf_repositories').save({ repo_id: 'r9', name: 'N' });
    await expect(store.fetchRepoDoc('r9')).resolves.toMatchObject({ repo_id: 'r9' });
  });
});
