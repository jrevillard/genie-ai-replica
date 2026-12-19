'use strict';
// The shared absence/ensure helpers against a REAL ArangoDB - the error
// shapes are the server's, not a fake's: 1202 (document), 1203 (collection),
// 1207 (duplicate collection), 1200 (revision conflict) and 1210 (unique).
// Skips itself without ARANGO_TEST_URL; the CI job refuses a run where
// everything skipped.
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const {
  isArangoNotFound,
  isArangoConflict,
  isArangoCollectionNotFound,
  isArangoUniqueViolation,
  isDuplicateCollection,
  fetchDocOrNull,
  createCollectionIfAbsent
} = require('../../src/adapters/arangodb/absence');

const DB_NAME = 'okf_hex_integration_absence';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let db;

describeWithDatabase('the absence helpers against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('fetchDocOrNull maps the engine 1202 to null and keeps a real fault a throw', async () => {
    const col = await db.createCollection('docs');
    await col.save({ _key: 'present' });
    await expect(fetchDocOrNull(db, 'docs', 'present')).resolves.toMatchObject({ _key: 'present' });
    await expect(fetchDocOrNull(db, 'docs', 'missing')).resolves.toBeNull();
    // a missing collection is a fault for a document read, never absence
    await expect(fetchDocOrNull(db, 'no-such-collection', 'x')).rejects.toMatchObject({ errorNum: 1203 });
  });

  test('createCollectionIfAbsent is ensure-first and survives the duplicate', async () => {
    await expect(createCollectionIfAbsent(db, 'ensure_me')).resolves.toBe(true);
    await expect(createCollectionIfAbsent(db, 'ensure_me')).resolves.toBe(false);
    // the RACE: both calls see the collection absent, one create answers 1207
    const answers = await Promise.all([
      createCollectionIfAbsent(db, 'ensure_race'),
      createCollectionIfAbsent(db, 'ensure_race')
    ]);
    expect(answers.sort()).toEqual([false, true]);
  });

  test('the classifiers read the SERVER shapes', async () => {
    const col = await db.createCollection('classify');
    await col.save({ _key: 'k1', v: 1 });
    // document absent -> 1202, classified as not-found
    const absent = await col.document('nope').catch((e) => e);
    expect(absent.errorNum).toBe(1202);
    expect(isArangoNotFound(absent)).toBe(true);
    expect(isArangoCollectionNotFound(absent)).toBe(false);

    // missing collection -> 1203, only the collection classifier accepts it
    const noCol = await db
      .collection('no-such')
      .document('x')
      .catch((e) => e);
    expect(noCol.errorNum).toBe(1203);
    expect(isArangoNotFound(noCol)).toBe(false);
    expect(isArangoCollectionNotFound(noCol)).toBe(true);

    // duplicate create -> 1207, classified as duplicate
    const dup = await db.createCollection('classify').catch((e) => e);
    expect(dup.errorNum).toBe(1207);
    expect(isDuplicateCollection(dup)).toBe(true);
    expect(isArangoNotFound(dup)).toBe(false);

    // stale revision replace -> 1200, classified as conflict
    const doc = await col.document('k1');
    await col.replace('k1', { _rev: doc._rev, v: 2 });
    const conflict = await col.replace('k1', { _rev: doc._rev, v: 3 }, { ignoreRevs: false }).catch((e) => e);
    expect(conflict.errorNum).toBe(1200);
    expect(isArangoConflict(conflict)).toBe(true);

    // unique violation -> 1210
    const uniq = await db.createCollection('uniq');
    await uniq.ensureIndex({ type: 'persistent', fields: ['email'], unique: true, name: 'uniq_email' });
    await uniq.save({ _key: 'u1', email: 'a@b' });
    const uniqueErr = await uniq.save({ _key: 'u2', email: 'a@b' }).catch((e) => e);
    expect(uniqueErr.errorNum).toBe(1210);
    expect(isArangoUniqueViolation(uniqueErr)).toBe(true);
  });
});
