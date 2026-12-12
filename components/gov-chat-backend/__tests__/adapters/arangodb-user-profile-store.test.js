// Unit test of the arangodb user-profile-store adapter with a fake db: it pins
// the server-side KEEP+REPLACE contract and the typed 404 the service grades.
const { createUserProfileStore } = require('../../src/adapters/arangodb/user-profile-store');

function fakeDb(rows) {
  const query = jest.fn().mockResolvedValue({ all: jest.fn().mockResolvedValue(rows) });
  return { query };
}

describe('adapters/arangodb user-profile-store', () => {
  it('replaces the document with the preserved fields and answers their count', async () => {
    const db = fakeDb([4]);

    await expect(
      createUserProfileStore({ getDb: () => db }).resetProfileKeeping('u1', ['email', 'role'])
    ).resolves.toBe(4);

    const [template] = db.query.mock.calls[0];
    // The KEEP is server-side: the read and the write cannot be split. Asserted
    // on the static text, not on the driver's placeholder spelling.
    const text = template.query;
    expect(text).toContain('REPLACE u WITH MERGE(KEEP(u, ');
    expect(text).toContain('updatedAt: DATE_ISO8601(DATE_NOW())');
    expect(Object.values(template.bindVars)).toEqual(expect.arrayContaining(['u1', ['email', 'role']]));
  });

  it('answers the domain 404 when the user is gone', async () => {
    const store = createUserProfileStore({ getDb: () => fakeDb([]) });

    await expect(store.resetProfileKeeping('missing', [])).rejects.toMatchObject({ statusCode: 404 });
  });
});
