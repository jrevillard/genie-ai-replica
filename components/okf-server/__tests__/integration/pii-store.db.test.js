'use strict';
// The pii store against a REAL ArangoDB - the @@meta bind, the upsert's
// unique-index guard, the per-state counts, the stamped file listing and the
// scan-run lifecycle. Skips itself without ARANGO_TEST_URL; the CI job
// refuses a run where everything skipped.
const { aql } = require('arangojs');
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createPiiStore } = require('../../src/adapters/arangodb/pii-store');

const DB_NAME = 'okf_hex_integration_pii';
const META = 'okf_concepts_meta';
const REPOS = 'okf_repositories';
const FILES = 'files';
const RUNS = 'okf_pii_scan_runs';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let store;
let db;

describeWithDatabase('pii store against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    for (const name of [META, REPOS, FILES]) if (!existing.has(name)) await db.createCollection(name);
    await db.collection(META).ensureIndex({ type: 'persistent', fields: ['repo_id', 'concept_id'], unique: true });
    // The lease vocabulary is injected (the adapter imports no host module).
    store = createPiiStore({ getDb: async () => db, aql, runLease: require('../../src/host/http/lib/run-lease') });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('findConceptRow rejects falsy ids and maps absence to null', async () => {
    await expect(store.findConceptRow(undefined, 'c')).rejects.toThrow(/requires repo_id and concept_id/);
    await expect(store.findConceptRow('r1', 'nope')).resolves.toBeNull();
  });

  test('upsertConceptRow creates then updates, and the unique index guards the race', async () => {
    await expect(store.upsertConceptRow('r1', 'c1', { pii_state: 'unknown' })).resolves.toBe('created');
    await expect(store.upsertConceptRow('r1', 'c1', { pii_state: 'hit' })).resolves.toBe('updated');
    await expect(store.findConceptRow('r1', 'c1')).resolves.toMatchObject({ pii_state: 'hit' });
    // the engine's unique index on (repo_id, concept_id) is real
    await expect(db.collection(META).save({ repo_id: 'r1', concept_id: 'c1' })).rejects.toMatchObject({
      errorNum: 1210
    });
  });

  test('the flagged reads and the state counts', async () => {
    await db.collection(META).save({ _key: 'p2', repo_id: 'r2', concept_id: 'b', pii_state: 'hit' });
    await db.collection(META).save({ _key: 'p3', repo_id: 'r2', concept_id: 'a', pii_state: 'hit' });
    await db.collection(META).save({ _key: 'p4', repo_id: 'r2', concept_id: 'c', pii_state: 'clean' });
    await db.collection(META).save({ _key: 'p5', repo_id: 'r2', concept_id: 'd' });
    const flagged = await store.listFlaggedConcepts('r2');
    expect(flagged.map((r) => r.concept_id)).toEqual(['a', 'b']);
    await expect(store.countFlaggedConcepts('r2')).resolves.toBe(2);
    const states = await store.countConceptsByState('r2');
    expect(states).toEqual(
      expect.arrayContaining([
        { state: 'hit', n: 2 },
        { state: 'clean', n: 1 },
        { state: null, n: 1 }
      ])
    );
  });

  test('the files reads and the stamped listing', async () => {
    const files = db.collection(FILES);
    await files.save({
      _key: 'f1',
      file_id: 'F1',
      file_name: 'old.pdf',
      repo_id: 'rf',
      okf_repo_id: 'of',
      uploaded_date: '2026-01-01'
    });
    await files.save({
      _key: 'f2',
      file_id: 'F2',
      file_name: 'new.pdf',
      repo_id: 'rf',
      okf_repo_id: 'of',
      uploaded_date: '2026-02-01'
    });
    await files.save({ _key: 'f3', file_id: 'F3', repo_id: 'other', okf_repo_id: 'of2' });

    await expect(store.getFileDoc('F1')).resolves.toMatchObject({ file_name: 'old.pdf' });
    await expect(store.listRepoFileIds('rf')).resolves.toEqual(['F2', 'F1']);
    const stamped = await store.listFilesByStamp('okf_repo_id', 'of');
    expect(stamped.map((f) => f.file_id)).toEqual(['F2', 'F1']);
    expect(stamped[0].repo_id).toBeUndefined();
  });

  test('listConceptIds sorts and drops non-string ids', async () => {
    await expect(store.listConceptIds('')).resolves.toEqual([]);
    const ids = await store.listConceptIds('r2');
    expect(ids).toEqual(['a', 'b', 'c', 'd']);
  });

  test('the scan-run lifecycle self-heals its collection and indexes', async () => {
    await store.ensureScanRuns();
    const idx = (await db.collection(RUNS).indexes()).filter((i) => i.type === 'persistent');
    expect(idx.some((i) => (i.fields || []).join(',') === 'repo_id')).toBe(true);
    expect(idx.some((i) => (i.fields || []).join(',') === 'created_at')).toBe(true);

    await store.saveScanRun({ _key: 'run1', status: 'running' });
    await expect(store.getScanRun('run1')).resolves.toMatchObject({ status: 'running' });
    await store.updateScanRunProgress('run1', { progress: 50 });
    await expect(store.getScanRun('run1')).resolves.toMatchObject({ progress: 50 });
    await store.replaceScanRun('run1', { status: 'done' });
    await expect(store.getScanRun('run1')).resolves.toEqual({
      _key: 'run1',
      _id: expect.any(String),
      _rev: expect.any(String),
      status: 'done'
    });

    await store.saveScanRun({ _key: 'run2', status: 'running' });
    await store.saveScanRun({ _key: 'run3', status: 'done' });
    await expect(store.sweepRunningScans()).resolves.toBe(1);
    await expect(store.getScanRun('run2')).resolves.toMatchObject({
      status: 'failed',
      error: { code: 'PII_SCAN_INTERRUPTED' }
    });
    await expect(store.getScanRun('run3')).resolves.toMatchObject({ status: 'done' });
  });

  test('the repo doc read/write', async () => {
    const repos = db.collection(REPOS);
    await repos.save({ _key: 'pr1', pii_version: 1 });
    await expect(store.getRepoDoc('pr1')).resolves.toMatchObject({ pii_version: 1 });
    await store.updateRepoDoc('pr1', { pii_version: 2 });
    await expect(store.getRepoDoc('pr1')).resolves.toMatchObject({ pii_version: 2 });
    await expect(store.getRepoDoc('gone')).resolves.toBeNull();
  });
});
