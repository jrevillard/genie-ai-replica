'use strict';
// The graph-lifecycle store against a REAL ArangoDB - the endpoint rewrite
// (PARSE_IDENTIFIER + CONCAT over the real edge rows), the graph drop shapes
// (a missing graph is 1924, not a document 404) and the drain-authority
// reads. Skips itself without ARANGO_TEST_URL; the CI job refuses a run
// where everything skipped.
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createGraphLifecycleStore } = require('../../src/adapters/arangodb/graph-lifecycle-store');

const DB_NAME = 'okf_hex_integration_lifecycle';
const META = 'okf_concepts_meta';
const GRAPH = 'OKF_life_repo_v1';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let store;
let db;

describeWithDatabase('graph-lifecycle store against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    if (!existing.has(META)) await db.createCollection(META);
    store = createGraphLifecycleStore({ getDb: async () => db });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('collectionExists, renameCollection and dropCollection', async () => {
    await db.createCollection('lc_a');
    await expect(store.collectionExists('lc_a')).resolves.toBe(true);
    await expect(store.collectionExists('lc_none')).resolves.toBe(false);
    await store.renameCollection('lc_a', 'lc_b');
    await expect(store.collectionExists('lc_b')).resolves.toBe(true);
    await store.dropCollection('lc_b');
    await expect(store.collectionExists('lc_b')).resolves.toBe(false);
  });

  test('rewriteEdgeEndpoints rewrites the matching endpoints and keeps the rest', async () => {
    await db.createCollection('rw_from');
    await db.createCollection('rw_legacy');
    await db.createCollection('rw_to');
    await db.createEdgeCollection('rw_edges');
    const edges = db.collection('rw_edges');
    await edges.save({ _key: 'm1', _from: 'rw_from/v1', _to: 'rw_to/v2' });
    await edges.save({ _key: 'm2', _from: 'rw_legacy/v3', _to: 'rw_to/v4' });
    await edges.save({ _key: 'm3', _from: 'unrelated/v5', _to: 'rw_to/v6' });
    await edges.save({ _key: 'm4', _from: 'unrelated/v7', _to: 'unrelated/v8' });

    const res = await store.rewriteEdgeEndpoints({
      '@edge': 'rw_edges',
      from: 'rw_from',
      legacy: 'rw_legacy',
      bareTo: 'no-such',
      toFrom: 'new_from',
      toTo: 'new_to'
    });
    expect(res).toEqual({ absent: false });
    await expect(edges.document('m1')).resolves.toMatchObject({ _from: 'new_from/v1', _to: 'new_to/v2' });
    await expect(edges.document('m2')).resolves.toMatchObject({ _from: 'new_from/v3', _to: 'new_to/v4' });
    // m3: _to matched the from-family? no - only _to is rw_to, which is not a
    // "from" family, so it stays out
    await expect(edges.document('m3')).resolves.toMatchObject({ _from: 'unrelated/v5', _to: 'rw_to/v6' });
    await expect(edges.document('m4')).resolves.toMatchObject({ _from: 'unrelated/v7', _to: 'unrelated/v8' });
  });

  test('rewriteEdgeEndpoints on a missing collection is absence, not a fault', async () => {
    await expect(
      store.rewriteEdgeEndpoints({
        '@edge': 'no-such-edges',
        from: 'a',
        legacy: 'b',
        bareTo: 'c',
        toFrom: 'd',
        toTo: 'e'
      })
    ).resolves.toEqual({ absent: true });
  });

  test('the graph drop shapes: real graph, then the 1924 absence', async () => {
    await db.createCollection('life_v');
    await db.createGraph(GRAPH, [{ collection: 'life_e', from: ['life_v'], to: ['life_v'] }]);
    await expect(store.graphDefinitionExists(GRAPH)).resolves.toBe(true);

    // definition only: the collections survive
    await expect(store.dropGraphDefinition(GRAPH)).resolves.toEqual({ dropped: true });
    await expect(store.graphDefinitionExists(GRAPH)).resolves.toBe(false);
    await expect(store.collectionExists('life_v')).resolves.toBe(true);
    // the second drop is the real absent shape (1924)
    await expect(store.dropGraphDefinition(GRAPH)).resolves.toEqual({ dropped: false });

    // cascade: definition + collections
    await db.createGraph(GRAPH, [{ collection: 'life_e', from: ['life_v'], to: ['life_v'] }]);
    await expect(store.dropGraphCascade(GRAPH)).resolves.toEqual({ dropped: true });
    await expect(store.collectionExists('life_v')).resolves.toBe(false);
    await expect(store.dropGraphCascade(GRAPH)).resolves.toEqual({ dropped: false });
  });

  test('drainedGraphNames and refreshMetaGraphNames', async () => {
    const meta = db.collection(META);
    await meta.save({ _key: 'lm1', repo_id: 'rl', graph_name: 'G1' });
    await meta.save({ _key: 'lm2', repo_id: 'rl', graph_name: 'G1' });
    await meta.save({ _key: 'lm3', repo_id: 'rl', graph_name: 'G2' });
    await meta.save({ _key: 'lm4', repo_id: 'rl' });
    await expect(store.drainedGraphNames('rl')).resolves.toEqual(expect.arrayContaining(['G1', 'G2']));
    await store.refreshMetaGraphNames('rl', 'G1');
    const names = (await (await meta.byExample({ repo_id: 'rl' })).all()).map((r) => r.graph_name);
    // every row of the repo, the graph-less one included, now names G1
    expect(names.filter(Boolean)).toEqual(['G1', 'G1', 'G1', 'G1']);
  });
});
