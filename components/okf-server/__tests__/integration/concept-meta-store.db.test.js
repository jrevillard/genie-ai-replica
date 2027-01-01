'use strict';
// The concept-meta store against a REAL ArangoDB - the requeue statements
// (the conditional bind is LOAD-BEARING: a bind the query does not reference
// is a server 500), the SORT/KEEP page, the tree page's edge grouping and the
// index guarantee. Skips itself without ARANGO_TEST_URL; the CI job refuses a
// run where everything skipped.
const { aql } = require('arangojs');
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createConceptMetaStore } = require('../../src/adapters/arangodb/concept-meta-store');

const DB_NAME = 'okf_hex_integration_meta';
const META = 'okf_concepts_meta';
const REPOS = 'okf_repositories';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let store;
let db;

const seed = (doc) => db.collection(META).save(doc);

describeWithDatabase('concept-meta store against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    for (const name of [META, REPOS, 'okf_bundle_manifest', 'ingestion_log']) {
      if (!existing.has(name)) await db.createCollection(name);
    }
    store = createConceptMetaStore({ getDb: async () => db, aql });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('findConceptDoc maps absence to null; save/update/remove round-trip', async () => {
    await expect(store.findConceptDoc('r1', 'c-missing')).resolves.toBeNull();
    await store.saveRow({ _key: 'k1', repo_id: 'r1', concept_id: 'c1', title: 'T' });
    await expect(store.findConceptDoc('r1', 'c1')).resolves.toMatchObject({ title: 'T' });
    await store.updateRow('k1', { title: 'T2' });
    await expect(store.findConceptDoc('r1', 'c1')).resolves.toMatchObject({ title: 'T2' });
    await store.removeRow('k1');
    await expect(store.findConceptDoc('r1', 'c1')).resolves.toBeNull();
  });

  test('requeueRepoForRedrain resets the drain fields and only sets a graph when given', async () => {
    await seed({ _key: 'q1', repo_id: 'rq', index_status: 'failed', graph_name: 'G1', ingest_attempts: 5 });
    await seed({ _key: 'q2', repo_id: 'rq', index_status: 'indexed', graph_name: 'G1' });
    // W3.2 (#3288): a SKIPPED row is not a concept — the reset must leave it
    // skipped (the worker would otherwise chunk a non-concept on redrain).
    await seed({ _key: 'q3', repo_id: 'rq', index_status: 'skipped', graph_name: 'G1' });
    const n = await store.requeueRepoForRedrain('rq', null);
    expect(n).toBe(2);
    const q1 = await db.collection(META).document('q1');
    expect(q1).toMatchObject({ index_status: 'parsed', graph_name: 'G1', ingest_attempts: 0, last_error: null });
    await expect(db.collection(META).document('q3')).resolves.toMatchObject({ index_status: 'skipped' });
    await store.requeueRepoForRedrain('rq', 'G2');
    await expect(db.collection(META).document('q1')).resolves.toMatchObject({ graph_name: 'G2' });
    await expect(db.collection(META).document('q3')).resolves.toMatchObject({ graph_name: 'G1' });
  });

  test('requeueFailedForReingest: the repo-wide call binds nothing extra (the live-500 trap)', async () => {
    await seed({ _key: 'f1', repo_id: 'rf', concept_id: 'ca', index_status: 'failed' });
    await seed({ _key: 'f2', repo_id: 'rf', concept_id: 'cb', index_status: 'failed' });
    await seed({ _key: 'f3', repo_id: 'rf', concept_id: 'cc', index_status: 'indexed' });
    // no cid: `cid` is NOT bound - binding it would be a server error
    await expect(store.requeueFailedForReingest('rf')).resolves.toEqual(expect.arrayContaining(['ca', 'cb']));
    await seed({ _key: 'f4', repo_id: 'rf', concept_id: 'cd', index_status: 'failed' });
    await expect(store.requeueFailedForReingest('rf', 'cd')).resolves.toEqual(['cd']);
    await expect(db.collection(META).document('f3')).resolves.toMatchObject({ index_status: 'indexed' });
  });

  test('stampRepoGraphName updates only the rows that differ', async () => {
    await seed({ _key: 's1', repo_id: 'rs', graph_name: 'G', bundle_version: 1 });
    await seed({ _key: 's2', repo_id: 'rs', graph_name: 'G', bundle_version: 1 });
    await seed({ _key: 's3', repo_id: 'rs', graph_name: 'X', bundle_version: 1 });
    await expect(store.stampRepoGraphName('rs', 'G', 1)).resolves.toBe(1);
    await expect(store.stampRepoGraphName('rs', 'G', 2)).resolves.toBe(3);
  });

  test('the list page sorts failed, parsed, then the rest, by title, and projects KEEP', async () => {
    await seed({ _key: 'p1', repo_id: 'rp', index_status: 'indexed', title: 'B', extra: 'x' });
    await seed({ _key: 'p2', repo_id: 'rp', index_status: 'failed', title: 'A' });
    await seed({ _key: 'p3', repo_id: 'rp', index_status: 'parsed', title: 'C' });
    const all = await store.listConceptsMetaAll('rp');
    expect(all.map((r) => r.title)).toEqual(['A', 'C', 'B']);
    expect(all[0].extra).toBeUndefined();
    const page = await store.listConceptsMetaPage('rp', 1, 1);
    expect(page.map((r) => r.title)).toEqual(['C']);
    await expect(store.countRepoConcepts('rp')).resolves.toEqual([3]);
  });

  test('ensureTreeIndex is idempotent and reports a missing collection without caching', async () => {
    await expect(store.ensureTreeIndex(META, ['repo_id'])).resolves.toBe(true);
    await expect(store.ensureTreeIndex(META, ['repo_id'])).resolves.toBe(true);
    const idx = (await db.collection(META).indexes()).filter((i) => i.type === 'persistent');
    expect(idx.filter((i) => (i.fields || []).join(',') === 'repo_id')).toHaveLength(1);
    const msg = await store.ensureTreeIndex('no-such-collection', ['x']);
    expect(typeof msg).toBe('string');
  });

  test('conceptTreePage groups author edges per concept', async () => {
    await seed({ _key: 't1', repo_id: 'rt', concept_id: 'a', title: 'A' });
    await seed({ _key: 't2', repo_id: 'rt', concept_id: 'b', title: 'B' });
    await db.createEdgeCollection('rt_edges');
    const edges = db.collection('rt_edges');
    await edges.save({
      _from: `${META}/t1`,
      _to: `${META}/t2`,
      source: 'author',
      from_concept_id: 'a',
      to_concept_id: 'b'
    });
    await edges.save({
      _from: `${META}/t1`,
      _to: `${META}/t2`,
      source: 'other',
      from_concept_id: 'a',
      to_concept_id: 'zzz'
    });
    const rows = await store.conceptTreePage('rt', 0, 10, 'rt_edges');
    expect(rows.find((r) => r.concept_id === 'a').links).toEqual(['b']);
    expect(rows.find((r) => r.concept_id === 'b').links).toEqual([]);
    const plain = await store.conceptTreePage('rt', 0, 10);
    expect(plain.every((r) => Array.isArray(r.links) && r.links.length === 0)).toBe(true);
  });

  test('purgeConceptIngestionLogs removes only the repo-sole ids', async () => {
    await seed({ _key: 'g1', repo_id: 'rp1', concept_id: 'sole' });
    await seed({ _key: 'g2', repo_id: 'rp1', concept_id: 'shared' });
    await seed({ _key: 'g3', repo_id: 'rp2', concept_id: 'shared' });
    const log = db.collection('ingestion_log');
    await log.save({ _key: 'l1', file_id: 'sole' });
    await log.save({ _key: 'l2', file_id: 'shared' });
    const removed = await store.purgeConceptIngestionLogs('rp1');
    expect(removed).toEqual(['sole']);
    await expect(log.document('l2')).resolves.toBeDefined();
  });

  test('the counters and projections', async () => {
    await seed({
      _key: 'x1',
      repo_id: 'rx',
      concept_id: 'c1',
      body: 'abc',
      index_status: 'indexed',
      links: [{ to_concept_id: 'c2' }]
    });
    await seed({ _key: 'x2', repo_id: 'rx', concept_id: 'c2', body: 'abcdef', index_status: 'failed', links: [] });
    await expect(store.conceptIdsExist('rx', ['c1', 'zz'])).resolves.toEqual(['c1']);
    await expect(store.listOverCeilingCount('rx', 3)).resolves.toEqual([1]);
    await expect(store.listOverCeilingOffenders('rx', 3, 10)).resolves.toEqual([{ concept_id: 'c2', chars: 6 }]);
    await expect(store.countByIndexStatus('rx', 'failed')).resolves.toEqual([1]);
    await expect(store.repoLinkSummary('rx')).resolves.toEqual([{ concept_count: 2, link_count: 1 }]);
    const linkRows = await store.repoLinkRows('rx');
    expect(linkRows.map((r) => r.concept_id)).toEqual(['c1', 'c2']);
    expect(linkRows[0].body).toBeUndefined();
    const manifestRows = await store.metaRowsForManifest('rx');
    expect(manifestRows[0]).toMatchObject({ _key: 'x1', concept_id: 'c1' });
    expect(manifestRows[0].body).toBeUndefined();
    await expect(store.getConceptMetaFromAnyRepo('c2')).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ repo_id: 'rx', concept_id: 'c2' })])
    );
    await expect(store.listReposForConcept('c2')).resolves.toEqual(['rx']);
  });

  test('the repo ident read and the manifest helpers', async () => {
    await db.collection(REPOS).save({ _key: 'ri', repo_id: 'ri', name: 'N', domain: 'D', extra: 'x' });
    const ident = await store.repoIdentFields('ri');
    expect(ident[0]).toMatchObject({ _key: 'ri', name: 'N', domain: 'D' });
    expect(ident[0].extra).toBeUndefined();

    await store.saveManifest({ _key: 'ri', v: 1, keep: 'k' });
    await store.saveManifest({ _key: 'ri', v: 2 });
    await expect(store.readManifestRow('ri')).resolves.toEqual([expect.objectContaining({ v: 2 })]);
    expect((await store.listManifests()).map((m) => m._key)).toContain('ri');
    await store.updateManifestSummary('ri', { summary: 's' });
    await expect(store.readManifestRow('ri')).resolves.toMatchObject([{ summary: 's' }]);
  });

  test('collectionExists and listRepoMetaRows', async () => {
    await expect(store.collectionExists(META)).resolves.toBe(true);
    await expect(store.collectionExists('no-such')).resolves.toBe(false);
    const rows = await store.listRepoMetaRows('rx');
    expect(rows.map((r) => r.concept_id).sort()).toEqual(['c1', 'c2']);
  });
});
