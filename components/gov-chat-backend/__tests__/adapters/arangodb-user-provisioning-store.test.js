// Unit test of the arangodb user-provisioning-store adapter with a fake db: it
// pins the legacy lookup, the adoption write (no undefined bind) and the
// create-or-update result mapping.
const { createUserProvisioningStore } = require('../../src/adapters/arangodb/user-provisioning-store');

function fakeDb(row) {
  const cursor = { next: jest.fn().mockResolvedValue(row) };
  const query = jest.fn().mockResolvedValue(cursor);
  return { db: { query }, query };
}

describe('adapters/arangodb user-provisioning-store', () => {
  it('finds the pre-identity record by email', async () => {
    const doc = { _key: 'legacy', email: 'old@test.com', iss_sub: null };
    const { db, query } = fakeDb(doc);

    await expect(createUserProvisioningStore({ getDb: () => db }).findLegacyUserByEmail('old@test.com')).resolves.toBe(
      doc
    );

    const [template] = query.mock.calls[0];
    expect(template.query).toContain('u.email == ');
    expect(template.query).toContain('u.iss_sub == null');
    expect(Object.values(template.bindVars)).toContain('old@test.com');
  });

  it('answers null when no pre-identity record matches', async () => {
    const { db } = fakeDb(undefined);
    await expect(
      createUserProvisioningStore({ getDb: () => db }).findLegacyUserByEmail('x@test.com')
    ).resolves.toBeNull();
  });

  it('adopts the record into the identity, binding no undefined', async () => {
    const { db, query } = fakeDb(undefined);

    await createUserProvisioningStore({ getDb: () => db }).adoptLegacyUser('legacy', {
      issSub: 'iss#sub',
      issuer: 'https://keycloak',
      subject: 'sub-1',
      name: null,
      emailVerified: false,
      roles: ['user'],
      at: 'T'
    });

    const [template] = query.mock.calls[0];
    expect(template.query).toContain('FILTER u._key == ');
    expect(template.query).toContain('UPDATE u WITH {');
    expect(template.query).toContain('active: true');
    expect(template.query).toContain('deleted: false');
    const binds = Object.values(template.bindVars);
    expect(binds).toEqual(expect.arrayContaining(['legacy', 'iss#sub', 'https://keycloak', 'sub-1', 'T']));
    for (const bind of binds) {
      expect(bind).not.toBeUndefined();
    }
  });

  it('maps a fresh INSERT to created: true', async () => {
    const stored = { _key: 'u1', iss_sub: 'iss#sub' };
<<<<<<< HEAD
    const { db, query } = fakeDb({ new: stored });

    await expect(
      createUserProvisioningStore({ getDb: () => db }).saveProvisionedUser(null, { iss_sub: 'iss#sub' }, {})
    ).resolves.toEqual({ user: stored, created: true });

    const [template] = query.mock.calls[0];
    // No target identity: the write is a plain INSERT (#2679 keys the
    // UPDATE on the document the caller already read).
    expect(template.query).toContain('INSERT ');
    expect(template.query).not.toContain('UPDATE ');
    // The document is bound whole, so the identity rides inside it.
    expect(Object.values(template.bindVars)).toContainEqual({ iss_sub: 'iss#sub' });
=======
    const { db, query } = fakeDb({ new: stored, old: null });

    await expect(
      createUserProvisioningStore({ getDb: () => db }).saveProvisionedUser('iss#sub', { iss_sub: 'iss#sub' }, {})
    ).resolves.toEqual({ user: stored, created: true });

    const [template] = query.mock.calls[0];
    expect(template.query).toContain('UPSERT { iss_sub: ');
    expect(template.query).toContain('INSERT ');
    expect(template.query).toContain('UPDATE ');
    expect(Object.values(template.bindVars)).toContain('iss#sub');
>>>>>>> origin/main
  });

  it('maps an UPDATE of an existing document to created: false', async () => {
    const stored = { _key: 'u1', iss_sub: 'iss#sub' };
<<<<<<< HEAD
    const { db, query } = fakeDb({ new: stored, old: { _key: 'u1' } });

    await expect(
      createUserProvisioningStore({ getDb: () => db }).saveProvisionedUser({ _key: 'u1' }, {}, { updatedAt: 'T' })
    ).resolves.toEqual({ user: stored, created: false });

    const [template] = query.mock.calls[0];
    expect(template.query).toContain('UPDATE { _key: ');
    expect(Object.values(template.bindVars)).toContain('u1');
=======
    const { db } = fakeDb({ new: stored, old: { _key: 'u1' } });

    await expect(
      createUserProvisioningStore({ getDb: () => db }).saveProvisionedUser('iss#sub', {}, { updatedAt: 'T' })
    ).resolves.toEqual({ user: stored, created: false });
>>>>>>> origin/main
  });

  it('answers null when the write returns no document', async () => {
    const { db } = fakeDb(undefined);
    await expect(
<<<<<<< HEAD
      createUserProvisioningStore({ getDb: () => db }).saveProvisionedUser({ _key: 'u1' }, {}, {})
=======
      createUserProvisioningStore({ getDb: () => db }).saveProvisionedUser('iss#sub', {}, {})
>>>>>>> origin/main
    ).resolves.toBeNull();
  });
});
