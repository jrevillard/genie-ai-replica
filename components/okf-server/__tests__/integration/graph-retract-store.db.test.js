'use strict';
// The graph-retract store against a REAL ArangoDB - the absence shapes the
// fake db cannot produce: a collection drop answers 1203, a missing gharial
// graph answers 1924, and both ride HTTP 404. Skips itself without
// ARANGO_TEST_URL; the CI job refuses a run where everything skipped.
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createGraphRetractStore } = require('../../src/adapters/arangodb/graph-retract-store');

const DB_NAME = 'okf_hex_integration_retract';
const REPOS = 'okf_repositories';
const META = 'okf_concepts_meta';
const GRAPH = 'OKF_retract_repo_v1';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let store;
let db;

describeWithDatabase('graph-retract store against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    store = createGraphRetractStore({ getDb: async () => db });
  }, HOOK_TIMEOUT_MS);

  // ensure-first per test: a drop test can remove a collection the next one
  // needs, and jest -t runs one test at a time.
  beforeEach(async () => {
    if (!db) return;
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    for (const name of [REPOS, META, 'files', 'okf_versions', 'okf_bundle_manifest']) {
      if (!existing.has(name)) await db.createCollection(name);
    }
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('fetchRepoDoc maps absence to null on the real engine', async () => {
    const repos = db.collection(REPOS);
    await repos.save({ _key: 'r1', name: 'one' });
    await expect(store.fetchRepoDoc('r1')).resolves.toMatchObject({ name: 'one' });
    await expect(store.fetchRepoDoc('no-such')).resolves.toBeNull();
  });

  test('dropCollection answers false for an already-gone collection (the server sends 1203)', async () => {
    await db.createCollection('retract_tmp');
    await expect(store.dropCollection('retract_tmp')).resolves.toBe(true);
    // the second drop is the real absent shape: errorNum 1203, HTTP 404
    await expect(store.dropCollection('retract_tmp')).resolves.toBe(false);
  });

  test('dropGraphCascade drops a real graph once, then reports it gone (the server sends 1924)', async () => {
    // dedicated vertex collection: dropCollections=true removes the graph's
    // own collections, and a shared one would vanish under the next test
    if (!(await db.listCollections()).some((c) => c.name === 'retract_vertices')) {
      await db.createCollection('retract_vertices');
    }
    await db.createGraph(GRAPH, [
      { collection: 'retract_edges', from: ['retract_vertices'], to: ['retract_vertices'] }
    ]);
    const names = async () => (await store.listGraphs()).map((g) => g.name);
    await expect(names()).resolves.toContain(GRAPH);

    await expect(store.dropGraphCascade(GRAPH)).resolves.toBe(true);
    await expect(names()).resolves.not.toContain(GRAPH);
    // the second drop is the real absent shape: errorNum 1924, HTTP 404
    await expect(store.dropGraphCascade(GRAPH)).resolves.toBe(false);
  });

  test('the per-repo purges remove exactly the repo rows and report the count', async () => {
    const meta = db.collection(META);
    await meta.save({ _key: 'm1', repo_id: 'r1' });
    await meta.save({ _key: 'm2', repo_id: 'r1' });
    await meta.save({ _key: 'm3', repo_id: 'r2' });
    const files = db.collection('files');
    await files.save({ _key: 'f1', repo_id: 'r1' });
    const versions = db.collection('okf_versions');
    await versions.save({ _key: 'v1', repo_id: 'r1' });
    const manifest = db.collection('okf_bundle_manifest');
    await manifest.save({ _key: 'r1' });

    await expect(store.removeMetaByRepo('r1')).resolves.toBe(2);
    await expect(store.removeFilesByRepo('r1')).resolves.toBe(1);
    await expect(store.removeVersionsByRepo('r1')).resolves.toBe(1);
    await expect(store.removeBundleManifestByKey('r1')).resolves.toBe(1);

    await expect(meta.document('m3')).resolves.toMatchObject({ repo_id: 'r2' });
    await expect(meta.document('m1')).rejects.toMatchObject({ errorNum: 1202 });
  });
});
