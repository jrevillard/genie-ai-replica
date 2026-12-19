'use strict';
// The graph-retract store adapter's own contracts, driven against a fake db
// that records every route call and AQL statement. The through-shim suites
// mock by statement text, so a wrong endpoint or a silently swallowed
// failure passes there - not here.
const { createGraphRetractStore } = require('../../src/adapters/arangodb/graph-retract-store');

const REPO = 'repo-1';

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

test('dropGraphCascade deletes through the gharial endpoint with dropCollections=true', async () => {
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
    await expect(store[op](REPO)).resolves.toBe(2);
  }
  expect(db.calls.query).toHaveLength(ops.length);
  for (const { aql, binds } of db.calls.query) {
    expect(aql).not.toContain(REPO); // the id is a bind, never text
    // the FILTER is on the repo, never on its complement (a != would sweep
    // every OTHER repo's rows)
    expect(aql).toMatch(/FILTER (m|f|v|d)\.\w+ == @\w+/);
    expect(aql).not.toMatch(/!=/);
    expect(Object.values(binds || {})).toContain(REPO);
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
  let answer = { _key: REPO };
  db.collection = () => ({
    document: async () => {
      if (answer === null) throw { errorNum: 1202, message: 'document not found' };
      return answer;
    }
  });
  await expect(store.fetchRepoDoc(REPO)).resolves.toEqual({ _key: REPO });
  answer = null;
  await expect(store.fetchRepoDoc(REPO)).resolves.toBeNull();
});
