// Unit test of the arangodb user-deletion-store adapter with a fake db: it
// pins the tombstone filter (digest bound, not computed in AQL), the remove
// and the soft-delete write.
const { createUserDeletionStore } = require('../../src/adapters/arangodb/user-deletion-store');

function fakeDb(row) {
  const cursor = { next: jest.fn().mockResolvedValue(row) };
  const query = jest.fn().mockResolvedValue(cursor);
  return { db: { query }, query };
}

describe('adapters/arangodb user-deletion-store', () => {
  it('looks the tombstone up by the bound digest and answers the document', async () => {
    const doc = { _key: 'u-erased', deleted: true, iss_sub: null, erased_key: 'digest' };
    const { db, query } = fakeDb(doc);

    await expect(createUserDeletionStore({ getDb: () => db }).findErasedTombstone('digest')).resolves.toBe(doc);

    const [template] = query.mock.calls[0];
    expect(template.query).toContain('u.iss_sub == null AND u.deleted == true AND u.erased_key == ');
    expect(Object.values(template.bindVars)).toContain('digest');
  });

  it('answers null when no tombstone matches', async () => {
    const { db } = fakeDb(undefined);
    await expect(createUserDeletionStore({ getDb: () => db }).findErasedTombstone('d')).resolves.toBeNull();
  });

  it('detects an in-place soft-delete by key and excludes an erased identity', async () => {
    const { db, query } = fakeDb('u1');

    await expect(createUserDeletionStore({ getDb: () => db }).isSoftDeleted('u1')).resolves.toBe(true);

    const [template] = query.mock.calls[0];
    expect(template.query).toContain('u._key == ');
    expect(template.query).toContain('u.deleted == true AND u.iss_sub != null');
    expect(template.query).toContain('LIMIT 1');
    expect(template.query).toContain('RETURN u._key');
    expect(Object.values(template.bindVars)).toContain('u1');
  });

  it('answers false when the document is not soft-deleted', async () => {
    const { db } = fakeDb(undefined);
    await expect(createUserDeletionStore({ getDb: () => db }).isSoftDeleted('u1')).resolves.toBe(false);
  });

  it('removes the document by key', async () => {
    const { db, query } = fakeDb(undefined);

    await createUserDeletionStore({ getDb: () => db }).removeUser('user-dup');

    const [template] = query.mock.calls[0];
    expect(template.query).toContain('REMOVE { _key: ');
    expect(Object.values(template.bindVars)).toContain('user-dup');
  });

  it('soft-deletes by iss_sub and answers the updated document', async () => {
    const updated = { _key: 'u1', deleted: true, deletedAt: 'T', updatedAt: 'T' };
    const { db, query } = fakeDb(updated);

    await expect(createUserDeletionStore({ getDb: () => db }).markDeleted('iss#sub', 'T')).resolves.toBe(updated);

    const [template] = query.mock.calls[0];
    expect(template.query).toContain('UPDATE u WITH { deleted: true, deletedAt: ');
    expect(Object.values(template.bindVars)).toEqual(expect.arrayContaining(['iss#sub', 'T']));
  });

  it('erases the document structurally: KEEP of the system fields plus the erasure markers (#1469)', async () => {
    const { db, query } = fakeDb(undefined);
    const keepFields = ['createdAt', 'updatedAt', 'erased_key'];

    await createUserDeletionStore({ getDb: () => db }).eraseUser('u1', 'digest', keepFields);

    const [template] = query.mock.calls[0];
    expect(template.query).toContain('FILTER u._key == ');
    // Structural erasure: a REPLACE whose KEEP carries ONLY the system-owned
    // fields — every other field drops, no null-list to maintain (#1469)
    expect(template.query).toContain('REPLACE u WITH MERGE(KEEP(u, ');
    expect(template.query).toContain('deleted: true');
    expect(template.query).toContain('erased_key: ');
    expect(template.query).toContain('? u.erased_key');
    expect(template.query).toContain('roles: []');
    expect(template.query).toContain('active: false');
    expect(template.bindVars).toEqual({ value0: 'u1', value1: keepFields, value2: 'digest' });
  });

  it('keeps the existing tombstone on a re-delete (erasedKey null)', async () => {
    const { db, query } = fakeDb(undefined);

    await createUserDeletionStore({ getDb: () => db }).eraseUser('u1', null, []);

    const [template] = query.mock.calls[0];
    expect(template.query).toContain('? u.erased_key');
    expect(template.bindVars).toEqual({ value0: 'u1', value1: [], value2: null });
  });

  describe('removeDuplicatesByTombstone', () => {
    // The candidates query drains a cursor; the per-match REMOVE queries run
    // afterwards. fakeDb answers every query with the same cursor shape, so
    // the candidate row list drives the match.
    function fakeCandidatesDb(candidateRows) {
      const query = jest.fn().mockImplementation(async () => ({
        all: jest.fn().mockResolvedValue(candidateRows),
        next: jest.fn().mockResolvedValue(undefined)
      }));
      return { db: { query }, query };
    }

    it('removes the candidate whose iss_sub digests to the tombstone digest (#1458)', async () => {
      const { erasureTombstoneKey } = require('../../../shared/lib/erasure-tombstone');
      const dupKey = 'dup-key';
      const digest = erasureTombstoneKey('https://kc.example#dup');
      const { db, query } = fakeCandidatesDb([
        { key: dupKey, issSub: 'https://kc.example#dup' },
        { key: 'other-key', issSub: 'https://kc.example#other' }
      ]);

      await createUserDeletionStore({ getDb: () => db }).removeDuplicatesByTombstone(digest, 'u1');

      // One candidates query + exactly one REMOVE (the digest match)
      expect(query).toHaveBeenCalledTimes(2);
      const [candidatesTemplate, removeTemplate] = query.mock.calls.map((call) => call[0]);
      // The candidate filter REQUIRES a non-null iss_sub: an erased document
      // (iss_sub absent) can never match — the #1458 mass-REMOVE hazard is
      // structurally impossible whatever the bound digest is
      expect(candidatesTemplate.query).toContain('u.iss_sub != null');
      expect(candidatesTemplate.query).toContain('u._key != ');
      expect(candidatesTemplate.query).toContain('RETURN { key: u._key, issSub: u.iss_sub }');
      expect(removeTemplate.query).toContain('REMOVE { _key: ');
      expect(Object.values(removeTemplate.bindVars)).toContain(dupKey);
    });

    it('removes nothing when no candidate digest matches', async () => {
      const { db, query } = fakeCandidatesDb([{ key: 'other-key', issSub: 'https://kc.example#other' }]);

      await createUserDeletionStore({ getDb: () => db }).removeDuplicatesByTombstone('digest', 'u1');

      expect(query).toHaveBeenCalledTimes(1); // candidates only
    });

    it('removes nothing on an empty candidate set', async () => {
      const { db, query } = fakeCandidatesDb([]);

      await createUserDeletionStore({ getDb: () => db }).removeDuplicatesByTombstone('digest', 'u1');

      expect(query).toHaveBeenCalledTimes(1);
    });
  });

  it('answers null when no document matches the soft delete', async () => {
    const { db } = fakeDb(undefined);
    await expect(createUserDeletionStore({ getDb: () => db }).markDeleted('missing', 'T')).resolves.toBeNull();
  });
});
