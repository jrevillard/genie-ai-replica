'use strict';
// The edge store against a REAL ArangoDB - the parser-key listing on a
// backtick-quoted graph collection, the {overwriteMode: 'update'} partial
// merge vs the {overwrite: true} replacement, and the swallowed removal
// races. Skips itself without ARANGO_TEST_URL; the CI job refuses a run
// where everything skipped.
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createEdgeStore } = require('../../src/adapters/arangodb/edge-store');

const DB_NAME = 'okf_hex_integration_edge';
const META = 'okf_concepts_meta';
const GRAPH = 'OKF_edge_repo_v1';
const ENTITY = GRAPH + '_ENTITY';
const LINKS = GRAPH + '_LINKS_TO';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let store;
let db;

describeWithDatabase('edge store against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    for (const name of [META, 'okf_repositories', ENTITY]) {
      if (!existing.has(name)) await db.createCollection(name);
    }
    if (!existing.has(LINKS)) await db.createEdgeCollection(LINKS);
    store = createEdgeStore({ getDb: async () => db });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('the meta reads project and filter', async () => {
    const meta = db.collection(META);
    await meta.save({ _key: 'e1', repo_id: 'r1', concept_id: 'c1', links: [{ to_concept_id: 'c2' }], extra: 'x' });
    await meta.save({ _key: 'e2', repo_id: 'r1', concept_id: 'c2', links: null });
    await meta.save({ _key: 'e3', repo_id: 'r2', concept_id: 'c3', links: [] });

    const author = await store.fetchAuthorRows('r1');
    expect(author.map((r) => r.concept_id)).toEqual(['c1']);
    expect(author[0].extra).toBeUndefined();
    await expect(store.fetchConceptIds('r1')).resolves.toEqual(['c1', 'c2']);
    const row = await store.fetchMetaRow('r1', 'c1');
    expect(row[0]).toMatchObject({ concept_id: 'c1', links: [{ to_concept_id: 'c2' }] });
    expect(row[0].extra).toBeUndefined();
    await expect(store.probeRepoConceptIds('r1', ['c1', 'c3', 'zz'])).resolves.toEqual(['c1']);
  });

  test('fetchParserEdgeKeys lists only non-author edges FROM the entity', async () => {
    const links = db.collection(LINKS);
    await links.save({ _key: 'pe1', _from: `${ENTITY}/v1`, _to: `${ENTITY}/v2`, source: 'parser' });
    await links.save({ _key: 'pe2', _from: `${ENTITY}/v1`, _to: `${ENTITY}/v2`, source: 'author' });
    await links.save({ _key: 'pe3', _from: `${ENTITY}/v9`, _to: `${ENTITY}/v2`, source: 'parser' });
    await expect(store.fetchParserEdgeKeys(GRAPH, `${ENTITY}/v1`)).resolves.toEqual(['pe1']);
  });

  test('removeEdgeByKey removes when present and swallows the race', async () => {
    const links = db.collection(LINKS);
    await links.save({ _key: 're1', _from: `${ENTITY}/v1`, _to: `${ENTITY}/v2` });
    await store.removeEdgeByKey(GRAPH, 're1');
    await expect(links.document('re1')).rejects.toMatchObject({ errorNum: 1202 });
    // absent: no throw
    await expect(store.removeEdgeByKey(GRAPH, 're1')).resolves.toBeUndefined();
  });

  test('saveEntity merges (overwriteMode update), saveEdge replaces (overwrite true)', async () => {
    const entity = db.collection(ENTITY);
    await entity.save({ _key: 'v1', kind: 'concept', label: 'old', keep: 'k' });
    await store.saveEntity(GRAPH, { _key: 'v1', label: 'new' });
    await expect(entity.document('v1')).resolves.toMatchObject({ kind: 'concept', label: 'new', keep: 'k' });

    const links = db.collection(LINKS);
    await links.save({ _key: 'se1', _from: `${ENTITY}/v1`, _to: `${ENTITY}/v2`, label: 'old', drop_me: 1 });
    await store.saveEdge(GRAPH, { _key: 'se1', _from: `${ENTITY}/v1`, _to: `${ENTITY}/v2`, label: 'new' });
    const replaced = await links.document('se1');
    expect(replaced).toMatchObject({ label: 'new' });
    expect(replaced.drop_me).toBeUndefined();

    await store.saveAuthorEdge(GRAPH, { _key: 'ae1', _from: `${ENTITY}/v1`, _to: `${ENTITY}/v2`, source: 'author' });
    await store.saveAuthorEdge(GRAPH, {
      _key: 'ae1',
      _from: `${ENTITY}/v1`,
      _to: `${ENTITY}/v2`,
      source: 'author',
      n: 2
    });
    await expect(links.document('ae1')).resolves.toMatchObject({ n: 2 });
  });

  test('fetchEdgeCreatedAt answers the doc, or null for a first write', async () => {
    const links = db.collection(LINKS);
    await links.save({ _key: 'fc1', _from: `${ENTITY}/v1`, _to: `${ENTITY}/v2`, created_at: 'T' });
    await expect(store.fetchEdgeCreatedAt(GRAPH, 'fc1')).resolves.toMatchObject({ created_at: 'T' });
    await expect(store.fetchEdgeCreatedAt(GRAPH, 'nope')).resolves.toBeNull();
  });

  test('fetchRepoDoc maps absence to null', async () => {
    await db.collection('okf_repositories').save({ _key: 'r1', name: 'one' });
    await expect(store.fetchRepoDoc('r1')).resolves.toMatchObject({ name: 'one' });
    await expect(store.fetchRepoDoc('missing')).resolves.toBeNull();
  });
});
