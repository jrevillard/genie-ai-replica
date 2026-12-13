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

function cursor(rows) {
  return { all: jest.fn().mockResolvedValue(rows), next: jest.fn().mockResolvedValue(rows[0] ?? null) };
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

  it('treats an id naming another collection as a miss on the write paths', async () => {
    const { db, collection } = fakeDb();
    const store = createQueryStore({ getDb: () => db });

    await expect(store.updateQuery('messages/q1', { isAnswered: true })).rejects.toMatchObject({ statusCode: 404 });
    await expect(store.removeQuery('sessions/q1')).rejects.toMatchObject({ statusCode: 404 });
    expect(collection.update).not.toHaveBeenCalled();
    expect(collection.remove).not.toHaveBeenCalled();
  });

  it('grades a missing document on remove as the domain 404', async () => {
    const { db, collection } = fakeDb();
    const error = Object.assign(new Error('document not found'), { name: 'ArangoError', errorNum: 1202 });
    collection.remove.mockRejectedValue(error);

    await expect(createQueryStore({ getDb: () => db }).removeQuery('missing')).rejects.toMatchObject({
      statusCode: 404,
      cause: error
    });
  });

  it('pages and counts the queries matching every criterion', async () => {
    const { db } = fakeDb();
    const rows = [{ _key: 'q1' }];
    db.query.mockResolvedValueOnce(cursor(rows)).mockResolvedValueOnce(cursor([4]));

    const result = await createQueryStore({ getDb: () => db }).searchQueries(
      { userId: 'u1', text: 'tax', isAnswered: true, hasFeedback: false, tags: ['a'] },
      { limit: 5, offset: 10 }
    );

    expect(result).toEqual({ queries: rows, totalCount: 4 });
    expect(db.query).toHaveBeenCalledTimes(2);
    const [page, count] = db.query.mock.calls.map(([template]) => template);
    expect(page.query).toContain('FOR q IN queries');
    expect(page.query).toContain('q.userId == @value');
    expect(page.query).toContain('q.userFeedback == null');
    expect(page.query).toContain(' AND ');
    // LIMIT is (offset, limit): pinned by position, the classic swap.
    expect(Object.values(page.bindVars).slice(-2)).toEqual([10, 5]);
    expect(Object.values(page.bindVars)).toEqual(expect.arrayContaining(['u1', 'tax', true, ['a']]));
    expect(count.query).toContain('COLLECT WITH COUNT INTO total');
    // The count carries the SAME filter as the page: a divergence is phantom pages.
    expect(count.query).toContain('q.userId == @value');
    expect(count.query).toContain('q.userFeedback == null');
    expect(Object.values(count.bindVars)).toEqual(Object.values(page.bindVars).slice(0, -2));
  });

  it('searches with no criterion: no FILTER clause, zero total on an empty count', async () => {
    const { db } = fakeDb();
    db.query.mockResolvedValueOnce(cursor([])).mockResolvedValueOnce(cursor([]));

    await expect(createQueryStore({ getDb: () => db }).searchQueries({}, { limit: 10, offset: 0 })).resolves.toEqual({
      queries: [],
      totalCount: 0
    });
    expect(db.query.mock.calls[0][0].query).not.toContain('FILTER');
  });

  it('pages the answered queries and projects the Inspector read model', async () => {
    const { db } = fakeDb();
    const rows = [{ _key: 'q1', text: 't' }];
    db.query.mockResolvedValueOnce(cursor(rows)).mockResolvedValueOnce(cursor([9]));

    const result = await createQueryStore({ getDb: () => db }).findInspectorQueries(
      {
        userId: 'u1',
        startDate: '2025-01-01T00:00:00.000Z',
        minConfidence: 0.5,
        searchText: 'tax'
      },
      { limit: 20, offset: 0 }
    );

    expect(result).toEqual({ queries: rows, totalCount: 9 });
    const [page, count] = db.query.mock.calls.map(([template]) => template);
    expect(page.query).toContain('q.isAnswered == true');
    expect(page.query).toContain('q.metadata.confidence_score >= @value');
    expect(page.query).toMatch(/metadata:\s*q\.metadata/);
    expect(page.query).toMatch(/context:\s*q\.context/);
    expect(count.query).toContain('COLLECT WITH COUNT INTO total');
    expect(count.query).toContain('q.isAnswered == true');
    // Same filter and binds as the page, minus the LIMIT pair.
    expect(count.query).toContain('q.userId == @value');
    expect(count.query).toMatch(/confidence_score >= @value/);
    expect(Object.values(count.bindVars)).toEqual(Object.values(page.bindVars).slice(0, -2));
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

  it('grades a missing document on update as the domain 404 too', async () => {
    const { db, collection } = fakeDb();
    const error = Object.assign(new Error('document not found'), { name: 'ArangoError', errorNum: 1202 });
    collection.update.mockRejectedValue(error);

    await expect(
      createQueryStore({ getDb: () => db }).updateQuery('missing', { isAnswered: true })
    ).rejects.toMatchObject({ statusCode: 404, cause: error });
  });

  it('rethrows a real fault from update unchanged', async () => {
    const { db, collection } = fakeDb();
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    collection.update.mockRejectedValue(refused);

    await expect(createQueryStore({ getDb: () => db }).updateQuery('q1', {})).rejects.toBe(refused);
  });
});
