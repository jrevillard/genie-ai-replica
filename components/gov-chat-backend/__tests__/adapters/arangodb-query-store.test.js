// Unit test of the arangodb query-store adapter with a fake db: it pins the
// collection it addresses, the returnNew write and the document shapes the
// service consumes.
const { createQueryStore } = require('../../src/adapters/arangodb/query-store');

function fakeDb() {
  const collection = {
    save: jest.fn(),
    update: jest.fn(),
    document: jest.fn(),
    remove: jest.fn()
  };
  const db = { collection: jest.fn().mockReturnValue(collection) };
  return { db, collection };
}

describe('adapters/arangodb query-store', () => {
  it('saves a query document and answers it as stored', async () => {
    const { db, collection } = fakeDb();
    const saved = { _key: 'q1', _id: 'queries/q1', text: 'hello' };
    collection.save.mockResolvedValue(saved);

    await expect(createQueryStore({ getDb: () => db }).saveQuery({ text: 'hello' })).resolves.toBe(saved);

    expect(db.collection).toHaveBeenCalledWith('queries');
    expect(collection.save).toHaveBeenCalledWith({ text: 'hello' });
  });

  it('updates with returnNew and answers the UPDATED document', async () => {
    const { db, collection } = fakeDb();
    collection.update.mockResolvedValue({ new: { _key: 'q1', isAnswered: true }, old: { _key: 'q1' } });

    const store = createQueryStore({ getDb: () => db });
    await expect(store.updateQuery('q1', { isAnswered: true })).resolves.toEqual({ _key: 'q1', isAnswered: true });

    expect(collection.update).toHaveBeenCalledWith('q1', { isAnswered: true }, { returnNew: true });
  });

  it('reads one query document by id', async () => {
    const { db, collection } = fakeDb();
    collection.document.mockResolvedValue({ _key: 'q1', text: 'hello' });

    await expect(createQueryStore({ getDb: () => db }).findQuery('q1')).resolves.toEqual({ _key: 'q1', text: 'hello' });
    expect(collection.document).toHaveBeenCalledWith('q1');
  });

  it('removes a query document by id', async () => {
    const { db, collection } = fakeDb();
    collection.remove.mockResolvedValue({ _key: 'q1' });

    await expect(createQueryStore({ getDb: () => db }).removeQuery('q1')).resolves.toEqual({ _key: 'q1' });
    expect(collection.remove).toHaveBeenCalledWith('q1');
  });

  it('grades a missing document as the domain 404, keeping the driver error', async () => {
    const { db, collection } = fakeDb();
    const error = Object.assign(new Error('document not found'), { name: 'ArangoError', errorNum: 1202 });
    collection.document.mockRejectedValue(error);

    await expect(createQueryStore({ getDb: () => db }).findQuery('missing')).rejects.toMatchObject({
      statusCode: 404,
      cause: error
    });
  });
});
