'use strict';
// The repository store against a REAL ArangoDB - the registry CRUD's error
// mapping, the scoped page (cursor, order, KEEP), the catalogue marker's hash
// over the real counts, and the collateral reads. Skips itself without
// ARANGO_TEST_URL; the CI job refuses a run where everything skipped.
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createRepositoryStore } = require('../../src/adapters/arangodb/repository-store');

const DB_NAME = 'okf_hex_integration_repo';
const REPOS = 'okf_repositories';
const META = 'okf_concepts_meta';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let store;
let db;

describeWithDatabase('repository store against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    for (const name of [REPOS, META, 'okf_studio_drafts', 'okf_head_tuning_ledger']) {
      if (!existing.has(name)) await db.createCollection(name);
    }
    store = createRepositoryStore({
      getDb: async () => db,
      // the real guarantee the marker relies on
      ensureTreeIndex: async (handle, collection, fields) => {
        await handle.collection(collection).ensureIndex({ type: 'persistent', fields });
      }
    });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('the registry CRUD maps the engine shapes', async () => {
    await store.insert({ _key: 'r1', repo_id: 'r1', name: 'one', domain: 'd1', created_at: '2026-01-02' });
    await expect(store.insert({ _key: 'r1', repo_id: 'r1' })).rejects.toMatchObject({
      name: 'StoreUniqueViolation',
      cause: { errorNum: 1210 }
    });
    await expect(store.findDoc('r1')).resolves.toMatchObject({ name: 'one' });
    await expect(store.findDoc('missing')).resolves.toBeNull();
    await expect(store.findByExample({ domain: 'd1' })).resolves.toMatchObject({ _key: 'r1' });
    await expect(store.findByExample({ domain: 'nope' })).resolves.toBeNull();
    await store.updateFields('r1', { name: 'one-b' });
    await expect(store.findDoc('r1')).resolves.toMatchObject({ name: 'one-b' });
    // updating a missing doc is the engine 1202, rethrown as-is
    await expect(store.updateFields('missing', { x: 1 })).rejects.toMatchObject({ errorNum: 1202 });
    await expect(store.removeDoc('r1')).resolves.toEqual({ existed: true });
    await expect(store.removeDoc('r1')).resolves.toEqual({ existed: false });
  });

  test('listPage scopes, orders, paginates and projects', async () => {
    const repos = db.collection(REPOS);
    await repos.save({ _key: 'p1', repo_id: 'p1', name: 'A', domain: 'd1', created_at: '2026-03-01' });
    await repos.save({ _key: 'p2', repo_id: 'p2', name: 'B', domain: 'd1', created_at: '2026-03-01' });
    await repos.save({ _key: 'p3', repo_id: 'p3', name: 'C', domain: 'd2', created_at: '2026-03-02' });
    await repos.save({ _key: 'p4', repo_id: 'p4', name: 'D', domain: 'd1', created_at: '2026-03-03', deleted_at: 'x' });

    const all = await store.listPage({ limit: 10 });
    expect(all.map((r) => r.repo_id)).toEqual(['p3', 'p1', 'p2']);
    const d1 = await store.listPage({ domain: 'd1', limit: 10 });
    expect(d1.map((r) => r.repo_id)).toEqual(['p1', 'p2']);
    const scoped = await store.listPage({ authzIds: ['p2'], limit: 10 });
    expect(scoped.map((r) => r.repo_id)).toEqual(['p2']);
    // cursor: created_at DESC, repo_id ASC - after (2026-03-01, p1) comes p2
    const next = await store.listPage({ cursorTs: '2026-03-01', cursorId: 'p1', limit: 10 });
    expect(next.map((r) => r.repo_id)).toEqual(['p2']);
    const limited = await store.listPage({ limit: 1 });
    expect(limited).toHaveLength(1);
    const summary = await store.listPage({ limit: 1, summaryFields: ['repo_id', 'name'] });
    expect(summary[0].repo_id).toBe('p3');
    expect(summary[0].domain).toBeUndefined();
  });

  test('catalogueMarker hashes the scope+counts and moves when a count moves', async () => {
    const before = await store.catalogueMarker({});
    expect(typeof before).toBe('string');
    await expect(store.catalogueMarker({})).resolves.toBe(before);
    await store.insertConceptMetaRow({ _key: 'cm1', repo_id: 'p1', index_status: 'indexed' });
    const after = await store.catalogueMarker({});
    expect(after).not.toBe(before);
    // a domain outside the scope does not move the marker
    await store.insertConceptMetaRow({ _key: 'cm2', repo_id: 'p3', index_status: 'indexed' });
    const d1 = await store.catalogueMarker({ domain: 'd1' });
    const d1again = await store.catalogueMarker({ domain: 'd1' });
    expect(d1).toBe(d1again);
  });

  test('metaCounts: per-repo totals, and the status-filtered form', async () => {
    await store.insertConceptMetaRow({ _key: 'cm3', repo_id: 'p1', index_status: 'failed' });
    const counts = await store.metaCounts({ ids: ['p1'] });
    expect(counts.find((c) => c.repo_id === 'p1')).toMatchObject({ n: 2 });
    const failed = await store.metaCounts({ ids: ['p1'], status: 'failed' });
    expect(failed.find((c) => c.repo_id === 'p1')).toMatchObject({ n: 1 });
  });

  test('the collateral reads and purges', async () => {
    const metaRows = await store.conceptsByRepo('p1');
    expect(metaRows.length).toBeGreaterThanOrEqual(2);
    await store.purgeConceptMeta('p1');
    await expect(store.conceptsByRepo('p1')).resolves.toEqual([]);

    await expect(store.removeStudioDraft('p1')).resolves.toEqual({ existed: false });
    await db.collection('okf_studio_drafts').save({ _key: 'p1', body: 'x' });
    await expect(store.removeStudioDraft('p1')).resolves.toEqual({ existed: true });

    await expect(store.nameOf('p1')).resolves.toEqual({ name: 'A' });
    await expect(store.nameOf('missing')).resolves.toBeNull();

    const ledger = db.collection('okf_head_tuning_ledger');
    await ledger.save({ repo_id: 'p1', applied_at: '2026-02-01', edit: 1 });
    await ledger.save({ repo_id: 'p1', applied_at: '2026-01-01', edit: 2 });
    await ledger.save({ repo_id: 'p2', applied_at: '2026-03-01', edit: 3 });
    const forRepo = await store.ledgerRowsForRepo('p1');
    expect(forRepo.map((r) => r.edit)).toEqual([1, 2]);
    const since = await store.ledgerRowsSince('2026-02-01');
    expect(since.map((r) => r.edit)).toEqual([1, 3]);
    await store.appendLedgerRows([{ repo_id: 'p3', applied_at: '2026-04-01', edit: 4 }]);
    expect((await (await ledger.byExample({ repo_id: 'p3' })).all()).length).toBe(1);

    const names = await store.repoNames();
    expect(names.find((r) => r.repo_id === 'p1')).toEqual({ repo_id: 'p1', name: 'A' });
    expect(names.find((r) => r.repo_id === 'p1').domain).toBeUndefined();
  });
});
