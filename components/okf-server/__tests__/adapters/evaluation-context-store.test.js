'use strict';
// The evaluation-context store: absence vs fault, the revision-conflict
// mapping, the @@collection bind key (measured live: the wrong key 500s while
// unit tests stay green), and the two bulk reads.
const { createEvaluationContextStore } = require('../../src/adapters/arangodb/evaluation-context-store');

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

test('the ensure-first read path tolerates a concurrent create (1207) and rethrows others', async () => {
  const race = createEvaluationContextStore({
    getDb: async () => fakeDb({ createError: { errorNum: 1207 } })
  });
  await expect(race.listDocs()).resolves.toEqual([]);
  const broken = createEvaluationContextStore({
    getDb: async () => fakeDb({ createError: { errorNum: 1205 } })
  });
  await expect(broken.listDocs()).rejects.toMatchObject({ errorNum: 1205 });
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
