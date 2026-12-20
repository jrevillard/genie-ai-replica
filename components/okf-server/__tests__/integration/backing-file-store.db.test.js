'use strict';
// The backing-file store against a REAL ArangoDB - the files projections, the
// live-repo join over source_documents, and the lazy-cursor write whose
// .all() is load-bearing. Skips itself without ARANGO_TEST_URL; the CI job
// refuses a run where everything skipped.
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createBackingFileStore } = require('../../src/adapters/arangodb/backing-file-store');

const DB_NAME = 'okf_hex_integration_backing';
const REPOS = 'okf_repositories';
const FILES = 'files';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let store;
let db;

describeWithDatabase('backing-file store against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    for (const name of [REPOS, FILES]) if (!existing.has(name)) await db.createCollection(name);
    store = createBackingFileStore({ getDb: async () => db });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('the files reads project and filter on both stamps', async () => {
    const files = db.collection(FILES);
    await files.save({ _key: 'bf1', file_id: 'f1', file_name: 'a.pdf', repo_id: 'r1', okf_repo_id: 'o1', extra: 'x' });
    await files.save({
      _key: 'bf2',
      file_id: 'f2',
      file_name: 'b.pdf',
      repo_id: 'r2',
      okf_repo_id: 'o1',
      is_bundle: true
    });
    await files.save({ _key: 'bf3', file_id: 'f3', file_name: 'c.pdf', repo_id: 'r1', okf_repo_id: 'o2' });

    const byRepo = await store.listFilesByRepoId('r1');
    expect(byRepo.map((f) => f.file_id).sort()).toEqual(['f1', 'f3']);
    expect(byRepo[0].extra).toBeUndefined();
    const byOkf = await store.listFilesByOkfRepoId('o1');
    expect(byOkf.map((f) => f.file_id).sort()).toEqual(['f1', 'f2']);
    const one = await store.findFileById('f2');
    expect(one).toEqual([expect.objectContaining({ file_id: 'f2', is_bundle: true })]);
    await expect(store.findFileById('nope')).resolves.toEqual([]);
  });

  test('otherLiveRepo answers the OTHER live repo carrying the file, by its id', async () => {
    const repos = db.collection(REPOS);
    await repos.save({ _key: 'or1', repo_id: 'or1', source_documents: [{ file_id: 'shared-f' }] });
    await repos.save({ _key: 'or2', repo_id: 'or2', source_documents: [{ file_id: 'shared-f' }] });
    await repos.save({ _key: 'or3', repo_id: 'or3', deleted_at: 'x', source_documents: [{ file_id: 'shared-f' }] });
    // the AQL returns repo_id strings - the adapter must answer the string
    await expect(store.otherLiveRepo('or1', 'shared-f')).resolves.toBe('or2');
    await expect(store.otherLiveRepo('or9', 'nobody-has-it')).resolves.toBeNull();
  });

  test('clearOkfRepoStamp clears only the matching pair and counts the rows', async () => {
    const files = db.collection(FILES);
    await files.save({ _key: 'bf4', file_id: 'f4', okf_repo_id: 'o9' });
    await files.save({ _key: 'bf5', file_id: 'f4', okf_repo_id: 'o8' });
    await expect(store.clearOkfRepoStamp('o9', 'f4')).resolves.toBe(1);
    await expect(files.document('bf4')).resolves.toMatchObject({ okf_repo_id: null });
    await expect(files.document('bf5')).resolves.toMatchObject({ okf_repo_id: 'o8' });
    await expect(store.clearOkfRepoStamp('o9', 'f4')).resolves.toBe(0);
  });

  test('fetchRepoDoc maps absence to null', async () => {
    await db.collection(REPOS).save({ _key: 'fr1', repo_id: 'fr1' });
    await expect(store.fetchRepoDoc('fr1')).resolves.toBeDefined();
    await expect(store.fetchRepoDoc('none')).resolves.toBeNull();
  });
});
