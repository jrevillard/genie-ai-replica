'use strict';
// The version store against a REAL ArangoDB - the projections, sorts and the
// duplicate-manifest conflict the fake db cannot validate. Skips itself
// without ARANGO_TEST_URL; the CI job refuses a run where everything skipped.
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createVersionStore } = require('../../src/adapters/arangodb/version-store');

const DB_NAME = 'okf_hex_integration_version';
const REPOS = 'okf_repositories';
const META = 'okf_concepts_meta';
const VERSIONS = 'okf_versions';
const FILES = 'files';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let store;
let db;

describeWithDatabase('version store against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    for (const name of [REPOS, META, VERSIONS, FILES]) {
      if (!existing.has(name)) await db.createCollection(name);
    }
    store = createVersionStore({ getDb: async () => db });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('the meta reads project, sort and filter', async () => {
    const meta = db.collection(META);
    await meta.save({ _key: 'b', repo_id: 'r1', concept_id: 'c2', content_hash: 'h2', extra: 'x' });
    await meta.save({ _key: 'a', repo_id: 'r1', concept_id: 'c1', content_hash: 'h1', title: 'T1' });
    await meta.save({
      _key: 'c',
      repo_id: 'r1',
      concept_id: 'c3',
      pii_resolutions: [
        { at: '2026-02-01', action: 'mask', type: 'EMAIL', where: 'w2', actor: 'u' },
        { at: '2026-01-01', action: 'redact', type: 'PHONE', where: 'w1', before: 'b', after: 'a', actor: 'u' }
      ]
    });
    await meta.save({ _key: 'd', repo_id: 'r2', concept_id: 'c9', pii_resolutions: [{ at: 't' }] });

    const fp = await store.fetchCurrentFingerprintRows('r1');
    expect(fp).toHaveLength(3);
    expect(fp[0].extra).toBeUndefined();

    const snap = await store.snapshotConcepts('r1');
    expect(snap.map((r) => r.concept_id)).toEqual(['c1', 'c2', 'c3']);

    const ledger = await store.collectLedgerRows('r1');
    expect(ledger.map((r) => r.at)).toEqual(['2026-01-01', '2026-02-01']);
    expect(ledger[0]).toMatchObject({ concept_id: 'c3', action: 'redact', type: 'PHONE', before: 'b', after: 'a' });
  });

  test('hasPendingBundles answers empty or one marker', async () => {
    const files = db.collection(FILES);
    await files.save({ _key: 'f1', repo_id: 'r1', dataprep: { status: 'Ingested' } });
    await expect(store.hasPendingBundles('r1')).resolves.toEqual([]);
    await files.save({ _key: 'f2', repo_id: 'r1', dataprep: { status: 'Pending' } });
    await expect(store.hasPendingBundles('r1')).resolves.toEqual([1]);
  });

  test('manifests: save, duplicate conflict, list order, update and absent update', async () => {
    await store.saveManifest({ _key: 'v1', repo_id: 'r1', bundle_version: 1, okf_tag: 'a' });
    await expect(store.saveManifest({ _key: 'v1', repo_id: 'r1', bundle_version: 1 })).rejects.toMatchObject({
      code: 'STORE_CONFLICT',
      cause: { errorNum: 1210 }
    });
    await store.saveManifest({ _key: 'v2', repo_id: 'r1', bundle_version: 2, okf_tag: 'b', extra: 'x' });
    const list = await store.listManifests('r1');
    expect(list.map((m) => m.bundle_version)).toEqual([2, 1]);
    expect(list[0].extra).toBeUndefined();

    await expect(store.fetchManifest('v1')).resolves.toMatchObject({ okf_tag: 'a' });
    await expect(store.fetchManifest('nope')).resolves.toBeNull();

    await store.updateManifest('v1', { ingest_status: 'completed' });
    await expect(store.fetchManifest('v1')).resolves.toMatchObject({ ingest_status: 'completed' });
    await expect(store.updateManifest('nope', { x: 1 })).resolves.toEqual({ absent: true });
  });

  test('bumpRepoCounter updates the repo doc and fetchRepoDoc reads it back', async () => {
    const repos = db.collection(REPOS);
    await repos.save({ _key: 'r1', name: 'one', version: 1 });
    await store.bumpRepoCounter('r1', { version: 2 });
    await expect(store.fetchRepoDoc('r1')).resolves.toMatchObject({ version: 2 });
    await expect(store.fetchRepoDoc('missing')).resolves.toBeNull();
  });
});
