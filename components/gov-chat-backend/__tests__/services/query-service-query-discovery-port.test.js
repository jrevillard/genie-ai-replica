// The query-discovery seam: QueryService asks the injected connector for the
// reads, keeps its own policy (significant words, fallbacks, pagination shape,
// log-and-degrade on failure) and refuses a connector that does not implement
// the port.
jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });
jest.mock('arangojs', () => ({ aql: jest.fn() }));

function freshService() {
  return require('../../src/host/chat/query-service');
}

function fakeConnector(overrides = {}) {
  return {
    findSavedQueries: jest.fn().mockResolvedValue({ queries: [], totalCount: 0 }),
    findSimilarQueries: jest.fn().mockResolvedValue([]),
    findPopularQueries: jest.fn().mockResolvedValue([]),
    findRecentQueries: jest.fn().mockResolvedValue([]),
    findRecommendedTexts: jest.fn().mockResolvedValue([]),
    ...overrides
  };
}

describe('QueryService query-discovery port', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.unmock('../../src/adapters/arangodb/query-discovery');
  });

  it('init rejects a connector missing a port method', async () => {
    const partial = fakeConnector();
    delete partial.findPopularQueries;
    jest.doMock('../../src/adapters/arangodb/query-discovery', () => ({
      createQueryDiscovery: () => partial
    }));
    const service = require('../../src/host/chat/query-service');
    const { dbService } = require('../../shared-lib');
    // A db that can answer the collection open, so the port check is what fails.
    dbService.getConnection.mockResolvedValue({ collection: jest.fn(() => ({})) });
    await expect(service.init()).rejects.toThrow(TypeError);
    await expect(service.init()).rejects.toThrow(/query-discovery does not implement the port \(findPopularQueries\)/);
  });

  it('shapes the saved-query page from the connector answer', async () => {
    const service = freshService();
    const connector = fakeConnector({
      findSavedQueries: jest.fn().mockResolvedValue({ queries: [{ _key: 'q1' }], totalCount: 25 })
    });
    service.queryDiscovery = connector;

    const result = await service.getSavedQueries('u1', 10, 10);

    expect(connector.findSavedQueries).toHaveBeenCalledWith('u1', { limit: 10, offset: 10 });
    expect(result.pagination).toEqual({ total: 25, limit: 10, offset: 10, pages: 3, currentPage: 2 });
  });

  it('does not call the connector when the text has no significant word', async () => {
    const service = freshService();
    const connector = fakeConnector();
    service.queryDiscovery = connector;

    await expect(service.getSimilarQueries('the a of')).resolves.toEqual([]);
    expect(connector.findSimilarQueries).not.toHaveBeenCalled();
  });

  it('passes the significant words to the connector', async () => {
    const service = freshService();
    const connector = fakeConnector({ findSimilarQueries: jest.fn().mockResolvedValue([{ _key: 'q1' }]) });
    service.queryDiscovery = connector;

    await service.getSimilarQueries('Tax RATE please');

    expect(connector.findSimilarQueries).toHaveBeenCalledWith(['tax', 'rate', 'please'], 5);
  });

  it('degrades to an empty list when the popular read fails', async () => {
    const service = freshService();
    service.queryDiscovery = fakeConnector({
      findPopularQueries: jest.fn().mockRejectedValue(new Error('db down'))
    });

    await expect(service.getPopularQueries(5)).resolves.toEqual([]);
  });

  it('falls back to the popular texts when the user has no recent query', async () => {
    const service = freshService();
    const connector = fakeConnector({
      findRecentQueries: jest.fn().mockResolvedValue([]),
      findPopularQueries: jest.fn().mockResolvedValue([{ text: 'popular', count: 3 }])
    });
    service.queryDiscovery = connector;

    await expect(service.getQueryRecommendations('u1', 5)).resolves.toEqual(['popular']);
    expect(connector.findRecommendedTexts).not.toHaveBeenCalled();
  });

  it('tops up a short recommendation list with the popular texts', async () => {
    const service = freshService();
    const connector = fakeConnector({
      findRecentQueries: jest.fn().mockResolvedValue([{ categoryId: 'c1' }]),
      findRecommendedTexts: jest.fn().mockResolvedValue(['rec1']),
      findPopularQueries: jest.fn().mockResolvedValue([{ text: 'popular', count: 3 }])
    });
    service.queryDiscovery = connector;

    await expect(service.getQueryRecommendations('u1', 5)).resolves.toEqual(['rec1', 'popular']);
    expect(connector.findRecommendedTexts).toHaveBeenCalledWith({
      userId: 'u1',
      categories: ['c1'],
      services: [],
      limit: 5
    });
  });
});
