// The query-edges seam: QueryService loads the sticky set, maintains the
// category edge and removes a query's edges through the injected connector,
// keeps its own policy (swallow-and-log the edge failures) and refuses a
// connector that does not implement the port.
jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

function freshService() {
  return require('../../services/query-service');
}

function fakeEdges(overrides = {}) {
  return {
    findStickyGraphs: jest.fn().mockResolvedValue([]),
    upsertCategoryEdge: jest.fn().mockResolvedValue({ created: true }),
    removeQueryEdges: jest.fn().mockResolvedValue(undefined),
    ...overrides
  };
}

describe('QueryService query-edges port', () => {
  beforeEach(() => {
    jest.resetModules();
    // doMock registrations outlive resetModules: undo the constructor test's.
    jest.unmock('../../src/adapters/arangodb/query-edges');
    jest.unmock('../../src/adapters/arangodb/conversation-store');
  });

  it('init rejects a connector missing a port method', async () => {
    jest.doMock('../../src/adapters/arangodb/query-edges', () => ({
      createQueryEdges: () => ({ findStickyGraphs: jest.fn() })
    }));
    const service = require('../../services/query-service');
    const { dbService } = require('../../shared-lib');
    dbService.getConnection.mockResolvedValue({});
    await expect(service.init()).rejects.toThrow(/does not implement the query-edges port \(upsertCategoryEdge\)/);
  });

  it('loads the sticky set through the connector', async () => {
    const service = freshService();
    const edges = fakeEdges({ findStickyGraphs: jest.fn().mockResolvedValue(['OKF_a']) });
    service.queryEdges = edges;

    await expect(service._loadStickyGraphs('session-1', 'query-1')).resolves.toEqual(['OKF_a']);
    expect(edges.findStickyGraphs).toHaveBeenCalledWith('session-1');
  });

  it('deletes the edges through the connector, then the document', async () => {
    const service = freshService();
    const edges = fakeEdges();
    service.queryEdges = edges;
    service.queryStore = { removeQuery: jest.fn().mockResolvedValue({ _key: 'q1' }) };

    await expect(service.deleteQuery('q1')).resolves.toEqual({ _key: 'q1' });
    expect(edges.removeQueryEdges).toHaveBeenCalledWith('q1');
    expect(service.queryStore.removeQuery).toHaveBeenCalledWith('q1');
    // The order the name promises: the edges go before the document.
    expect(edges.removeQueryEdges.mock.invocationCallOrder[0]).toBeLessThan(
      service.queryStore.removeQuery.mock.invocationCallOrder[0]
    );
  });

  it('continues when the edge removal fails', async () => {
    const service = freshService();
    service.queryEdges = fakeEdges({ removeQueryEdges: jest.fn().mockRejectedValue(new Error('edge down')) });
    service.queryStore = { removeQuery: jest.fn().mockResolvedValue({ _key: 'q1' }) };

    await expect(service.deleteQuery('q1')).resolves.toEqual({ _key: 'q1' });
    const { logger } = require('../../shared-lib');
    expect(logger.error).toHaveBeenCalledWith(
      'QueryService.delete_edges_failed',
      expect.objectContaining({ queryId: 'q1' })
    );
  });

  it('upserts the category edge through the connector and logs which happened', async () => {
    const service = freshService();
    const edges = fakeEdges({ upsertCategoryEdge: jest.fn().mockResolvedValue({ created: false }) });
    service.queryEdges = edges;
    service.queryStore = { updateQuery: jest.fn().mockResolvedValue({ _key: 'q1' }) };

    await service.setQueryCategory('q1', 'cat-1');

    expect(edges.upsertCategoryEdge).toHaveBeenCalledWith('q1', 'cat-1');
    const { logger } = require('../../shared-lib');
    expect(logger.debug).toHaveBeenCalledWith('QueryService.updating_query_category_edge', { queryId: 'q1' });
  });

  it('logs the creation when the connector created the edge', async () => {
    const service = freshService();
    const edges = fakeEdges({ upsertCategoryEdge: jest.fn().mockResolvedValue({ created: true }) });
    service.queryEdges = edges;
    service.queryStore = { updateQuery: jest.fn().mockResolvedValue({ _key: 'q1' }) };

    await service.setQueryCategory('q1', 'cat-1');

    const { logger } = require('../../shared-lib');
    expect(logger.debug).toHaveBeenCalledWith('QueryService.creating_query_category_edge', { queryId: 'q1' });
  });

  it('continues when the category edge upsert fails', async () => {
    const service = freshService();
    service.queryEdges = fakeEdges({ upsertCategoryEdge: jest.fn().mockRejectedValue(new Error('edge down')) });
    const updated = { _key: 'q1', categoryId: 'cat-1' };
    service.queryStore = { updateQuery: jest.fn().mockResolvedValue(updated) };

    await expect(service.setQueryCategory('q1', 'cat-1')).resolves.toBe(updated);
  });

  it('links a query through the conversation the message belongs to', async () => {
    const service = freshService();
    service.conversationStore = {
      findMessageConversation: jest.fn().mockResolvedValue({ conversationId: 'conv-1' })
    };
    service.chatHistoryService = { linkQueryToConversation: jest.fn().mockResolvedValue({ _key: 'link-1' }) };

    await expect(service.linkQueryToMessage('q1', 'msg-1')).resolves.toEqual({ _key: 'link-1' });
    expect(service.chatHistoryService.linkQueryToConversation).toHaveBeenCalledWith('q1', 'conv-1', 'msg-1', {});
  });
});
