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

  it('erases the document: identity nulls, section nulls and the kept tombstone', async () => {
    const { db, query } = fakeDb(undefined);
    const sectionNulls = { healthMedical: null, emailVerified: null };

    await createUserDeletionStore({ getDb: () => db }).eraseUser('u1', 'digest', sectionNulls);

    const [template] = query.mock.calls[0];
    expect(template.query).toContain('FILTER u._key == ');
    expect(template.query).toContain('UPDATE u WITH MERGE({');
    expect(template.query).toContain('deleted: true');
    expect(template.query).toContain('erased_key: ');
    expect(template.query).toContain('? u.erased_key');
    expect(template.query).toContain('iss_sub: null');
    expect(Object.values(template.bindVars)).toEqual(expect.arrayContaining(['u1', 'digest', sectionNulls]));
  });

  it('removes the racing duplicates by iss_sub, keeping the erased key', async () => {
    const { db, query } = fakeDb(undefined);

    await createUserDeletionStore({ getDb: () => db }).removeDuplicatesByIssSub('iss#sub', 'u1');

    const [template] = query.mock.calls[0];
    expect(template.query).toContain('FILTER u.iss_sub == ');
    expect(template.query).toContain('u._key != ');
    expect(template.query).toContain('REMOVE u IN users');
    expect(Object.values(template.bindVars)).toEqual(expect.arrayContaining(['iss#sub', 'u1']));
  });

  it('answers null when no document matches the soft delete', async () => {
    const { db } = fakeDb(undefined);
    await expect(createUserDeletionStore({ getDb: () => db }).markDeleted('missing', 'T')).resolves.toBeNull();
  });
});
