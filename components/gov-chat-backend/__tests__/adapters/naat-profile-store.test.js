// The ArangoDB naat-profile-store adapter: the last-applied state rides the
// user document's dedicated muslimPreferences field (NOT customSettings).
const { createNaatProfileStore } = require('../../src/adapters/arangodb/naat-profile-store');

function fakeDb(rows) {
  const cursor = { all: jest.fn().mockResolvedValue(rows), next: jest.fn().mockResolvedValue(rows[0]) };
  const query = jest.fn().mockResolvedValue(cursor);
  return { db: { query }, query };
}

describe('adapters/arangodb naat-profile-store', () => {
  it('reads the last-applied state from the muslimPreferences field', async () => {
    const state = { profile: { sect: 'sunni' }, profileVersion: 2, appliedGroups: ['naat-sect-sunni'] };
    const { db, query } = fakeDb([state]);
    const store = createNaatProfileStore({ getDb: async () => db });
    expect(await store.getApplied('user-1')).toBe(state);
    const [template] = query.mock.calls[0];
    expect(template.query).toContain('u._key ==');
    expect(template.query).toContain('u.muslimPreferences');
    expect(Object.values(template.bindVars)).toContain('user-1');
  });

  it('answers null when nothing was applied yet', async () => {
    const { db } = fakeDb([undefined]);
    const store = createNaatProfileStore({ getDb: async () => db });
    await expect(store.getApplied('user-1')).resolves.toBeNull();
  });

  it('answers null when the field exists but was never versioned', async () => {
    const { db } = fakeDb([{ profile: {} }]);
    const store = createNaatProfileStore({ getDb: async () => db });
    await expect(store.getApplied('user-1')).resolves.toBeNull();
  });

  it('saves by version-CAS UPDATE ... IN users with the state as the field', async () => {
    // RETURN NEW.muslimPreferences yields one row when the guard passed —
    // the write happened.
    const { db, query } = fakeDb([{ profileVersion: 3 }]);
    const store = createNaatProfileStore({ getDb: async () => db });
    const state = { profileVersion: 3, appliedGroups: ['g'] };
    await store.saveApplied('user-9', state);
    const [template] = query.mock.calls[0];
    expect(template.query).toContain('UPDATE');
    expect(template.query).toContain('IN users');
    expect(template.query).toContain('FILTER');
    expect(Object.values(template.bindVars)).toContain('user-9');
    expect(Object.values(template.bindVars)).toContain(state);
  });

  it('throws VersionConflictError when the guard filtered the write out', async () => {
    const { db } = fakeDb([]); // empty RETURN = guard lost = nothing written
    const store = createNaatProfileStore({ getDb: async () => db });
    await expect(store.saveApplied('user-9', { profileVersion: 2 })).rejects.toMatchObject({
      name: 'VersionConflictError'
    });
  });

  it('maps Arango 1202 (missing users document) to UserMissingError', async () => {
    const err = new Error('document not found');
    err.errorNum = 1202;
    err.isArangoError = true;
    const db = {
      query: jest.fn().mockRejectedValue(err)
    };
    const store = createNaatProfileStore({ getDb: async () => db });
    await expect(store.saveApplied('ghost-user', { profileVersion: 1 })).rejects.toMatchObject({
      name: 'UserMissingError',
      genieSub: 'ghost-user'
    });
  });
});
