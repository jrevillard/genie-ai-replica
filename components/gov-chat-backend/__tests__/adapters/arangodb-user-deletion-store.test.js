// Unit test of the arangodb user-deletion-store adapter with a fake db: it
// pins the tombstone filter (digest bound, not computed in AQL — the removal
// connector's SHA256 comparison is the contract's one sanctioned AQL site),
// the digest-targeted duplicate removal and the soft-delete write.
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
    it('removes by tombstone digest in ONE atomic statement (#1458)', async () => {
      const { db, query } = fakeDb(undefined);

      await createUserDeletionStore({ getDb: () => db }).removeDuplicatesByTombstone('digest', 'u1');

      const [template] = query.mock.calls[0];
      // The candidate filter REQUIRES a non-null iss_sub: an erased document
      // (iss_sub absent) can never match — the #1458 mass-REMOVE hazard is
      // structurally impossible whatever the bound digest is
      expect(template.query).toContain('u.iss_sub != null');
      expect(template.query).toContain('u._key != ');
      // Digest-targeted: the candidate's iss_sub must hash to the bound
      // tombstone digest, server-side (one statement — the digest comparison
      // and the REMOVE share the query's snapshot)
      expect(template.query).toContain('SHA256(u.iss_sub) == ');
      expect(template.query).toContain('REMOVE u IN users');
      expect(template.bindVars).toEqual({ value0: 'u1', value1: 'digest' });
    });
  });

  it('answers null when no document matches the soft delete', async () => {
    const { db } = fakeDb(undefined);
    await expect(createUserDeletionStore({ getDb: () => db }).markDeleted('missing', 'T')).resolves.toBeNull();
  });
});
