// Unit test of the arangodb database-maintenance adapter with a fake db: it
// pins the AQL actually addressed to the database (rendered by the real
// arangojs tag) for the connection probe and the collection dump.
const { createDatabaseMaintenance } = require('../../src/adapters/arangodb/database-maintenance');

function fakeDb() {
  const query = jest.fn().mockResolvedValue({});
  return { query };
}

describe('adapters/arangodb database-maintenance', () => {
  it('probes the connection with one trivial read', async () => {
    const db = fakeDb();
    const maintenance = createDatabaseMaintenance({ getDb: () => db });

    await maintenance.probeConnection();

    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][0].query).toContain('RETURN 1');
  });

  it('streams a collection by its literal name, never a bind value', async () => {
    const db = fakeDb();
    const cursor = { [Symbol.asyncIterator]: jest.fn() };
    db.query.mockResolvedValueOnce(cursor);
    const maintenance = createDatabaseMaintenance({ getDb: () => db });

    await expect(maintenance.streamCollectionDocuments('users')).resolves.toBe(cursor);

    const [rendered] = db.query.mock.calls[0];
    expect(rendered.query).toContain('FOR doc IN users RETURN doc');
    expect(rendered.bindVars).toEqual({});
  });

  it('resolves the db handle at call time, not at construction', async () => {
    let db = null;
    const maintenance = createDatabaseMaintenance({ getDb: () => db });
    db = fakeDb();

    await maintenance.probeConnection();

    expect(db.query).toHaveBeenCalledTimes(1);
  });
});
