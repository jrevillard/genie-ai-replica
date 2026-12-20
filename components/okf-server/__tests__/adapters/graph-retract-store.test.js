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

const { arangoErr } = require('../helpers/arango-errors');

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
      throw arangoErr({ statusCode: 404, message: 'request failed with status code 404' });
    });
    await expect(store.dropGraphCascade('gone')).resolves.toBe(false);
  });

  test('dropGraphCascade rethrows a real fault (404 message-less is NOT absence here)', async () => {
    const { db, store } = make();
    // the strict classifier needs the server's 'no match' message on a 404
    db.route.mockImplementationOnce(() => {
      throw arangoErr({ errorNum: 404, message: 'not found' });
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
  });

  test('fetchRepoDoc and listGraphs stay on the injected db', async () => {
    const { db, store } = make();
    await expect(store.listGraphs()).resolves.toEqual([]);
    await expect(store.fetchRepoDoc('r9')).resolves.toBeNull();
    await db.collection('okf_repositories').save({ repo_id: 'r9', name: 'N' });
    await expect(store.fetchRepoDoc('r9')).resolves.toMatchObject({ repo_id: 'r9' });
  });
});

// ---------------------------------------------------------------------------
// The same adapter driven against a recording fake db: the through-shim suites
// mock by statement text, so a wrong endpoint or a silently swallowed failure
// passes there - not here.
const REPO2 = 'repo-1';

function fakeDb({ routeError = null, rows = [] } = {}) {
  const calls = { routes: [], query: [], drop: [] };
  return {
    calls,
    route(path) {
      calls.routes.push(path);
      return {
        async delete() {
          if (routeError) throw routeError;
          return {};
        }
      };
    },
    collection(name) {
      return {
        async drop() {
          calls.drop.push(name);
        }
      };
    },
    async query(q, binds) {
      // arangojs's aql`` template arrives as {query, bindVars}, not a string
      const aql = q && q.query ? String(q.query) : String(q);
      const b = q && q.bindVars ? q.bindVars : binds || {};
      calls.query.push({ aql, binds: b });
      return { all: async () => rows };
    }
  };
}

test('dropGraphCascade (fake db) deletes through the gharial endpoint with dropCollections=true', async () => {
  const db = fakeDb();
  const store = createGraphRetractStore({ getDb: async () => db });
  await expect(store.dropGraphCascade('OKF_repo-1_v1')).resolves.toBe(true);
  expect(db.calls.routes).toEqual(['_api/gharial/OKF_repo-1_v1?dropCollections=true']);
});

test('dropGraphCascade answers false for an already-gone graph, and rethrows anything else', async () => {
  // the real absent-graph shape on the gharial route: errorNum 1924 riding
  // HTTP 404 (a bare 404 without errorNum is not what the server sends)
  const gone = fakeDb({ routeError: { errorNum: 1924, code: 404, message: 'graph not found' } });
  const store = createGraphRetractStore({ getDb: async () => gone });
  await expect(store.dropGraphCascade('g')).resolves.toBe(false);
  // some drivers/proxies report errorNum as a numeric STRING - classified too
  const goneStr = fakeDb({ routeError: { errorNum: '1924', code: 404, message: 'graph not found' } });
  const storeStr = createGraphRetractStore({ getDb: async () => goneStr });
  await expect(storeStr.dropGraphCascade('g')).resolves.toBe(false);
  const locked = fakeDb({ routeError: { errorNum: 1205, message: 'locked' } });
  const store2 = createGraphRetractStore({ getDb: async () => locked });
  await expect(store2.dropGraphCascade('g')).rejects.toMatchObject({ errorNum: 1205 });
});

test('dropCollection answers false for an absent collection, and rethrows anything else', async () => {
  const db = fakeDb();
  db.collection = (name) => ({
    async drop() {
      // the real absent-collection shape of a drop: errorNum 1203, HTTP 404
      if (name === 'absent') throw { errorNum: 1203, code: 404, message: 'collection or view not found' };
      if (name === 'locked') throw { errorNum: 1205, message: 'locked' };
      return {};
    }
  });
  const store = createGraphRetractStore({ getDb: async () => db });
  await expect(store.dropCollection('absent')).resolves.toBe(false);
  await expect(store.dropCollection('present')).resolves.toBe(true);
  await expect(store.dropCollection('locked')).rejects.toMatchObject({ errorNum: 1205 });
});

test('every per-repo sweep binds the repo id (never interpolates it) and returns the removed count', async () => {
  const db = fakeDb({ rows: [{ _key: 'a' }, { _key: 'b' }] });
  const store = createGraphRetractStore({ getDb: async () => db });
  const ops = ['removeMetaByRepo', 'removeFilesByRepo', 'removeVersionsByRepo', 'removeBundleManifestByKey'];
  for (const op of ops) {
    await expect(store[op](REPO2)).resolves.toBe(2);
  }
  expect(db.calls.query).toHaveLength(ops.length);
  for (const { aql, binds } of db.calls.query) {
    expect(aql).not.toContain(REPO2); // the id is a bind, never text
    // the FILTER is on the repo, never on its complement (a != would sweep
    // every OTHER repo's rows)
    expect(aql).toMatch(/FILTER (m|f|v|d)\.\w+ == @\w+/);
    expect(aql).not.toMatch(/!=/);
    expect(Object.values(binds || {})).toContain(REPO2);
    for (const m of aql.matchAll(/@(\w+)/g)) {
      expect(Object.keys(binds || {})).toContain(m[1]);
    }
  }
});

test("listGraphs and fetchRepoDoc answer the driver's shape", async () => {
  const db = fakeDb();
  db.listGraphs = async () => [{ _key: 'g1' }];
  const store = createGraphRetractStore({ getDb: async () => db });
  await expect(store.listGraphs()).resolves.toEqual([{ _key: 'g1' }]);
  db.listGraphs = async () => null;
  await expect(store.listGraphs()).resolves.toEqual([]);
  // fetchRepoDoc: the doc, or null when absent
  let answer = { _key: REPO2 };
  db.collection = () => ({
    document: async () => {
      if (answer === null) throw { errorNum: 1202, message: 'document not found' };
      return answer;
    }
  });
  await expect(store.fetchRepoDoc(REPO2)).resolves.toEqual({ _key: REPO2 });
  answer = null;
  await expect(store.fetchRepoDoc(REPO2)).resolves.toBeNull();
});
