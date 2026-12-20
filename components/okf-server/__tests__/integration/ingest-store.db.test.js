'use strict';
// The ingest store against a REAL ArangoDB - the write counts (arangojs 8
// reports them at extra.stats.writesExecuted, the #2660 defect), the aql
// templates over collection handles, the MERGE conversion patch and the
// guards. Skips itself without ARANGO_TEST_URL; the CI job refuses a run
// where everything skipped.
const { aql } = require('arangojs');
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createIngestStore } = require('../../src/adapters/arangodb/ingest-store');

const DB_NAME = 'okf_hex_integration_ingest';
const REPOS = 'okf_repositories';
const META = 'okf_concepts_meta';
const GRAPH = 'OKF_ingest_repo_v1';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let store;
let db;

describeWithDatabase('ingest store against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    for (const name of [REPOS, META, 'ingestion_log']) {
      if (!existing.has(name)) await db.createCollection(name);
    }
    store = createIngestStore({ getDb: async () => db, aql });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('the counts', async () => {
    const meta = db.collection(META);
    await meta.save({ _key: 'n1', repo_id: 'rc', pii_state: 'unknown' });
    await meta.save({ _key: 'n2', repo_id: 'rc' });
    await meta.save({ _key: 'n3', repo_id: 'rc', pii_state: 'scanned' });
    await meta.save({ _key: 'n4', repo_id: 'other', pii_state: 'unknown' });
    await expect(store.countConceptMeta('rc')).resolves.toBe(3);
    await expect(store.countUnscannedConceptMeta('rc')).resolves.toBe(2);
    await expect(store.countConceptMeta('empty')).resolves.toBe(0);
  });

  test('the repo doc patches: plain update, MERGE conversion, classification, curation replace', async () => {
    const repos = db.collection(REPOS);
    await repos.save({ _key: 'rd', name: 'N', conversion: { status: 'running', keep: 'k' }, curation: { old: 1 } });
    await store.updateRepoDoc('rd', { name: 'N2' });
    await store.mergeConversionRecord('rd', { stage: 'fetch' });
    await store.updateRepoClassification('rd', { cls: 'x' });
    await store.updateRepoCuration('rd', { new: 2 });
    const doc = await repos.document('rd');
    expect(doc.name).toBe('N2');
    expect(doc.conversion).toEqual({ status: 'running', keep: 'k', stage: 'fetch' });
    expect(doc.classification).toEqual({ cls: 'x' });
    // UPDATE merges nested objects by default (mergeObjects) - the patch adds
    expect(doc.curation).toEqual({ old: 1, new: 2 });
    // absent repo: no throw, no write
    await expect(store.mergeConversionRecord('no-such', { a: 1 })).resolves.toBeUndefined();
  });

  test('collectRowGraphNames is distinct and drops nulls', async () => {
    const meta = db.collection(META);
    await meta.save({ _key: 'g1', repo_id: 'rg', graph_name: 'G1' });
    await meta.save({ _key: 'g2', repo_id: 'rg', graph_name: 'G1' });
    await meta.save({ _key: 'g3', repo_id: 'rg', graph_name: 'G2' });
    await meta.save({ _key: 'g4', repo_id: 'rg' });
    await expect(store.collectRowGraphNames('rg')).resolves.toEqual(expect.arrayContaining(['G1', 'G2']));
    await expect(store.collectRowGraphNames('rg')).resolves.toHaveLength(2);
  });

  test('removeRepoConceptRows removes exactly the repo rows', async () => {
    const meta = db.collection(META);
    await meta.save({ _key: 'd1', repo_id: 'rdel' });
    await meta.save({ _key: 'd2', repo_id: 'rdel' });
    await meta.save({ _key: 'd3', repo_id: 'rkeep' });
    await store.removeRepoConceptRows('rdel');
    await expect(store.countConceptMeta('rdel')).resolves.toBe(0);
    await expect(store.countConceptMeta('rkeep')).resolves.toBe(1);
  });

  test('truncateGraphCollections empties existing collections and tolerates missing ones', async () => {
    const src = await db.createCollection(GRAPH + '_SOURCE');
    await src.save({ _key: 's1' });
    await src.save({ _key: 's2' });
    // _ENTITY/_HAS_SOURCE/_LINKS_TO do not exist - the absence is tolerated
    await expect(store.truncateGraphCollections([GRAPH])).resolves.toBeUndefined();
    await expect(src.count()).resolves.toMatchObject({ count: 0 });
  });

  test('the graph removals return the REAL write counts (#2660)', async () => {
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    const src = existing.has(GRAPH + '_SOURCE')
      ? db.collection(GRAPH + '_SOURCE')
      : await db.createCollection(GRAPH + '_SOURCE');
    const entity = existing.has(GRAPH + '_ENTITY')
      ? db.collection(GRAPH + '_ENTITY')
      : await db.createCollection(GRAPH + '_ENTITY');
    const hasSource = existing.has(GRAPH + '_HAS_SOURCE')
      ? db.collection(GRAPH + '_HAS_SOURCE')
      : await db.createEdgeCollection(GRAPH + '_HAS_SOURCE');
    const links = existing.has(GRAPH + '_LINKS_TO')
      ? db.collection(GRAPH + '_LINKS_TO')
      : await db.createEdgeCollection(GRAPH + '_LINKS_TO');

    await src.save({ _key: 'c1', file_id: 'concept-x', metadata: { file_id: 'concept-x' } });
    await src.save({ _key: 'c2', metadata: { file_id: 'concept-x' } });
    await src.save({ _key: 'c3', file_id: 'other' });
    const chunkIds = await store.fetchConceptChunkIds(GRAPH, 'concept-x');
    expect(chunkIds.sort()).toEqual([`${GRAPH}_SOURCE/c1`, `${GRAPH}_SOURCE/c2`]);

    const v = await entity.save({ _key: 'v1' });
    await hasSource.save({ _from: v._id, _to: `${GRAPH}_SOURCE/c1` });
    await hasSource.save({ _from: v._id, _to: `${GRAPH}_SOURCE/c2` });
    await hasSource.save({ _from: v._id, _to: `${GRAPH}_SOURCE/c3` });
    await links.save({ _from: v._id, _to: `${GRAPH}_ENTITY/v2` });
    await links.save({ _from: `${GRAPH}_ENTITY/v2`, _to: v._id });
    await links.save({ _from: `${GRAPH}_ENTITY/v2`, _to: `${GRAPH}_ENTITY/v3` });

    // the counts are the engine's writesExecuted, never the legacy 0
    await expect(store.removeHasSourceEdges(GRAPH, chunkIds)).resolves.toBe(2);
    await expect(store.removeSourceChunks(GRAPH, chunkIds)).resolves.toBe(2);
    await expect(store.removeLinksToEdges(GRAPH, v._id)).resolves.toBe(2);
    await expect(store.removeEntityVertex(GRAPH, v._id)).resolves.toBe(1);

    await expect(src.document('c3')).resolves.toBeDefined();
    // exactly the untouched edge remains
    await expect(links.count()).resolves.toMatchObject({ count: 1 });
  });

  test('sweepReverseLinks prunes the matching link from other concepts', async () => {
    const meta = db.collection(META);
    await meta.save({
      _key: 'rv1',
      repo_id: 'rr',
      concept_id: 'c1',
      links: [{ to_concept_id: 'dead' }, { to_concept_id: 'alive' }]
    });
    await meta.save({ _key: 'rv2', repo_id: 'rr', concept_id: 'c2', links: [{ to_concept_id: 'dead' }] });
    await meta.save({ _key: 'rv3', repo_id: 'rr', concept_id: 'c3', links: [{ to_concept_id: 'alive' }] });
    await expect(store.sweepReverseLinks('rr', 'dead')).resolves.toBe(2);
    await expect(meta.document('rv1')).resolves.toMatchObject({ links: [{ to_concept_id: 'alive' }] });
    await expect(meta.document('rv3')).resolves.toMatchObject({ links: [{ to_concept_id: 'alive' }] });
  });

  test('purgeConceptLogRows respects the shared-id guard', async () => {
    const meta = db.collection(META);
    const log = db.collection('ingestion_log');
    await meta.save({ _key: 'pl1', repo_id: 'rp', concept_id: 'shared-id' });
    await meta.save({ _key: 'pl2', repo_id: 'other', concept_id: 'shared-id' });
    await meta.save({ _key: 'pl3', repo_id: 'rp', concept_id: 'sole-id' });
    await log.save({ _key: 'lg1', file_id: 'shared-id' });
    await log.save({ _key: 'lg2', file_id: 'sole-id' });
    await expect(store.purgeConceptLogRows('rp', 'shared-id')).resolves.toBe(0);
    await expect(log.document('lg1')).resolves.toBeDefined();
    await expect(store.purgeConceptLogRows('rp', 'sole-id')).resolves.toBe(1);
    await expect(log.document('lg2')).rejects.toMatchObject({ errorNum: 1202 });
  });
});
