'use strict';
// The producer-documents store against a REAL ArangoDB - the OLD-returning
// conversion patch, the ownership-conditioned close (merge vs replace), the
// source-documents upsert and the duplicate-content join. Skips itself
// without ARANGO_TEST_URL; the CI job refuses a run where everything skipped.
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createProducerDocumentsStore } = require('../../src/adapters/arangodb/producer-documents-store');

const DB_NAME = 'okf_hex_integration_producer';
const REPOS = 'okf_repositories';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let store;
let db;

describeWithDatabase('producer-documents store against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    if (!existing.has(REPOS)) await db.createCollection(REPOS);
    store = createProducerDocumentsStore({ getDb: async () => db });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('patchConversionReturningOld answers the OLD record and writes the patch', async () => {
    const repos = db.collection(REPOS);
    await repos.save({ _key: 'pc1', conversion: { status: 'queued', keep: 'k' } });
    await expect(store.patchConversionReturningOld('pc1', { status: 'running' }, 'NOW')).resolves.toEqual({
      status: 'queued',
      keep: 'k'
    });
    await expect(repos.document('pc1')).resolves.toMatchObject({
      conversion: { status: 'running' },
      updated_at: 'NOW'
    });
    // absent repo: null, no throw
    await expect(store.patchConversionReturningOld('no-such', { a: 1 }, 'N')).resolves.toBeNull();
  });

  test('closeConversionIfOwned only closes the owned queued conversion, merging unless restoring', async () => {
    const repos = db.collection(REPOS);
    await repos.save({ _key: 'cc1', conversion: { status: 'queued', started_at: 'S1', keep: 'k' } });
    // wrong started_at: not owned
    await expect(store.closeConversionIfOwned('cc1', 'OTHER', { status: 'done' }, false, 'N')).resolves.toBe(false);
    // owned: the patch MERGES into the conversion
    await expect(store.closeConversionIfOwned('cc1', 'S1', { status: 'done' }, false, 'N')).resolves.toBe(true);
    await expect(repos.document('cc1')).resolves.toMatchObject({ conversion: { status: 'done', keep: 'k' } });
    // no longer queued: refused
    await expect(store.closeConversionIfOwned('cc1', 'S1', { status: 'x' }, false, 'N')).resolves.toBe(false);

    // restore: the patch REPLACES the conversion
    await repos.save({ _key: 'cc2', conversion: { status: 'queued', started_at: 'S2', keep: 'k' } });
    await expect(store.closeConversionIfOwned('cc2', 'S2', { restored: true }, true, 'N')).resolves.toBe(true);
    await expect(repos.document('cc2')).resolves.toMatchObject({ conversion: { restored: true } });
    const cc2 = await repos.document('cc2');
    expect(cc2.conversion.keep).toBeUndefined();
  });

  test('upsertSourceDocuments keeps the non-listed entries and appends the new docs', async () => {
    const repos = db.collection(REPOS);
    await repos.save({
      _key: 'ud1',
      source_documents: [{ file_id: 'keep-me' }, { file_id: 'replace-me' }]
    });
    await expect(store.upsertSourceDocuments('ud1', ['replace-me'], [{ file_id: 'new' }], 'NOW')).resolves.toBe(true);
    await expect(repos.document('ud1')).resolves.toMatchObject({
      source_documents: [{ file_id: 'keep-me' }, { file_id: 'new' }],
      updated_at: 'NOW'
    });
    await expect(store.upsertSourceDocuments('no-such', [], [], 'N')).resolves.toBe(false);
  });

  test('fetchDuplicateContentRow finds the OLDEST other live repo carrying the hash', async () => {
    const repos = db.collection(REPOS);
    await repos.save({
      _key: 'dup-self',
      repo_id: 'dup-self',
      created_at: '2026-01-01',
      source_documents: [{ file_id: 's', file_hash: 'H' }]
    });
    await repos.save({
      _key: 'dup-b',
      repo_id: 'dup-b',
      name: 'B',
      created_at: '2026-02-01',
      source_documents: [{ file_id: 'fb', file_name: 'b.pdf', file_hash: 'H' }]
    });
    await repos.save({
      _key: 'dup-a',
      repo_id: 'dup-a',
      name: 'A',
      created_at: '2026-01-15',
      source_documents: [{ file_id: 'fa', file_name: 'a.pdf', file_hash: 'H' }]
    });
    await repos.save({
      _key: 'dup-ret',
      repo_id: 'dup-ret',
      lifecycle_state: 'retracted',
      created_at: '2025-01-01',
      source_documents: [{ file_id: 'fr', file_hash: 'H' }]
    });
    await repos.save({
      _key: 'dup-del',
      repo_id: 'dup-del',
      deleted_at: 'x',
      created_at: '2025-01-01',
      source_documents: [{ file_id: 'fd', file_hash: 'H' }]
    });

    const row = await store.fetchDuplicateContentRow('dup-self', ['H']);
    expect(row).toMatchObject({ repo_id: 'dup-a', name: 'A', dupFiles: [{ file_id: 'fa', file_name: 'a.pdf' }] });
    await expect(store.fetchDuplicateContentRow('dup-self', ['none'])).resolves.toBeUndefined();
  });

  test('repoDocExists and patchConversion', async () => {
    const repos = db.collection(REPOS);
    await expect(store.repoDocExists('dup-a')).resolves.toBe(true);
    await expect(store.repoDocExists('gone')).resolves.toBe(false);
    await store.patchConversion('dup-a', { status: 'running' }, 'N');
    await expect(repos.document('dup-a')).resolves.toMatchObject({
      conversion: { status: 'running' },
      updated_at: 'N'
    });
    await expect(store.fetchRepoDoc('dup-a')).resolves.toBeDefined();
    await expect(store.fetchRepoDoc('gone')).resolves.toBeNull();
  });
});
