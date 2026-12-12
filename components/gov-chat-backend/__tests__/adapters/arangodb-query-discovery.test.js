// Unit test of the query-discovery adapter: it owns the AQL and the `queries`
// collection, so each read is asserted on the statement it emits (collection,
// filters, bind vars) and on the rows it returns.
const { createQueryDiscovery } = require('../../src/adapters/arangodb/query-discovery');

function cursor(rows) {
  return { all: jest.fn().mockResolvedValue(rows) };
}

function fakeDb() {
  return { query: jest.fn() };
}

describe('adapters/arangodb query-discovery', () => {
  it('pages saved queries and counts them with the same filter, in parallel', async () => {
    const db = fakeDb();
    const rows = [{ _key: 'q1' }, { _key: 'q2' }];
    db.query.mockResolvedValueOnce(cursor(rows)).mockResolvedValueOnce(cursor([7]));

    const result = await createQueryDiscovery({ getDb: () => db }).findSavedQueries('u1', {
      limit: 2,
      offset: 4
    });

    expect(result).toEqual({ queries: rows, totalCount: 7 });
    expect(db.query).toHaveBeenCalledTimes(2);
    const [page, count] = db.query.mock.calls.map(([template]) => template);
    expect(page.query).toContain('IN queries');
    expect(page.query).toContain('FILTER q.userId == @value');
    expect(page.query).toContain('FILTER q.metadata.isSaved == true');
    // LIMIT is (offset, limit): pinned by position, the classic swap.
    expect(Object.values(page.bindVars).slice(-2)).toEqual([4, 2]);
    expect(count.query).toContain('COLLECT WITH COUNT INTO total');
    // The total is the user's saved queries, not the whole collection.
    expect(count.query).toContain('FILTER q.userId == @value');
    expect(count.query).toContain('FILTER q.metadata.isSaved == true');
    expect(Object.values(count.bindVars)).toEqual(expect.arrayContaining(['u1']));
  });

  it('answers a zero total when the count returns no row', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce(cursor([])).mockResolvedValueOnce(cursor([]));

    await expect(
      createQueryDiscovery({ getDb: () => db }).findSavedQueries('u1', { limit: 10, offset: 0 })
    ).resolves.toEqual({ queries: [], totalCount: 0 });
  });

  it('scores similar queries over the words it is given', async () => {
    const db = fakeDb();
    const rows = [{ _key: 'q1' }];
    db.query.mockResolvedValueOnce(cursor(rows));

    await expect(createQueryDiscovery({ getDb: () => db }).findSimilarQueries(['tax', 'rate'], 5)).resolves.toBe(rows);
    // The words reach the AQL as the caller wrote them; escaping happens once,
    // in the adapter (a wildcard left raw would match far too much).
    expect(Object.values(db.query.mock.calls[0][0].bindVars)).toEqual(expect.arrayContaining([['tax', 'rate']]));
    // A word reaches the AQL as the caller wrote it; the adapter escapes it
    // exactly once (a wildcard there would match far too much).
    const [pin] = db.query.mock.calls[0];
    expect(Object.values(pin.bindVars)).toEqual(expect.arrayContaining([['tax', 'rate']]));
    const [template] = db.query.mock.calls[0];
    expect(template.query).toContain('IN queries');
    expect(template.query).toContain('FOR word IN @value');
    expect(template.query).toContain('FILTER LENGTH(score) > 0');
    expect(Object.values(template.bindVars)).toEqual(expect.arrayContaining([['tax', 'rate'], 5]));
  });

  it('groups popular queries by text with a count', async () => {
    const db = fakeDb();
    const rows = [{ text: 'tax', count: 3 }];
    db.query.mockResolvedValueOnce(cursor(rows));

    await expect(createQueryDiscovery({ getDb: () => db }).findPopularQueries(5)).resolves.toBe(rows);
    const [template] = db.query.mock.calls[0];
    expect(template.query).toContain('COLLECT text = q.text WITH COUNT INTO count');
    expect(Object.values(template.bindVars)).toEqual(expect.arrayContaining([5]));
  });

  it('reads a user recent queries newest first', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce(cursor([{ _key: 'q1' }]));

    await createQueryDiscovery({ getDb: () => db }).findRecentQueries('u1', 10);
    const [template] = db.query.mock.calls[0];
    expect(template.query).toContain('FILTER q.userId == @value');
    expect(template.query).toContain('SORT q.timestamp DESC');
    expect(Object.values(template.bindVars)).toEqual(expect.arrayContaining(['u1', 10]));
  });

  it('recommends texts from other users sharing a category or a service', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce(cursor(['other text']));

    await expect(
      createQueryDiscovery({ getDb: () => db }).findRecommendedTexts({
        userId: 'u1',
        categories: ['c1'],
        services: ['s1'],
        limit: 3
      })
    ).resolves.toEqual(['other text']);

    const [template] = db.query.mock.calls[0];
    expect(template.query).toContain('FILTER q.userId != @value');
    expect(template.query).toContain('FILTER q.categoryId IN @value');
    expect(template.query).toContain('FILTER q.serviceId IN @value');
    expect(Object.values(template.bindVars)).toEqual(expect.arrayContaining(['u1', ['c1'], ['s1'], 3, 6]));
  });
});
