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

  it('saves by UPDATE ... IN users with the state as the field', async () => {
    const { db, query } = fakeDb([]);
    const store = createNaatProfileStore({ getDb: async () => db });
    const state = { profileVersion: 3, appliedGroups: ['g'] };
    await store.saveApplied('user-9', state);
    const [template] = query.mock.calls[0];
    expect(template.query).toContain('UPDATE');
    expect(template.query).toContain('IN users');
    expect(Object.values(template.bindVars)).toContain('user-9');
    expect(Object.values(template.bindVars)).toContain(state);
  });
});
