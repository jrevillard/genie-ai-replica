// Unit test of the arangodb query-edges adapter with a fake db: it pins the
// collections it addresses, the sticky read's shape and the upsert branch.
const { createQueryEdges } = require('../../src/adapters/arangodb/query-edges');

function fakeDb({ stickyRows = [], existingEdge = null } = {}) {
  const collection = { save: jest.fn(), update: jest.fn() };
  const query = jest.fn((template) => {
    const text = typeof template === 'string' ? template : template.query;
    let cursor;
    if (text.includes('okfRoutedGraphs')) {
      cursor = { all: jest.fn().mockResolvedValue(stickyRows) };
    } else if (text.includes('RETURN edge')) {
      cursor = { next: jest.fn().mockResolvedValue(existingEdge) };
    } else {
      cursor = { next: jest.fn().mockResolvedValue(null) };
    }
    return Promise.resolve(cursor);
  });
  return { db: { query, collection: jest.fn().mockReturnValue(collection) }, collection, query };
}

describe('adapters/arangodb query-edges', () => {
  it('reads the sticky set of the most recent routed query', async () => {
    const { db, query } = fakeDb({ stickyRows: [['OKF_agro_v1', 'OKF_health_v2']] });

    await expect(createQueryEdges({ getDb: () => db }).findStickyGraphs('session-1')).resolves.toEqual([
      'OKF_agro_v1',
      'OKF_health_v2'
    ]);

    // The MOST RECENT persisted set: dropping the sort glues a session to an old set.
    const [stickyQuery, stickyBinds] = query.mock.calls[0];
    expect(stickyQuery).toContain('FOR q IN queries');
    expect(stickyQuery).toContain('SORT q.timestamp DESC');
    expect(stickyQuery).toContain('LIMIT 1');
    expect(stickyBinds).toEqual({ sessionId: 'session-1', userId: null });

    const [text, bindVars] = query.mock.calls[0];
    // A literal collection name, not a bind value.
    expect(text).toContain('FOR q IN queries');
    expect(text).toContain('q.okfRoutedGraphs != null');
    // A client-supplied sessionId is not an identity: the user is bound too.
    expect(text).toContain('q.userId == @userId');
    expect(bindVars).toEqual({ sessionId: 'session-1', userId: null });
  });

  it('answers an empty set when no query carries one', async () => {
    const { db } = fakeDb({ stickyRows: [] });
    await expect(createQueryEdges({ getDb: () => db }).findStickyGraphs('session-1')).resolves.toEqual([]);
  });

  it('answers an empty set when the persisted value is not a list', async () => {
    const { db } = fakeDb({ stickyRows: [null] });
    await expect(createQueryEdges({ getDb: () => db }).findStickyGraphs('session-1')).resolves.toEqual([]);
  });

  it('creates the category edge when the query has none', async () => {
    const { db, collection } = fakeDb();

    await expect(createQueryEdges({ getDb: () => db }).upsertCategoryEdge('q1', 'cat-1')).resolves.toEqual({
      created: true
    });

    expect(collection.save).toHaveBeenCalledWith(
      expect.objectContaining({
        _from: 'queries/q1',
        _to: 'serviceCategories/cat-1',
        createdAt: expect.any(String)
      })
    );
    expect(collection.update).not.toHaveBeenCalled();
  });

  it('repoints the existing category edge instead of adding one', async () => {
    const { db, collection } = fakeDb({ existingEdge: { _key: 'edge-1' } });

    await expect(createQueryEdges({ getDb: () => db }).upsertCategoryEdge('q1', 'cat-2')).resolves.toEqual({
      created: false
    });

    expect(collection.update).toHaveBeenCalledWith(
      'edge-1',
      expect.objectContaining({ _to: 'serviceCategories/cat-2', updatedAt: expect.any(String) })
    );
    expect(collection.save).not.toHaveBeenCalled();
  });

  it('removes the session and category edges of the query', async () => {
    const { db, query } = fakeDb();

    await createQueryEdges({ getDb: () => db }).removeQueryEdges('q1');

    expect(query).toHaveBeenCalledTimes(2);
    const [sessionRemove, categoryRemove] = query.mock.calls.map(([template]) => template);
    expect(sessionRemove.query).toContain('REMOVE edge IN sessionQueries');
    expect(categoryRemove.query).toContain('REMOVE edge IN queryCategories');
    // The direction that makes each removal correct: a swap deletes nothing.
    expect(sessionRemove.query).toContain('FILTER edge._to');
    expect(categoryRemove.query).toContain('FILTER edge._from');
    expect(Object.values(sessionRemove.bindVars)).toEqual(['queries/q1']);
    expect(Object.values(categoryRemove.bindVars)).toEqual(['queries/q1']);
  });

  it('propagates a driver failure and stops before the second removal', async () => {
    const { db, query } = fakeDb();
    query.mockRejectedValueOnce(new Error('arango down'));

    await expect(createQueryEdges({ getDb: () => db }).removeQueryEdges('q1')).rejects.toThrow('arango down');
    expect(query).toHaveBeenCalledTimes(1);
  });
});
