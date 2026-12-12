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

  it('answers null when no document matches the soft delete', async () => {
    const { db } = fakeDb(undefined);
    await expect(createUserDeletionStore({ getDb: () => db }).markDeleted('missing', 'T')).resolves.toBeNull();
  });
});
