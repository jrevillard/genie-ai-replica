'use strict';
// The evaluation-context store against a REAL ArangoDB - the shapes the fake
// db cannot validate: the @@collection bind, the revision-checked replace
// (a stale _rev is the engine's 1200 conflict, mapped to STORE_CONFLICT) and
// the KEEP projections. Skips itself without ARANGO_TEST_URL; the CI job
// refuses a run where everything skipped.
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createEvaluationContextStore } = require('../../src/adapters/arangodb/evaluation-context-store');

const DB_NAME = 'okf_hex_integration_evalctx';
const REPOS = 'okf_repositories';
const RUNS = 'okf_head_test_runs';
// The store creates nothing at runtime (#2457): the migrate tier owns the
// schema, so the venue stands in for it here.
const CONTEXTS = 'okf_evaluation_contexts';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let store;
let db;

describeWithDatabase('evaluation-context store against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    for (const name of [REPOS, RUNS, CONTEXTS]) if (!existing.has(name)) await db.createCollection(name);
    store = createEvaluationContextStore({ getDb: async () => db });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('saveDoc writes; getDoc maps absence to null and listDocs orders by created_at', async () => {
    await expect(store.getDoc('nope')).resolves.toBeNull();
    await store.saveDoc({ _key: 'c1', name: 'one', created_at: '2026-01-01T00:00:00Z' });
    await store.saveDoc({ _key: 'c2', name: 'two', created_at: '2026-02-01T00:00:00Z' });
    await expect(store.getDoc('c1')).resolves.toMatchObject({ name: 'one' });
    const rows = await store.listDocs();
    expect(rows.map((r) => r._key)).toEqual(['c2', 'c1']);
  });

  test('replaceDoc on a stale revision throws STORE_CONFLICT with the engine conflict as cause', async () => {
    const fresh = await store.getDoc('c1');
    const stale = { ...fresh };
    // another writer moves the revision
    await store.replaceDoc('c1', { ...fresh, name: 'one-b' });
    await expect(store.replaceDoc('c1', { ...stale, name: 'one-c' })).rejects.toMatchObject({
      code: 'STORE_CONFLICT',
      cause: { errorNum: 1200 }
    });
  });

  test('removeDoc on the real engine removes; a second remove is the engine 1202', async () => {
    await store.saveDoc({ _key: 'c3' });
    await store.removeDoc('c3');
    await expect(store.getDoc('c3')).resolves.toBeNull();
    await expect(store.removeDoc('c3')).rejects.toMatchObject({ errorNum: 1202 });
  });

  test('headVersions reads the head version per repo and skips unknown ids', async () => {
    const repos = db.collection(REPOS);
    await repos.save({ _key: 'r1', head: { version: 7 } });
    await repos.save({ _key: 'r2' });
    const out = await store.headVersions(['r1', 'r2', 'missing', null]);
    expect(out.get('r1')).toBe(7);
    expect(out.get('r2')).toBeNull();
    expect(out.has('missing')).toBe(false);
  });

  test('fetchRepoDocs filters deleted repos and projects the KEEP fields', async () => {
    const repos = db.collection(REPOS);
    await repos.save({ _key: 'r3', repo_id: 'r3', name: 'B repo', domain: 'd', extra: 'dropped' });
    await repos.save({ _key: 'r4', repo_id: 'r4', name: 'A repo', deleted_at: '2026-01-01T00:00:00Z' });
    const rows = await store.fetchRepoDocs();
    const names = rows.map((r) => r.name).filter(Boolean);
    expect(names).toEqual([...names].sort());
    expect(names).not.toContain('A repo');
    const b = rows.find((r) => r.repo_id === 'r3');
    expect(b).toMatchObject({ name: 'B repo', domain: 'd' });
    expect(b.extra).toBeUndefined();
  });

  test('fetchBoundSuites filters by context id and kind, newest first', async () => {
    const runs = db.collection(RUNS);
    await runs.save({ _key: 's1', kind: 'suite', created_at: '2026-01-01', payload: { context: { id: 'ctx1' } } });
    await runs.save({ _key: 's2', kind: 'suite', created_at: '2026-02-01', payload: { context: { id: 'ctx1' } } });
    await runs.save({ _key: 's3', kind: 'run', created_at: '2026-03-01', payload: { context: { id: 'ctx1' } } });
    await runs.save({ _key: 's4', kind: 'suite', created_at: '2026-04-01', payload: { context: { id: 'other' } } });
    const rows = await store.fetchBoundSuites('ctx1', ['suite']);
    expect(rows.map((r) => r._key)).toEqual(['s2', 's1']);
    expect(rows[0].created_at).toBeUndefined();
  });
});
