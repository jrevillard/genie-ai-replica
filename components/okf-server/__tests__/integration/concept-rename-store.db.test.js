'use strict';
// The concept-rename store against a REAL ArangoDB - the statements the fake
// db cannot validate: the MERGE that must preserve every non-matching link
// field, the shared-id guard on the ingestion log, and the graph re-wiring.
// Skips itself without ARANGO_TEST_URL; the CI job refuses a run where
// everything skipped.
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createConceptRenameStore } = require('../../src/adapters/arangodb/concept-rename-store');

const DB_NAME = 'okf_hex_integration_rename';
const META = 'okf_concepts_meta';
const GRAPH = 'OKF_rename_repo_v1';
const SOURCE = GRAPH + '_SOURCE';
const ENTITY = GRAPH + '_ENTITY';
const LINKS = GRAPH + '_LINKS_TO';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let store;
let db;

describeWithDatabase('concept-rename store against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    // ensure-first per run: every test must stand alone
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    for (const name of [META, 'ingestion_log', SOURCE, ENTITY]) {
      if (!existing.has(name)) await db.createCollection(name);
    }
    if (!existing.has(LINKS)) await db.createEdgeCollection(LINKS);
    store = createConceptRenameStore({ getDb: async () => db });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('followReverseLinks rewrites only the matching link, preserving every other field', async () => {
    const meta = db.collection(META);
    await meta.save({
      _key: 'u1',
      repo_id: 'r1',
      concept_id: 'c1',
      links: [
        { to_concept_id: 'old', label: 'a', target: 't', type: 'rel' },
        { to_concept_id: 'other', label: 'b' }
      ]
    });
    await meta.save({ _key: 'u2', repo_id: 'r1', concept_id: 'c2', links: [{ to_concept_id: 'old' }] });
    // excluded: the new id's own row, another repo, and a non-matching row
    await meta.save({ _key: 'n1', repo_id: 'r1', concept_id: 'new', links: [{ to_concept_id: 'old' }] });
    await meta.save({ _key: 'o1', repo_id: 'r2', concept_id: 'c3', links: [{ to_concept_id: 'old' }] });
    await meta.save({ _key: 'x1', repo_id: 'r1', concept_id: 'c4', links: [{ to_concept_id: 'zz' }] });

    await expect(store.followReverseLinks('r1', 'old', 'new')).resolves.toBe(2);

    const u1 = await meta.document('u1');
    expect(u1.links).toEqual([
      { to_concept_id: 'new', label: 'a', target: 't', type: 'rel' },
      { to_concept_id: 'other', label: 'b' }
    ]);
    await expect(meta.document('n1')).resolves.toMatchObject({ links: [{ to_concept_id: 'old' }] });
    await expect(meta.document('o1')).resolves.toMatchObject({ links: [{ to_concept_id: 'old' }] });
    await expect(meta.document('x1')).resolves.toMatchObject({ links: [{ to_concept_id: 'zz' }] });
  });

  test('moveRow writes the id and path but never bumps updated_at (the drain FIFO key)', async () => {
    const meta = db.collection(META);
    await meta.save({
      _key: 'm1',
      repo_id: 'r1',
      concept_id: 'c-old',
      path: 'p/old.md',
      updated_at: '2020-01-01T00:00:00Z'
    });
    await store.moveRow('m1', 'c-new', 'p/new.md');
    await expect(meta.document('m1')).resolves.toMatchObject({
      concept_id: 'c-new',
      path: 'p/new.md',
      updated_at: '2020-01-01T00:00:00Z'
    });
  });

  test('followIngestionLog respects the shared-id guard', async () => {
    const meta = db.collection(META);
    const log = db.collection('ingestion_log');
    await log.save({ _key: 'l1', file_id: 'shared-old' });
    await log.save({ _key: 'l2', file_id: 'shared-old' });
    // another repo still holds the old id -> the log rows must NOT move
    await meta.save({ _key: 's1', repo_id: 'r2', concept_id: 'shared-old' });
    await expect(store.followIngestionLog('r1', 'shared-old', 'shared-new')).resolves.toBe(0);
    await expect(log.document('l1')).resolves.toMatchObject({ file_id: 'shared-old' });

    // once the id is repo-private the log follows
    await meta.remove('s1');
    await expect(store.followIngestionLog('r1', 'shared-old', 'shared-new')).resolves.toBe(2);
    await expect(log.document('l1')).resolves.toMatchObject({ file_id: 'shared-new' });
    await expect(log.document('l2')).resolves.toMatchObject({ file_id: 'shared-new' });
  });

  test('the graph move: chunk ids, chunk rewrite, vertex re-wire, insert and remove', async () => {
    const src = db.collection(SOURCE);
    await src.save({ _key: 'k1', file_id: 'old', metadata: { file_id: 'old', page: 3 } });
    await src.save({ _key: 'k2', metadata: { file_id: 'old' } });
    await src.save({ _key: 'k3', file_id: 'keep' });

    const ids = await store.findChunkIds(GRAPH, 'old');
    expect(ids.sort()).toEqual([`${SOURCE}/k1`, `${SOURCE}/k2`]);
    await store.moveChunks(GRAPH, ids, 'new');
    await expect(src.document('k1')).resolves.toMatchObject({ file_id: 'new', metadata: { file_id: 'new', page: 3 } });
    await expect(src.document('k3')).resolves.toMatchObject({ file_id: 'keep' });

    const entity = db.collection(ENTITY);
    await entity.save({ _key: 'v1', label: 'old vertex' });
    const vid = `${ENTITY}/v1`;
    const nvid = `${ENTITY}/v2`;
    const found = await store.findVertex(GRAPH, vid);
    expect(found.map((v) => v._key)).toEqual(['v1']);

    const links = db.collection(LINKS);
    await links.save({ _key: 'e1', _from: vid, _to: `${ENTITY}/other` });
    await links.save({ _key: 'e2', _from: `${ENTITY}/other`, _to: vid });
    await links.save({ _key: 'e3', _from: `${ENTITY}/other`, _to: `${ENTITY}/other2` });
    await store.rewireLinksToEdges(GRAPH, vid, nvid);
    await expect(links.document('e1')).resolves.toMatchObject({ _from: nvid, _to: `${ENTITY}/other` });
    await expect(links.document('e2')).resolves.toMatchObject({ _from: `${ENTITY}/other`, _to: nvid });
    await expect(links.document('e3')).resolves.toMatchObject({ _from: `${ENTITY}/other`, _to: `${ENTITY}/other2` });

    await store.insertEntity(GRAPH, { _key: 'v2', label: 'new vertex' });
    await expect(entity.document('v2')).resolves.toMatchObject({ label: 'new vertex' });
    await store.removeEntity(GRAPH, 'v1');
    await expect(entity.document('v1')).rejects.toMatchObject({ errorNum: 1202 });
  });
});
