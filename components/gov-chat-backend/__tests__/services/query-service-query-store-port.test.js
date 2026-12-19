// The query-store seam: QueryService persists and reads query documents
// through the injected connector, keeps its own policy (what to write, the
// error grading and logging) and refuses a connector that does not implement
// the port.
jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });
jest.mock('arangojs', () => ({ aql: jest.fn() }));

function freshService() {
  return require('../../src/host/chat/query-service');
}

// The port's methods, spelled out rather than read from the production
// export: the fake is the test's own statement of the contract, so a method
// dropped from the port cannot silently disappear from the fake too.
function fakeStore(overrides = {}) {
  const ok = () => jest.fn().mockResolvedValue({ _key: 'q1' });
  return {
    saveQuery: ok(),
    updateQuery: ok(),
    findQuery: ok(),
    removeQuery: ok(),
    searchQueries: ok(),
    findInspectorQueries: ok(),
    ...overrides
  };
}

describe('QueryService query-store port', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.unmock('../../src/adapters/arangodb/query-store');
  });

  it('setQueryStore rejects a connector missing a port method', () => {
    const service = require('../../src/host/chat/query-service');
<<<<<<< HEAD
    expect(() =>
      service.setQueryStore({
        saveQuery: jest.fn(),
        updateQuery: jest.fn(),
        findQuery: jest.fn(),
        findOwnedQuery: jest.fn()
      })
    ).toThrow(/query-store does not implement the port \(removeQuery\)/);
=======
    expect(() => service.setQueryStore({ saveQuery: jest.fn(), updateQuery: jest.fn(), findQuery: jest.fn() })).toThrow(
      /query-store does not implement the port \(removeQuery\)/
    );
>>>>>>> origin/main
  });

  it('reads a query through the connector', async () => {
    const service = freshService();
<<<<<<< HEAD
    const store = fakeStore({ findOwnedQuery: jest.fn().mockResolvedValue({ _key: 'q1', text: 'hi' }) });
    service.queryStore = store;

    await expect(service.getOwnedQuery('q1', 'u1')).resolves.toEqual({ _key: 'q1', text: 'hi' });
    expect(store.findOwnedQuery).toHaveBeenCalledWith('q1', 'u1');
=======
    const store = fakeStore({ findQuery: jest.fn().mockResolvedValue({ _key: 'q1', text: 'hi' }) });
    service.queryStore = store;

    await expect(service.getQuery('q1')).resolves.toEqual({ _key: 'q1', text: 'hi' });
    expect(store.findQuery).toHaveBeenCalledWith('q1');
>>>>>>> origin/main
  });

  it('persists feedback through the connector and returns its updated document', async () => {
    const service = freshService();
    const updated = { _key: 'q1', userFeedback: { rating: 5 } };
    const store = fakeStore({ updateQuery: jest.fn().mockResolvedValue(updated) });
    service.queryStore = store;

    await expect(service.addFeedback('q1', { rating: 5 })).resolves.toBe(updated);
    expect(store.updateQuery).toHaveBeenCalledWith('q1', {
      userFeedback: expect.objectContaining({ rating: 5, comment: '' })
    });
  });

  it('deletes the edges then the document through the connector', async () => {
    const service = freshService();
    const store = fakeStore();
    service.queryStore = store;
    // The edge upkeep is the query-edges port's (its own suite pins it).
    service.queryEdges = { removeQueryEdges: jest.fn().mockResolvedValue(undefined) };

    await expect(service.deleteQuery('q1')).resolves.toEqual({ _key: 'q1' });
    expect(service.queryEdges.removeQueryEdges).toHaveBeenCalledWith('q1');
    expect(store.removeQuery).toHaveBeenCalledWith('q1');
  });

  it('searches queries through the connector', async () => {
    const service = freshService();
    const store = fakeStore({ searchQueries: jest.fn().mockResolvedValue({ queries: [], totalCount: 0 }) });
    service.queryStore = store;

    await expect(service.searchQueries({ userId: 'u1' }, 5, 0)).resolves.toEqual({
      queries: [],
      pagination: expect.any(Object)
    });
    expect(store.searchQueries).toHaveBeenCalledWith({ userId: 'u1' }, { limit: 5, offset: 0 });
  });

  it('reads the Inspector page through the connector with the normalized criteria', async () => {
    const service = freshService();
    const store = fakeStore({ findInspectorQueries: jest.fn().mockResolvedValue({ queries: [], totalCount: 0 }) });
    service.queryStore = store;

    await service.getQueriesForInspector({ userId: 'u1', minConfidence: '0.5', startDate: '2025-01-01' });

    expect(store.findInspectorQueries).toHaveBeenCalledWith(
      { userId: 'u1', startDate: new Date('2025-01-01').toISOString(), minConfidence: 0.5 },
      { limit: 50, offset: 0 }
    );
  });

  it('keeps the invalid-id policy before touching the connector', async () => {
    const service = freshService();
    const store = fakeStore();
    service.queryStore = store;

    await expect(service.markQueryAsAnswered('', 100)).rejects.toThrow('Invalid query ID provided');
    expect(store.updateQuery).not.toHaveBeenCalled();
  });

  it('lets the connector-graded 404 through to the route unchanged', async () => {
    const service = freshService();
    // The query-store connector owns the driver-to-domain grading; the
    // service must not swallow or re-wrap the typed 404 the route needs.
    const absence = Object.assign(new Error('Query q1 not found'), { statusCode: 404 });
    service.queryStore = fakeStore({ updateQuery: jest.fn().mockRejectedValue(absence) });

    await expect(service.markQueryAsAnswered('q1', 100)).rejects.toBe(absence);
  });
});
