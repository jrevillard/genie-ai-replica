// The query-edges seam: QueryService loads the sticky set, maintains the
// category edge and removes a query's edges through the injected connector,
// keeps its own policy (swallow-and-log the edge failures) and refuses a
// connector that does not implement the port.
jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

function freshService() {
  return require('../../src/host/chat/query-service');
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
    const service = require('../../src/host/chat/query-service');
    const { dbService } = require('../../shared-lib');
    dbService.getConnection.mockResolvedValue({});
    await expect(service.init()).rejects.toThrow(/query-edges does not implement the port \(upsertCategoryEdge\)/);
  });

  it('loads the sticky set through the connector', async () => {
    const service = freshService();
    const edges = fakeEdges({ findStickyGraphs: jest.fn().mockResolvedValue(['OKF_a']) });
    service.queryEdges = edges;

    await expect(service._loadStickyGraphs('session-1', 'query-1')).resolves.toEqual(['OKF_a']);
    expect(edges.findStickyGraphs).toHaveBeenCalledWith('session-1');
  });

  it('removes the document, then its edges', async () => {
    const service = freshService();
    const edges = fakeEdges();
    service.queryEdges = edges;
    service.queryStore = { removeQuery: jest.fn().mockResolvedValue({ _key: 'q1' }) };

    await expect(service.deleteQuery('q1')).resolves.toEqual({ _key: 'q1' });
    expect(edges.removeQueryEdges).toHaveBeenCalledWith('q1');
    expect(service.queryStore.removeQuery).toHaveBeenCalledWith('q1');
    // The document removal is the authority on existence: it runs first so a
    // missing or foreign id aborts before any edge is touched.
    expect(service.queryStore.removeQuery.mock.invocationCallOrder[0]).toBeLessThan(
      edges.removeQueryEdges.mock.invocationCallOrder[0]
    );
  });

  it('leaves the edges alone when the document removal rejects', async () => {
    const service = freshService();
    const edges = fakeEdges();
    service.queryEdges = edges;
    const missing = Object.assign(new Error('Query q1 not found'), { statusCode: 404 });
    service.queryStore = { removeQuery: jest.fn().mockRejectedValue(missing) };

    await expect(service.deleteQuery('q1')).rejects.toBe(missing);
    expect(edges.removeQueryEdges).not.toHaveBeenCalled();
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

  it.each([
    [{ created: true }, 'QueryService.creating_query_category_edge'],
    [{ created: false }, 'QueryService.updating_query_category_edge']
  ])('upserts the category edge through the connector and logs which happened (%p)', async (outcome, message) => {
    const service = freshService();
    const edges = fakeEdges({ upsertCategoryEdge: jest.fn().mockResolvedValue(outcome) });
    service.queryEdges = edges;
    service.queryStore = { updateQuery: jest.fn().mockResolvedValue({ _key: 'q1' }) };

    await service.setQueryCategory('q1', 'cat-1');

    expect(edges.upsertCategoryEdge).toHaveBeenCalledWith('q1', 'cat-1');
    const { logger } = require('../../shared-lib');
    expect(logger.debug).toHaveBeenCalledWith(message, { queryId: 'q1' });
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
