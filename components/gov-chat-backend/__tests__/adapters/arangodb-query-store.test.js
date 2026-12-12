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
  const db = { collection: jest.fn().mockReturnValue(collection), query: jest.fn() };
  return { db, collection };
}

function cursor(results) {
  return {
    all: jest.fn().mockResolvedValue(results),
    next: jest.fn().mockResolvedValue(results.length > 0 ? results[0] : null)
  };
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

  it('pages the Inspector read and counts the same filter', async () => {
    const { db } = fakeDb();
    const rows = [{ _key: 'q1', metadata: {}, context: {} }];
    db.query.mockResolvedValueOnce(cursor(rows)).mockResolvedValueOnce(cursor([7]));

    const store = createQueryStore({ getDb: () => db });
    await expect(
      store.searchInspectorQueries({ userId: 'u1', minConfidence: 0.5 }, { limit: 10, offset: 20 })
    ).resolves.toEqual({ queries: rows, totalCount: 7 });

    expect(db.query).toHaveBeenCalledTimes(2);
    const dataAql = db.query.mock.calls[0][0];
    expect(dataAql.query).toContain('FOR q IN queries');
    expect(dataAql.query).toContain('q.isAnswered == true');
    expect(dataAql.query).toContain('SORT q.timestamp DESC');
    expect(dataAql.query).toContain('metadata: q.metadata');
    expect(Object.values(dataAql.bindVars)).toEqual(expect.arrayContaining(['u1', 0.5, 20, 10]));
    // The count reuses the same filter clause.
    expect(db.query.mock.calls[1][0].query).toContain('COLLECT WITH COUNT INTO total');
  });

  it('filters only on the answered rule when the criteria are unset', async () => {
    const { db } = fakeDb();
    db.query.mockResolvedValueOnce(cursor([])).mockResolvedValueOnce(cursor([0]));

    await createQueryStore({ getDb: () => db }).searchInspectorQueries({}, { limit: 50, offset: 0 });

    const dataAql = db.query.mock.calls[0][0];
    expect(dataAql.query).toContain('q.isAnswered == true');
    expect(dataAql.query).not.toContain('q.userId ==');
    expect(dataAql.query).not.toContain('confidence_score');
  });

  it("reads one query's owner display fields", async () => {
    const { db } = fakeDb();
    const owner = { fullName: 'Jane Doe', email: 'jane@example.com' };
    db.query.mockResolvedValueOnce(cursor([owner]));

    await expect(createQueryStore({ getDb: () => db }).findQueryOwner('u1')).resolves.toEqual(owner);
    expect(db.query.mock.calls[0][0].query).toContain('FOR u IN users');
  });

  it('answers null when the owner is unknown', async () => {
    const { db } = fakeDb();
    db.query.mockResolvedValueOnce(cursor([]));

    await expect(createQueryStore({ getDb: () => db }).findQueryOwner('missing')).resolves.toBeNull();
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
