'use strict';

require('../setup-env');

const axios = require('axios');
const { legacyPosture, envelope, seamStream, USAGE_RECORD } = require('../fixtures/agent-seam');

jest.mock('axios', () => ({ post: jest.fn(), get: jest.fn() }));

jest.mock('dotenv', () => ({ config: jest.fn() }));

jest.mock(
  '../../shared-lib',
  () => ({
    // The retrieval-config-client destructures parsePositiveInt from the
    // barrel — the mock must carry the real (pure) function like the shared
    // mock file does, or every client-requiring test dies on TypeError.
    ...require('../mocks/shared-lib'),
    logger: {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn()
    },
    dbService: { getConnection: jest.fn() }
  }),
  { virtual: true }
);
jest.mock('../../shared-lib/validation-utils', () => require('../mocks/shared-lib'), { virtual: true });

jest.mock('arangojs', () => ({
  aql: (strings, ...values) => ({ _aql: true, strings, values })
}));

jest.mock('path', () => ({
  join: jest.fn((...parts) => parts.join('/'))
}));

function createMockCollection() {
  return {
    save: jest.fn().mockResolvedValue({ _key: 'query-1' }),
    update: jest.fn().mockImplementation(async (_id, data, opts) => {
      if (opts && opts.returnNew) {
        return { new: { _key: _id, ...data } };
      }
      return { _key: _id, ...data };
    }),
    document: jest.fn().mockResolvedValue({
      _key: 'query-1',
      _id: 'queries/query-1',
      userId: 'user-1',
      text: 'test query',
      isAnswered: false
    }),
    remove: jest.fn().mockResolvedValue({ _key: 'query-1' }),
    ensureIndex: jest.fn()
  };
}

function createMockCursor(results) {
  return {
    next: jest.fn().mockResolvedValue(results.length > 0 ? results[0] : null),
    all: jest.fn().mockResolvedValue(results)
  };
}

function createMockQueryData(overrides = {}) {
  return {
    userId: 'user-1',
    sessionId: 'session-1',
    messages: [{ role: 'user', content: 'What is the tax rate?' }],
    context: { categoryLabel: 'Taxes & Revenue', serviceLabels: ['Tax Payment'] },
    ...overrides
  };
}

let queryService;
let mockDb;
let mockQueriesCollection;
let mockServiceCategoriesCollection;
let mockServicesCollection;
let mockServiceCategoryTranslationsCollection;
let mockServiceTranslationsCollection;
let mockQueryCategoriesCollection;
let mockAnalyticsService;
let retrievalConfigClient;

beforeEach(() => {
  jest.clearAllMocks();

  mockQueriesCollection = createMockCollection();
  mockServiceCategoriesCollection = createMockCollection();
  mockServicesCollection = createMockCollection();
  mockServiceCategoryTranslationsCollection = createMockCollection();
  mockServiceTranslationsCollection = createMockCollection();
  mockQueryCategoriesCollection = createMockCollection();

  mockDb = {
    collection: jest.fn().mockImplementation((name) => {
      if (name === 'queries') return mockQueriesCollection;
      if (name === 'serviceCategories') return mockServiceCategoriesCollection;
      if (name === 'services') return mockServicesCollection;
      if (name === 'serviceCategoryTranslations') return mockServiceCategoryTranslationsCollection;
      if (name === 'serviceTranslations') return mockServiceTranslationsCollection;
      if (name === 'queryCategories') return mockQueryCategoriesCollection;
      return createMockCollection();
    }),
    query: jest.fn()
  };

  const { dbService } = require('../../shared-lib');
  dbService.getConnection.mockResolvedValue(mockDb);

  mockAnalyticsService = {
    recordQuery: jest.fn().mockResolvedValue({}),
    recordFeedback: jest.fn().mockResolvedValue({})
  };

  jest.isolateModules(() => {
    queryService = require('../../src/host/chat/query-service');
    // The composition root injects the connectors in production; the suite
    // injects the real adapters here, over the mock db.
    queryService.setScopeCatalog(
      require('../../src/adapters/arangodb/scope-catalog').createScopeCatalog({ getDb: () => mockDb })
    );
    queryService.setQueryDiscovery(
      require('../../src/adapters/arangodb/query-discovery').createQueryDiscovery({ getDb: () => mockDb })
    );
    queryService.setQueryStore(
      require('../../src/adapters/arangodb/query-store').createQueryStore({ getDb: () => mockDb })
    );
    queryService.setUserDirectory(
      require('../../src/adapters/arangodb/user-directory').createUserDirectory({ getDb: () => mockDb })
    );
    queryService.setQueryEdges(
      require('../../src/adapters/arangodb/query-edges').createQueryEdges({ getDb: () => mockDb })
    );
    queryService.setConversationStore(
      require('../../src/adapters/arangodb/conversation-store').createConversationStore({ getDb: () => mockDb })
    );
    // The SAME isolated registry: the client instance query-service holds
    // is the one a test can spy on (the producer side of the posture).
    retrievalConfigClient = require('../../src/host/chat/retrieval-config-client');
  });

  queryService.initialized = false;
  queryService.setAnalyticsService(mockAnalyticsService);
});

describe('QueryService', () => {
  beforeEach(async () => {
    await queryService.init();
  });

  describe('init', () => {
    it('should wire the ports on first call', async () => {
      // The collections the service used to open now belong to their
      // connectors (scope-catalog, query-store): init wires the ports and
      // touches no collection (the sticky-lookup index is the migrate
      // tier's, #2457).
      for (const method of ['saveQuery', 'updateQuery', 'findQuery', 'removeQuery']) {
        expect(queryService.queryStore[method]).toEqual(expect.any(Function));
      }
      expect(queryService.initialized).toBe(true);
    });

    it('should skip re-initialization', async () => {
      queryService.initialized = true;
      await queryService.init();
      const { dbService: ds } = require('../../shared-lib');
      expect(ds.getConnection).toHaveBeenCalledTimes(1);
    });

    it('should throw on DB connection failure', async () => {
      const { dbService: ds } = require('../../shared-lib');
      ds.getConnection.mockRejectedValueOnce(new Error('DB down'));
      jest.isolateModules(() => {
        queryService = require('../../src/host/chat/query-service');
      });
      queryService.initialized = false;
      await expect(queryService.init()).rejects.toThrow('DB down');
    });
    // #2457: the sticky lookup's compound index (#2434) is created by the
    // migrate tier (scripts/provision/ddl/backend.js), never at boot - a
    // boot-time ensure needs DDL rights the least-privilege credential does
    // not hold (ArangoDB refuses index creation with error 11).
    it('creates no index at boot', async () => {
      expect(mockQueriesCollection.ensureIndex).not.toHaveBeenCalled();
    });

    it('the migrate-tier DDL and the 002 migration declare the SAME index — ensureIndex-by-name silently keeps a mismatch', async () => {
      const ddl = require('../../scripts/provision/ddl/backend');
      const captured = [];
      const fakeDb = {
        collection: (name) => ({
          ensureIndex: async (def) => {
            captured.push({ name, def });
          }
        })
      };
      await ddl.up(fakeDb);
      const ddlCall = captured.find((c) => c.name === 'queries').def;
      captured.length = 0;
      const migration = require('../../scripts/migrations/002-create-indexes');
      await migration.up(fakeDb);
      const mig = captured.find((c) => c.name === 'queries');
      expect(mig).toBeTruthy();
      expect(mig.def).toEqual(ddlCall);
    });
  });

  describe('getOwnedQuery', () => {
    it('filters the owner IN the query and answers one null for foreign and missing', async () => {
      // Ownership runs INSIDE the database (#2423): a foreign doc and a
      // missing one do the same work and share ONE answer, so the response
      // time is no existence oracle.
      mockDb.query.mockResolvedValueOnce(createMockCursor([{ _key: 'q1', userId: 'user-1' }]));

      const result = await queryService.getOwnedQuery('q1', 'user-1');

      expect(result).toEqual({ _key: 'q1', userId: 'user-1' });
      const { strings, values } = mockDb.query.mock.calls[0][0];
      expect(strings.join(' ')).toContain('q.userId == ');
      expect(values).toEqual(expect.arrayContaining(['q1', 'user-1']));

      mockDb.query.mockResolvedValueOnce(createMockCursor([]));
      await expect(queryService.getOwnedQuery('q2', 'user-1')).resolves.toBeNull();
    });

    it('propagates a transport-class failure unchanged — an outage is not a not-found', async () => {
      mockDb.query.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

      await expect(queryService.getOwnedQuery('q1', 'user-1')).rejects.toThrow('connect ECONNREFUSED');
    });
  });

  describe('dependency injection', () => {
    it('should set analytics service via setter', () => {
      const mockSvc = { recordQuery: jest.fn() };
      queryService.setAnalyticsService(mockSvc);
      expect(queryService.analyticsService).toBe(mockSvc);
    });

    it('should set chat history service via setter', () => {
      const mockSvc = {
        createConversationFromQuery: jest.fn(),
        linkQueryToConversation: jest.fn(),
        findMessagesForQuery: jest.fn()
      };
      queryService.setChatHistoryService(mockSvc);
      expect(queryService.chatHistoryService).toBe(mockSvc);
    });

    it.each(['createConversationFromQuery', 'linkQueryToConversation', 'findMessagesForQuery'])(
      'should refuse a chat history service missing %s',
      (missing) => {
        const port = {
          createConversationFromQuery: jest.fn(),
          linkQueryToConversation: jest.fn(),
          findMessagesForQuery: jest.fn()
        };
        delete port[missing];
        expect(() => queryService.setChatHistoryService(port)).toThrow(
          new RegExp(`chat-history-service does not implement the port \\(${missing}\\)`)
        );
      }
    );
  });

  describe('deleteQuery', () => {
    it('should delete query and its edges', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const result = await queryService.deleteQuery('query-1');
      expect(result).toBeDefined();
      expect(mockQueriesCollection.remove).toHaveBeenCalledWith('query-1');
    });

    it('should continue if edge deletion fails', async () => {
      mockDb.query.mockRejectedValueOnce(new Error('edge error')).mockResolvedValueOnce(createMockCursor([]));
      const result = await queryService.deleteQuery('query-1');
      expect(result).toBeDefined();
      expect(mockQueriesCollection.remove).toHaveBeenCalled();
    });
  });

  describe('addFeedback', () => {
    it('should add feedback to a query', async () => {
      const feedback = { rating: 5, comment: 'Great answer' };
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: { _key: 'query-1', userFeedback: feedback }
      });
      const result = await queryService.addFeedback('query-1', feedback);
      expect(result.userFeedback.rating).toBe(5);
      expect(result.userFeedback.comment).toBe('Great answer');
      expect(mockAnalyticsService.recordFeedback).toHaveBeenCalled();
    });

    it('should throw a typed ValidationError if rating is missing', async () => {
      // The TYPE is the contract: the route grades client errors through
      // isClientError, so a plain Error here answers 500 instead of 400.
      // Shape, not class identity: jest.isolateModules loads a second copy of
      // middleware/errors.js, so instanceof would compare two distinct classes.
      await expect(queryService.addFeedback('query-1', { comment: 'no rating' })).rejects.toMatchObject({
        name: 'ValidationError',
        statusCode: 400,
        message: 'Feedback rating is required'
      });
    });

    it('should continue if analytics update fails', async () => {
      mockAnalyticsService.recordFeedback.mockRejectedValueOnce(new Error('analytics down'));
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: { _key: 'query-1', userFeedback: { rating: 3 } }
      });
      const result = await queryService.addFeedback('query-1', { rating: 3 });
      expect(result).toBeDefined();
    });

    it('maps the driver 1202 to a typed NotFoundError (#2446)', async () => {
      // The route's ownership gate read the doc; the write re-fetches it.
      // A doc purged in between surfaces as the driver's 1202 — the missing
      // query, not a server fault. Shape, not class identity (the isolated
      // module registry loads a second copy of errors.js).
      const error = new Error('document not found');
      error.name = 'ArangoError';
      error.errorNum = 1202;
      mockQueriesCollection.update.mockRejectedValueOnce(error);
      await expect(queryService.addFeedback('query-1', { rating: 3 })).rejects.toMatchObject({
        name: 'NotFoundError',
        statusCode: 404,
        message: 'Query not found'
      });
    });

    it('propagates other write errors unchanged', async () => {
      mockQueriesCollection.update.mockRejectedValueOnce(new Error('DB error'));
      await expect(queryService.addFeedback('query-1', { rating: 3 })).rejects.toThrow('DB error');
    });
  });

  describe('updateQueryResponseTime', () => {
    it('should update response time', async () => {
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: { _key: 'query-1', responseTime: 1200 }
      });
      const result = await queryService.updateQueryResponseTime('query-1', 1200);
      expect(result.responseTime).toBe(1200);
    });

    it('should throw on negative responseTime', async () => {
      await expect(queryService.updateQueryResponseTime('query-1', -1)).rejects.toThrow('Invalid response time');
    });

    it('should throw on non-number responseTime', async () => {
      await expect(queryService.updateQueryResponseTime('query-1', 'fast')).rejects.toThrow('Invalid response time');
    });

    it('writes responseTime and NEVER isAnswered — the answered endpoint owns that flip', async () => {
      // V05 §9 item 4: the two PATCH write paths overlap on responseTime;
      // this pin is the one assertion that keeps them from drifting into
      // duplicates — updateQueryResponseTime's payload is EXACT (no
      // isAnswered key), while markQueryAsAnswered's owns the flip.
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: { _key: 'query-1', responseTime: 1200 }
      });
      await queryService.updateQueryResponseTime('query-1', 1200);
      expect(mockQueriesCollection.update).toHaveBeenCalledWith(
        'query-1',
        { responseTime: 1200, updatedAt: expect.any(String) }, // EXACT — no isAnswered key
        { returnNew: true }
      );
    });

    it('maps the driver 1202 to a typed NotFoundError (#2444)', async () => {
      // Same TOCTOU as addFeedback: the ownership gate read the doc, the
      // write re-fetches it, and a doc purged in between is a 404, not a 500.
      const error = new Error('document not found');
      error.name = 'ArangoError';
      error.errorNum = 1202;
      mockQueriesCollection.update.mockRejectedValueOnce(error);
      await expect(queryService.updateQueryResponseTime('query-1', 1200)).rejects.toMatchObject({
        name: 'NotFoundError',
        statusCode: 404,
        message: 'Query not found'
      });
    });

    it('propagates other write errors unchanged', async () => {
      mockQueriesCollection.update.mockRejectedValueOnce(new Error('DB error'));
      await expect(queryService.updateQueryResponseTime('query-1', 1200)).rejects.toThrow('DB error');
    });
  });

  describe('searchQueries', () => {
    it('should return paginated results with no filters', async () => {
      const mockResults = [{ _key: 'q1', text: 'query 1' }];
      mockDb.query.mockResolvedValueOnce(createMockCursor(mockResults)).mockResolvedValueOnce(createMockCursor([1]));
      const result = await queryService.searchQueries({}, 10, 0);
      expect(result.queries).toHaveLength(1);
      expect(result.pagination.total).toBe(1);
      expect(result.pagination.pages).toBe(1);
    });

    it('should filter by userId', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])).mockResolvedValueOnce(createMockCursor([0]));
      await queryService.searchQueries({ userId: 'user-1' });
      expect(mockDb.query).toHaveBeenCalledTimes(2);
    });

    it('should filter by text, categoryId, and isAnswered', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])).mockResolvedValueOnce(createMockCursor([0]));
      await queryService.searchQueries({
        text: 'tax',
        categoryId: 'cat-1',
        isAnswered: true
      });
      expect(mockDb.query).toHaveBeenCalledTimes(2);
    });

    it('should calculate pagination correctly', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])).mockResolvedValueOnce(createMockCursor([25]));
      const result = await queryService.searchQueries({}, 10, 0);
      expect(result.pagination.pages).toBe(3);
      expect(result.pagination.currentPage).toBe(1);
    });

    // DW-134: totalCount=0 → pages=0, currentPage=1, empty results
    it('should handle totalCount=0 with pages=0', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])).mockResolvedValueOnce(createMockCursor([0]));
      const result = await queryService.searchQueries({}, 10, 0);
      expect(result.pagination.total).toBe(0);
      expect(result.pagination.pages).toBe(0);
      expect(result.pagination.currentPage).toBe(1);
      expect(result.queries).toEqual([]);
    });

    // DW-134: totalCount=limit → pages=1 (exact boundary)
    it('should handle totalCount equal to limit with pages=1', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])).mockResolvedValueOnce(createMockCursor([10]));
      const result = await queryService.searchQueries({}, 10, 0);
      expect(result.pagination.total).toBe(10);
      expect(result.pagination.pages).toBe(1);
      expect(result.pagination.currentPage).toBe(1);
    });

    // DW-134: offset beyond totalCount → empty results
    it('should return empty results when offset exceeds totalCount', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])).mockResolvedValueOnce(createMockCursor([5]));
      const result = await queryService.searchQueries({}, 10, 100);
      expect(result.queries).toEqual([]);
      expect(result.pagination.total).toBe(5);
      expect(result.pagination.currentPage).toBe(11); // floor(100/10) + 1
    });

    // DW-134: limit=1 → pages=totalCount
    it('should return pages=totalCount when limit=1', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])).mockResolvedValueOnce(createMockCursor([7]));
      const result = await queryService.searchQueries({}, 1, 0);
      expect(result.pagination.total).toBe(7);
      expect(result.pagination.pages).toBe(7);
      expect(result.pagination.limit).toBe(1);
    });
  });

  describe('setQueryCategory', () => {
    it('should update query category and create edge', async () => {
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: { _key: 'query-1', categoryId: 'cat-1' }
      });
      mockDb.query.mockResolvedValueOnce(createMockCursor([]));
      const result = await queryService.setQueryCategory('query-1', 'cat-1');
      expect(result.categoryId).toBe('cat-1');
      expect(mockQueryCategoriesCollection.save).toHaveBeenCalledWith(
        expect.objectContaining({
          _from: 'queries/query-1',
          _to: 'serviceCategories/cat-1'
        })
      );
    });

    it('should update existing edge instead of creating new one', async () => {
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: { _key: 'query-1', categoryId: 'cat-2' }
      });
      mockDb.query.mockResolvedValueOnce(createMockCursor([{ _key: 'edge-1', _from: 'queries/query-1' }]));
      const result = await queryService.setQueryCategory('query-1', 'cat-2');
      expect(result.categoryId).toBe('cat-2');
      expect(mockQueryCategoriesCollection.update).toHaveBeenCalled();
      expect(mockQueryCategoriesCollection.save).not.toHaveBeenCalled();
    });

    it('should include serviceId when provided', async () => {
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: { _key: 'query-1', categoryId: 'cat-1', serviceId: 'svc-1' }
      });
      mockDb.query.mockResolvedValueOnce(createMockCursor([]));
      const result = await queryService.setQueryCategory('query-1', 'cat-1', 'svc-1');
      expect(result.serviceId).toBe('svc-1');
    });

    it('should continue if edge update fails', async () => {
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: { _key: 'query-1', categoryId: 'cat-1' }
      });
      mockDb.query.mockRejectedValueOnce(new Error('edge fail'));
      const result = await queryService.setQueryCategory('query-1', 'cat-1');
      expect(result.categoryId).toBe('cat-1');
    });

    it('should throw when query does not exist', async () => {
      const notFoundError = new Error('document not found');
      notFoundError.code = 404;
      mockQueriesCollection.update.mockRejectedValueOnce(notFoundError);
      await expect(queryService.setQueryCategory('nonexistent', 'cat-1')).rejects.toThrow('document not found');
      expect(mockQueryCategoriesCollection.save).not.toHaveBeenCalled();
    });
  });

  function agentOkResponse(text = 'Hello world.') {
    return {
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q' }, { seq: 0 }),
        envelope('text_message_content', { text }, { seq: 1 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 2 }),
        { usage_record: USAGE_RECORD }
      ])
    };
  }

  describe('createQuery', () => {
    it('should throw when userId is missing', async () => {
      const data = createMockQueryData();
      delete data.userId;
      await expect(queryService.createQuery(data)).rejects.toThrow('Missing required query data');
      // TYPED (a caller error): the route renders it by class, so the type
      // and its 400 are the contract, not just the message.
      await expect(queryService.createQuery(data)).rejects.toMatchObject({
        name: 'ValidationError',
        statusCode: 400
      });
    });

    it('should throw when sessionId is missing', async () => {
      const data = createMockQueryData();
      delete data.sessionId;
      await expect(queryService.createQuery(data)).rejects.toThrow('Missing required query data');
    });

    it('should synthesize messages from legacy text field', async () => {
      const data = { userId: 'u1', sessionId: 's1', text: 'hello', context: null };
      mockDb.query.mockResolvedValue(createMockCursor([]));
      jest.spyOn(queryService, 'resolveFanoutPosture').mockResolvedValue(legacyPosture());
      axios.post.mockResolvedValue(agentOkResponse());
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'q1' });
      mockQueriesCollection.update.mockResolvedValueOnce({ new: { _key: 'q1', isAnswered: true } });
      const result = await queryService.createQuery(data);
      expect(mockQueriesCollection.save).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [{ role: 'user', content: 'hello' }]
        })
      );
      expect(result).toBeDefined();
    });

    it('should keep a missing category label as null — no phantom filter', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      jest.spyOn(queryService, 'resolveFanoutPosture').mockResolvedValue(legacyPosture());
      axios.post.mockResolvedValue(agentOkResponse());
      const data = createMockQueryData();
      delete data.context;
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'q1' });
      mockQueriesCollection.update.mockResolvedValueOnce({ new: { _key: 'q1', isAnswered: true } });
      await queryService.createQuery(data);
      // 'General' names no entity of any hierarchy: injecting it would scope
      // the query to a label no chunk carries. A request with no category
      // declares no scope, and the corpus is its scope.
      expect(mockQueriesCollection.save).toHaveBeenCalledWith(
        expect.objectContaining({
          context: { categoryLabel: null, serviceLabels: [] }
        })
      );
    });

    it('completes the minted doc through the agent tail and records analytics', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      jest.spyOn(queryService, 'resolveFanoutPosture').mockResolvedValue(legacyPosture());
      axios.post.mockResolvedValue(agentOkResponse('Hello world.'));
      const data = createMockQueryData();
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'q1' });
      mockQueriesCollection.update.mockResolvedValueOnce({ new: { _key: 'q1', isAnswered: true } });
      const result = await queryService.createQuery(data);
      expect(result.queryId).toBe('q1');
      expect(result.response).toBe('Hello world.');
      expect(mockQueriesCollection.update).toHaveBeenCalledWith(
        'q1',
        expect.objectContaining({
          response: result.response,
          responseTime: expect.any(Number),
          isAnswered: true,
          metadata: expect.objectContaining({ source_documents: expect.any(Array) })
        }),
        { returnNew: true }
      );
      expect(mockAnalyticsService.recordQuery).toHaveBeenCalledTimes(1);
    });

    it('saves text=userQuestion (visible text) when messages tail is the hidden persona prompt', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      jest.spyOn(queryService, 'resolveFanoutPosture').mockResolvedValue(legacyPosture());
      axios.post.mockResolvedValue(agentOkResponse());
      const data = {
        userId: 'u1',
        sessionId: 's1',
        messages: [
          { role: 'assistant', content: 'Welcome!' },
          { role: 'user', content: 'You are an expert Agricultural Extension Assistant for CENTA...' },
          { role: 'assistant', content: '' }
        ],
        userQuestion: 'Quiero instrucciones para sembrar maíz',
        context: { categoryLabel: 'Crops', serviceLabels: ['Maize'] }
      };
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'q-2' });
      mockQueriesCollection.update.mockResolvedValueOnce({ new: { _key: 'q-2', isAnswered: true } });
      await queryService.createQuery(data);
      expect(mockQueriesCollection.save).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'Quiero instrucciones para sembrar maíz' })
      );
    });
  });

  describe('initStreamQuery', () => {
    it('saves the query doc and returns the query id, auth headers and query data', async () => {
      const data = createMockQueryData();
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      const result = await queryService.initStreamQuery(data, { authorization: 'Bearer x' });
      expect(result.queryId).toBe('stream-1');
      expect(result.authHeaders).toEqual({ authorization: 'Bearer x' });
      expect(result.queryData).toBe(data);
      expect(result).not.toHaveProperty('opeaUrl');
      expect(result).not.toHaveProperty('opeaPayload');
    });

    it('persists the request plan on the queries doc beside the question', async () => {
      // The plan leg: the resumed segment reads the plan back from the doc
      // (the decision endpoint replays it into the resume body), so the
      // run-start doc must carry it where the question lives.
      const data = createMockQueryData({ plan: 'errand' });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });

      await queryService.initStreamQuery(data, {});

      const savedDoc = mockQueriesCollection.save.mock.calls[0][0];
      expect(savedDoc.plan).toBe('errand');
      expect(savedDoc.text).toBe('What is the tax rate?');
    });

    it('saves no plan key on an ordinary question', async () => {
      // Absence means "simple run": an always-present empty plan would claim
      // a caller-chosen pipeline where the request named none.
      const data = createMockQueryData();
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });

      await queryService.initStreamQuery(data, {});

      const savedDoc = mockQueriesCollection.save.mock.calls[0][0];
      expect('plan' in savedDoc).toBe(false);
    });

    it('persists resumed_from linking a resumed segment to its origin query', async () => {
      // ADR-017 D16: the resumed turn is a NEW queries doc (a new answer is
      // a new turn), and without the link analytics count the paused doc and
      // the resumed one as two independent queries. The origin's key rides
      // the fresh doc additively, from the server-side opts.
      const data = createMockQueryData();
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-2' });

      await queryService.initStreamQuery(data, {}, { resumedFrom: 'q-origin' });

      const savedDoc = mockQueriesCollection.save.mock.calls[0][0];
      expect(savedDoc.resumed_from).toBe('q-origin');
    });

    it('never persists a body-supplied resumedFrom — the link is server-derived', async () => {
      // A client body cannot forge the lineage: only the decision endpoint's
      // opts carry the origin, and an ordinary send's body is the client's.
      const data = createMockQueryData({ resumedFrom: 'forged-origin' });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });

      await queryService.initStreamQuery(data, {});

      const savedDoc = mockQueriesCollection.save.mock.calls[0][0];
      expect('resumed_from' in savedDoc).toBe(false);
    });

    it('saves no resumed_from key on an ordinary question', async () => {
      // Additive means additive: a turn that resumes nothing carries no
      // link, so an ordinary doc keeps exactly its old shape.
      const data = createMockQueryData();
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });

      await queryService.initStreamQuery(data, {});

      const savedDoc = mockQueriesCollection.save.mock.calls[0][0];
      expect('resumed_from' in savedDoc).toBe(false);
    });

    it('should throw when messages and text are both missing', async () => {
      const data = { userId: 'u1', sessionId: 's1' };
      // A TYPED caller error: the request is invalid, and the route renders
      // it with its own status and message — the caller error is never
      // dressed as an upstream failure (#2906). The BRAND is what the route
      // grades (isClientError reads isAppError), the TYPE is what makes it a
      // validation error. Shape, not class identity: jest.isolateModules
      // loads a second copy of src/domain/errors.js, so instanceof would
      // compare two distinct classes.
      await expect(queryService.initStreamQuery(data, {})).rejects.toMatchObject({
        name: 'ValidationError',
        isAppError: true,
        statusCode: 400,
        message: 'Missing required query data. Fields: messages'
      });
    });

    it('should resolve categoryId from categoryLabel', async () => {
      const data = createMockQueryData();
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      mockDb.query
        .mockResolvedValueOnce(createMockCursor(['cat-1']))
        .mockResolvedValueOnce(createMockCursor([{ label: 'Tomato', serviceId: 'svc-1' }]));
      const result = await queryService.initStreamQuery(data, {});
      expect(result.queryId).toBe('stream-1');
    });

    it('falls back to the document nameEN when no EN translation row exists', async () => {
      // An entity imported outside the write path carries nameEN with no
      // translation document: its queries still get their category link
      // (the analytics), while the wire is untouched.
      const data = createMockQueryData({ context: { categoryLabel: 'Crops', serviceLabels: [] } });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // the translation lookup: nothing
        .mockResolvedValueOnce(createMockCursor(['cat-2'])) // the nameEN fallback: found
        .mockResolvedValueOnce(createMockCursor([])); // the services lookup: nothing

      await queryService.initStreamQuery(data, {});

      // The query document keeps its category link...
      const savedDoc = mockQueriesCollection.save.mock.calls[0][0];
      expect(savedDoc.categoryId).toBe('cat-2');
    });

    it('falls back to the service nameEN for the LINK when no EN translation row exists', async () => {
      // The same asymmetry the category fallback fixed: an entity
      // imported outside the write path carries nameEN with no
      // translation document. Its queries lost their service link while
      // identical categories kept theirs. The fallback feeds the query
      // RECORD only — the wire still carries exactly what the client
      // sent.
      const data = createMockQueryData({ context: { categoryLabel: null, serviceLabels: ['Tomato'] } });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // the translation lookup: nothing
        .mockResolvedValueOnce(createMockCursor(['svc-9'])); // the nameEN fallback: found

      await queryService.initStreamQuery(data, {});

      const savedDoc = mockQueriesCollection.save.mock.calls[0][0];
      expect(savedDoc.serviceId).toContain('svc-9');
    });

    it('dedupes service ids across the translation and nameEN lookups', async () => {
      // Two labels, one service: the first label resolves through the
      // translation row, the second through the service's own nameEN —
      // both land on svc-1. The query record counts the service once.
      const data = createMockQueryData({
        context: { categoryLabel: null, serviceLabels: ['Tomato', 'Tomato EN name'] }
      });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ label: 'Tomato', serviceId: 'svc-1' }]))
        .mockResolvedValueOnce(createMockCursor(['svc-1'])); // nameEN fallback: same service

      await queryService.initStreamQuery(data, {});

      const savedDoc = mockQueriesCollection.save.mock.calls[0][0];
      expect(savedDoc.serviceId).toEqual(['svc-1']);
    });

    it('does not re-resolve the category when the request carries its own categoryId', async () => {
      // The request names its category AND a service label: the id
      // resolution ran the full category lookup anyway and threw its
      // result away — one query per send for nothing.
      const data = createMockQueryData({
        categoryId: 'cat-own',
        context: { categoryLabel: 'Crops', serviceLabels: ['Tomato'] }
      });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      mockDb.query.mockResolvedValueOnce(createMockCursor([{ label: 'Tomato', serviceId: 'svc-1' }])); // services lookup only

      await queryService.initStreamQuery(data, {});

      // Exactly ONE resolution query ran — the services one.
      expect(mockDb.query).toHaveBeenCalledTimes(1);
      expect(mockDb.query.mock.calls[0][0].strings.join('')).toContain('serviceTranslations');
      const savedDoc = mockQueriesCollection.save.mock.calls[0][0];
      expect(savedDoc.categoryId).toBe('cat-own');
      expect(savedDoc.serviceId).toEqual(['svc-1']);
    });

    it('resolves the ids through the ENGLISH translation the wire carries', async () => {
      // The wire carries the EN translation — the label the corpus's
      // chunk_labels are minted from. The document's own `nameEN` is a
      // cached copy: an entity edited there alone leaves the two apart,
      // and a lookup against the copy would find nothing.
      const data = createMockQueryData({ context: { categoryLabel: 'Crops', serviceLabels: ['Tomato'] } });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      mockDb.query
        .mockResolvedValueOnce(createMockCursor(['cat-1']))
        .mockResolvedValueOnce(createMockCursor([{ label: 'Tomato', serviceId: 'svc-1' }]));

      await queryService.initStreamQuery(data, {});

      const categoryQuery = mockDb.query.mock.calls[0][0];
      const serviceQuery = mockDb.query.mock.calls[1][0];
      expect(categoryQuery.strings.join('?')).toContain('serviceCategoryTranslations');
      expect(categoryQuery.strings.join('?')).toContain('translation ==');
      expect(categoryQuery.strings.join('?')).not.toContain('nameEN');
      expect(serviceQuery.strings.join('?')).toContain('serviceTranslations');
      expect(serviceQuery.strings.join('?')).not.toContain('nameEN');
    });

    // Regression test for the Query Inspector empty-text bug: when the frontend
    // sends the dual-prompt shape (messages ends with a hidden persona prompt +
    // empty assistant placeholder + a separate `userQuestion` field), the saved
    // `text` MUST be the visible text, not the persona prompt and not empty.
    it('saves text=userQuestion (visible text) when messages tail is the hidden persona prompt', async () => {
      const data = {
        userId: 'u1',
        sessionId: 's1',
        messages: [
          { role: 'assistant', content: 'Welcome! How can I assist you today?' },
          {
            role: 'user',
            content: 'You are an expert Agricultural Extension Assistant for CENTA...'
          },
          { role: 'assistant', content: '' }
        ],
        userQuestion: 'Quiero instrucciones paso a paso para sembrar maíz',
        context: { categoryLabel: 'Crops', serviceLabels: ['Maize'] }
      };
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'q-1' });
      await queryService.initStreamQuery(data, {});
      expect(mockQueriesCollection.save).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'Quiero instrucciones paso a paso para sembrar maíz' })
      );
    });
  });

  describe('finalizeStreamQuery', () => {
    it('should update query with response and mark as answered', async () => {
      await queryService.finalizeStreamQuery('q1', 'Response text', 500, { confidence_score: 0.9 });
      expect(mockQueriesCollection.update).toHaveBeenCalledWith(
        'q1',
        expect.objectContaining({
          response: 'Response text',
          responseTime: 500,
          isAnswered: true
        }),
        { returnNew: true }
      );
    });

    it('should record analytics when analyticsService is set', async () => {
      mockQueriesCollection.document.mockResolvedValueOnce({ _key: 'q1', isAnswered: true });
      await queryService.finalizeStreamQuery('q1', 'text', 100, {});
      expect(mockAnalyticsService.recordQuery).toHaveBeenCalled();
    });

    it('should continue if analytics recording fails', async () => {
      mockAnalyticsService.recordQuery.mockRejectedValueOnce(new Error('analytics fail'));
      await queryService.finalizeStreamQuery('q1', 'text', 100, {});
      expect(mockQueriesCollection.update).toHaveBeenCalled();
    });

    it('a paused turn persists isAnswered:false — the metadata pause block carries the truth', async () => {
      // Production bug flipped red: the finalize hardcoded isAnswered:true,
      // so a paused turn persisted isAnswered:true beside response:'' — the
      // boolean disagreeing with the metadata outcome 'paused' it carries.
      await queryService.finalizeStreamQuery('q1', '', 100, {
        agent_run: { outcome: 'paused', pause: { pause_id: 'p1', kind: 'approval', decided: false } }
      });
      expect(mockQueriesCollection.update).toHaveBeenCalledWith(
        'q1',
        expect.objectContaining({ response: '', isAnswered: false }),
        { returnNew: true }
      );
    });

    it('a turn without a pause block keeps the answered flag (the legacy shape unchanged)', async () => {
      await queryService.finalizeStreamQuery('q1', 'text', 100, {
        agent_run: { outcome: 'answered', run_id: 'run-abc' }
      });
      expect(mockQueriesCollection.update).toHaveBeenCalledWith(
        'q1',
        expect.objectContaining({ response: 'text', isAnswered: true }),
        { returnNew: true }
      );
    });

    it('an interrupted turn persists isAnswered:false — partial text is not a complete answer', async () => {
      // The truncation marker (a cut agent stream, a client disconnect) on
      // a doc that analytics filters by isAnswered would otherwise count a
      // partial answer as complete.
      await queryService.finalizeStreamQuery('q1', 'partial', 100, {
        answer_interrupted: true,
        abstained: null,
        agent_run: { outcome: 'interrupted' }
      });
      // The shipped finalize also persists the metadata block it was handed
      // (the pause/resume cluster writes it) and asks for the updated doc.
      expect(mockQueriesCollection.update).toHaveBeenCalledWith(
        'q1',
        expect.objectContaining({
          response: 'partial',
          isAnswered: false,
          metadata: expect.objectContaining({
            answer_interrupted: true,
            agent_run: { outcome: 'interrupted' }
          })
        }),
        { returnNew: true }
      );
    });

    it('leaves the session sticky set untouched (no okfRoutedGraphs on the update)', async () => {
      // The agent citation envelope carries no graph_name by contract, so the
      // finalize never derives a routed-graph set.
      await queryService.finalizeStreamQuery('q1', 'answer', 100, {
        grounding_status: 'grounded',
        source_documents: [{ document_id: 'doc_a', url: '', graph_name: 'OKF_some_graph' }],
        agent_run: { run_id: 'run-abc' }
      });
      expect(mockQueriesCollection.update).toHaveBeenCalledWith(
        'q1',
        expect.objectContaining({ response: 'answer', isAnswered: true }),
        { returnNew: true }
      );
      expect(mockQueriesCollection.update.mock.calls[0][1]).not.toHaveProperty('okfRoutedGraphs');
    });
  });

  describe('getSimilarQueries', () => {
    it('should return empty array on DB error', async () => {
      mockDb.query.mockRejectedValueOnce(new Error('DB fail'));
      const result = await queryService.getSimilarQueries('tax rate');
      expect(result).toEqual([]);
    });
  });

  describe('saveQueryWithCriteria', () => {
    it('should save query with criteria and metadata', async () => {
      const queryData = {
        userId: 'user-1',
        text: 'test query',
        categoryId: 'cat-1',
        serviceId: 'svc-1',
        criteria: 'tax payment',
        tags: ['urgent', 'financial'],
        name: 'Tax Query',
        description: 'Important tax question'
      };
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'saved-1' });
      const result = await queryService.saveQueryWithCriteria(queryData);
      expect(mockQueriesCollection.save).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          text: 'test query',
          categoryId: 'cat-1',
          serviceId: 'svc-1',
          metadata: {
            criteria: 'tax payment',
            tags: ['urgent', 'financial'],
            isSaved: true,
            name: 'Tax Query',
            description: 'Important tax question'
          }
        })
      );
      expect(result._key).toBe('saved-1');
    });

    it('should throw when userId is missing', async () => {
      const queryData = { text: 'test' };
      await expect(queryService.saveQueryWithCriteria(queryData)).rejects.toThrow('Missing required query data');
    });

    it('should throw when text is missing', async () => {
      const queryData = { userId: 'user-1' };
      await expect(queryService.saveQueryWithCriteria(queryData)).rejects.toThrow('Missing required query data');
    });

    it('should use default values for optional fields', async () => {
      const queryData = {
        userId: 'user-1',
        text: 'test query'
      };
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'saved-2' });
      await queryService.saveQueryWithCriteria(queryData);
      expect(mockQueriesCollection.save).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: {
            criteria: '',
            tags: [],
            isSaved: true,
            name: expect.stringContaining('Query'),
            description: ''
          }
        })
      );
    });

    it('should handle non-array tags by defaulting to empty array', async () => {
      const queryData = {
        userId: 'user-1',
        text: 'test query',
        tags: 'invalid-tag'
      };
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'saved-3' });
      await queryService.saveQueryWithCriteria(queryData);
      expect(mockQueriesCollection.save).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            tags: []
          })
        })
      );
    });
  });

  describe('getSavedQueries', () => {
    it('should return saved queries with pagination', async () => {
      const mockQueries = [
        { _key: 'q1', text: 'query 1', metadata: { isSaved: true } },
        { _key: 'q2', text: 'query 2', metadata: { isSaved: true } }
      ];
      mockDb.query.mockResolvedValueOnce(createMockCursor(mockQueries)).mockResolvedValueOnce(createMockCursor([2]));
      const result = await queryService.getSavedQueries('user-1', 10, 0);
      expect(result.queries).toHaveLength(2);
      expect(result.pagination.total).toBe(2);
      expect(result.pagination.pages).toBe(1);
    });

    it('should filter by userId and isSaved flag', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])).mockResolvedValueOnce(createMockCursor([0]));
      await queryService.getSavedQueries('user-1');
      expect(mockDb.query).toHaveBeenCalledTimes(2);
    });

    it('should handle pagination correctly', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])).mockResolvedValueOnce(createMockCursor([25]));
      const result = await queryService.getSavedQueries('user-1', 10, 10);
      expect(result.pagination.pages).toBe(3);
      expect(result.pagination.currentPage).toBe(2);
    });

    it('should propagate DB errors', async () => {
      mockDb.query.mockRejectedValueOnce(new Error('DB error'));
      await expect(queryService.getSavedQueries('user-1')).rejects.toThrow('DB error');
    });
  });

  describe('getQueryRecommendations', () => {
    it('should return recommendations based on user history', async () => {
      const recentQueries = [
        { _key: 'q1', text: 'query 1', categoryId: 'cat-1', serviceId: 'svc-1' },
        { _key: 'q2', text: 'query 2', categoryId: 'cat-2', serviceId: 'svc-2' }
      ];
      const recommendations = ['rec1', 'rec2', 'rec3'];
      mockDb.query
        .mockResolvedValueOnce(createMockCursor(recentQueries))
        .mockResolvedValueOnce(createMockCursor(recommendations));
      const result = await queryService.getQueryRecommendations('user-1', 5);
      expect(result).toEqual(recommendations);
    });

    it('should fall back to popular queries when no recent queries exist', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([]));
      const popularQueries = [
        { text: 'popular 1', count: 10 },
        { text: 'popular 2', count: 8 }
      ];
      mockDb.query.mockResolvedValueOnce(createMockCursor(popularQueries));
      const result = await queryService.getQueryRecommendations('user-1', 5);
      expect(result).toEqual(['popular 1', 'popular 2']);
    });

    it('should fall back to popular queries on error', async () => {
      mockDb.query.mockRejectedValueOnce(new Error('DB error'));
      const popularQueries = [{ text: 'popular 1', count: 10 }];
      mockDb.query.mockResolvedValueOnce(createMockCursor(popularQueries));
      const result = await queryService.getQueryRecommendations('user-1', 5);
      expect(result).toEqual(['popular 1']);
    });

    it('should combine popular queries when insufficient recommendations', async () => {
      const recentQueries = [{ _key: 'q1', text: 'query 1', categoryId: 'cat-1' }];
      const recommendations = ['rec1'];
      mockDb.query
        .mockResolvedValueOnce(createMockCursor(recentQueries))
        .mockResolvedValueOnce(createMockCursor(recommendations));
      const popularQueries = [
        { text: 'popular 1', count: 10 },
        { text: 'popular 2', count: 8 }
      ];
      mockDb.query.mockResolvedValueOnce(createMockCursor(popularQueries));
      const result = await queryService.getQueryRecommendations('user-1', 5);
      expect(result.length).toBe(3);
      expect(result).toContain('rec1');
      expect(result).toContain('popular 1');
      expect(result).toContain('popular 2');
    });
  });

  describe('getPopularQueries', () => {
    it('should return popular queries grouped by text', async () => {
      const popularQueries = [
        { text: 'tax payment', count: 15 },
        { text: 'national id', count: 12 },
        { text: 'business license', count: 8 }
      ];
      mockDb.query.mockResolvedValueOnce(createMockCursor(popularQueries));
      const result = await queryService.getPopularQueries(5);
      expect(result).toHaveLength(3);
      expect(result[0].text).toBe('tax payment');
      expect(result[0].count).toBe(15);
    });

    it('should return empty array on error', async () => {
      mockDb.query.mockRejectedValueOnce(new Error('DB error'));
      const result = await queryService.getPopularQueries(5);
      expect(result).toEqual([]);
    });

    it('should respect the limit parameter', async () => {
      const popularQueries = [
        { text: 'query 1', count: 10 },
        { text: 'query 2', count: 8 }
      ];
      mockDb.query.mockResolvedValueOnce(createMockCursor(popularQueries));
      const result = await queryService.getPopularQueries(2);
      expect(result).toHaveLength(2);
    });
  });

  describe('createConversationFromQuery', () => {
    beforeEach(() => {
      queryService.chatHistoryService = {
        createConversationFromQuery: jest.fn().mockResolvedValue({
          conversation: { _key: 'conv-1' }
        })
      };
    });

    it('should create conversation from query and forward the CALLER id to the gate', async () => {
      // The ownership-filtered read: the database answers with the caller's
      // OWN doc, or with nothing (#2423).
      mockDb.query.mockResolvedValueOnce(
        createMockCursor([{ _key: 'query-1', text: 'test query', userId: 'caller-1' }])
      );
      const result = await queryService.createConversationFromQuery(
        'query-1',
        {
          title: 'Custom Title',
          responseText: 'Response',
          tags: ['tag1']
        },
        'caller-1'
      );
      // The forwarded id is the CALLER's, never the record's own userId —
      // forwarding query.userId here would make the downstream ownership
      // gate compare the owner against itself and let a foreign query
      // materialize (the #2441 defect).
      expect(queryService.chatHistoryService.createConversationFromQuery).toHaveBeenCalledWith('query-1', 'caller-1', {
        title: 'Custom Title',
        responseText: 'Response',
        tags: ['tag1']
      });
      expect(result.conversation._key).toBe('conv-1');
    });

    it('should use query text as default title', async () => {
      mockDb.query.mockResolvedValueOnce(
        createMockCursor([{ _key: 'query-1', text: 'test query', userId: 'caller-1' }])
      );
      await queryService.createConversationFromQuery('query-1', {}, 'caller-1');
      expect(queryService.chatHistoryService.createConversationFromQuery).toHaveBeenCalledWith(
        'query-1',
        'caller-1',
        expect.objectContaining({
          title: 'test query',
          tags: []
        })
      );
    });

    it('should throw when chatHistoryService is not set', async () => {
      queryService.chatHistoryService = null;
      await expect(queryService.createConversationFromQuery('query-1', {}, 'caller-1')).rejects.toThrow(
        'Chat history service is not set'
      );
    });

    it('should refuse loudly when the caller id is missing', async () => {
      // A two-arg caller would otherwise hit the downstream gate as
      // owner-vs-undefined and 404 even the legitimate owner, silently.
      await expect(queryService.createConversationFromQuery('query-1', {})).rejects.toThrow(
        'caller userId is required'
      );
    });

    it('should diagnose the wiring fault before the missing caller id', async () => {
      // Precedence pin: an unwired chatHistoryService must be reported as
      // the wiring fault even when the caller id is also absent — swapping
      // the two guards would mask deployment defects behind the caller-id
      // message.
      queryService.chatHistoryService = null;
      await expect(queryService.createConversationFromQuery('query-1', {})).rejects.toThrow(
        'Chat history service is not set'
      );
    });

    it('should throw NotFoundError when query does not exist', async () => {
      // The owned read is empty for a missing doc AND for a foreign one.
      mockDb.query.mockResolvedValueOnce(createMockCursor([]));
      await expect(queryService.createConversationFromQuery('invalid', {}, 'caller-1')).rejects.toThrow(
        'Query not found'
      );
    });
  });

  describe('getConversationsForQuery', () => {
    beforeEach(() => {
      queryService.chatHistoryService = {
        findMessagesForQuery: jest.fn().mockResolvedValue([
          {
            conversation: { _key: 'conv-1', title: 'Conversation 1' },
            message: { _key: 'msg-1', content: 'Message 1' }
          },
          {
            conversation: { _key: 'conv-1', title: 'Conversation 1' },
            message: { _key: 'msg-2', content: 'Message 2' }
          },
          {
            conversation: { _key: 'conv-2', title: 'Conversation 2' },
            message: { _key: 'msg-3', content: 'Message 3' }
          }
        ])
      };
    });

    it('should return conversations grouped with messages', async () => {
      const result = await queryService.getConversationsForQuery('query-1', 'user-1');
      expect(result).toHaveLength(2);
      expect(result[0].conversation._key).toBe('conv-1');
      expect(result[0].messages).toHaveLength(2);
      expect(result[1].conversation._key).toBe('conv-2');
      expect(result[1].messages).toHaveLength(1);
      expect(queryService.chatHistoryService.findMessagesForQuery).toHaveBeenCalledWith('query-1', 'user-1');
    });

    it('should throw the typed 404 when query not found', async () => {
      queryService.chatHistoryService.findMessagesForQuery.mockResolvedValue(null);
      await expect(queryService.getConversationsForQuery('missing', 'user-1')).rejects.toThrow('Query not found');
    });

    it('should throw the same typed 404 when caller does not own the query', async () => {
      queryService.chatHistoryService.findMessagesForQuery.mockResolvedValue({ forbidden: true });
      await expect(queryService.getConversationsForQuery('query-1', 'other-user')).rejects.toThrow('Query not found');
    });

    it('should throw when chatHistoryService is not set', async () => {
      queryService.chatHistoryService = null;
      await expect(queryService.getConversationsForQuery('query-1')).rejects.toThrow('Chat history service is not set');
    });

    it('should handle empty results', async () => {
      queryService.chatHistoryService.findMessagesForQuery.mockResolvedValueOnce([]);
      const result = await queryService.getConversationsForQuery('query-1', 'user-1');
      expect(result).toEqual([]);
    });

    it('should handle items without messages', async () => {
      queryService.chatHistoryService.findMessagesForQuery.mockResolvedValueOnce([
        {
          conversation: { _key: 'conv-1', title: 'Conversation 1' },
          message: null
        }
      ]);
      const result = await queryService.getConversationsForQuery('query-1', 'user-1');
      expect(result[0].messages).toHaveLength(0);
    });
  });

  describe('markQueryAsAnswered', () => {
    it('should mark query as answered with response time', async () => {
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: {
          _key: 'query-1',
          isAnswered: true,
          responseTime: 500
        }
      });
      const result = await queryService.markQueryAsAnswered('query-1', 500);
      expect(mockQueriesCollection.update).toHaveBeenCalledWith(
        'query-1',
        expect.objectContaining({
          isAnswered: true,
          responseTime: 500,
          updatedAt: expect.any(String)
        }),
        { returnNew: true }
      );
      expect(result.isAnswered).toBe(true);
      expect(result.responseTime).toBe(500);
    });

    it('should throw on invalid query ID', async () => {
      await expect(queryService.markQueryAsAnswered('', 100)).rejects.toThrow('Invalid query ID provided');
      await expect(queryService.markQueryAsAnswered('undefined', 100)).rejects.toThrow('Invalid query ID provided');
    });

    it('should throw NotFoundError when query does not exist', async () => {
      const error = new Error('document not found');
      error.name = 'ArangoError';
      error.errorNum = 1202;
      mockQueriesCollection.update.mockRejectedValueOnce(error);
      // The connector grades the driver's absence as the domain 404.
      await expect(queryService.markQueryAsAnswered('invalid', 100)).rejects.toMatchObject({ statusCode: 404 });
    });

    it('should propagate other errors', async () => {
      mockQueriesCollection.update.mockRejectedValueOnce(new Error('DB error'));
      await expect(queryService.markQueryAsAnswered('query-1', 100)).rejects.toThrow('DB error');
    });
  });

  describe('linkQueryToMessage', () => {
    beforeEach(() => {
      queryService.chatHistoryService = {
        linkQueryToConversation: jest.fn().mockResolvedValue({
          _key: 'link-1',
          queryId: 'query-1',
          conversationId: 'conv-1'
        })
      };
    });

    it('should link query to message', async () => {
      mockDb.query
        .mockResolvedValueOnce(
          createMockCursor([
            {
              _key: 'msg-1',
              conversationId: 'conv-1'
            }
          ])
        )
        .mockResolvedValueOnce(createMockCursor([1]));
      const result = await queryService.linkQueryToMessage('query-1', 'msg-1', {
        responseType: 'primary',
        confidenceScore: 0.95
      });
      expect(queryService.chatHistoryService.linkQueryToConversation).toHaveBeenCalledWith(
        'query-1',
        'conv-1',
        'msg-1',
        {
          responseType: 'primary',
          confidenceScore: 0.95
        }
      );
      expect(result._key).toBe('link-1');
    });

    it('should use default options when not provided', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'msg-1', conversationId: 'conv-1' }]))
        .mockResolvedValueOnce(createMockCursor([1]));
      await queryService.linkQueryToMessage('query-1', 'msg-1');
      // The defaults belong to the callee (linkQueryToConversation): the BFF
      // forwards the options bag untouched, so a confidence of 0 survives.
      expect(queryService.chatHistoryService.linkQueryToConversation).toHaveBeenCalledWith(
        'query-1',
        'conv-1',
        'msg-1',
        {}
      );
    });

    it('should throw when chatHistoryService is not set', async () => {
      queryService.chatHistoryService = null;
      await expect(queryService.linkQueryToMessage('query-1', 'msg-1')).rejects.toThrow(
        'Chat history service is not set'
      );
    });

    it('should throw NotFoundError when message does not exist', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([]));
      await expect(queryService.linkQueryToMessage('query-1', 'invalid')).rejects.toThrow('Message not found');
    });

    it('should scope the message lookup to the caller-owned conversation', async () => {
      // Ownership of a conversation is the userConversations edge, not a
      // userId field on the conversation document (which createConversation
      // never writes) — the gate must read the edge.
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'msg-1', conversationId: 'conv-1' }]))
        .mockResolvedValueOnce(createMockCursor([1]));
      await queryService.linkQueryToMessage('query-1', 'msg-1', {}, 'owner-key');
      // The owner edge is read through the connector's own access check: the
      // second driver read is its userConversations query, addressed by the
      // conversation key and the caller's user key.
      // The connector's owner-edge read: an aql template carries its text in
      // `strings` and its bound values positionally in `values`.
      const ownerAql = mockDb.query.mock.calls[1][0];
      expect(ownerAql.strings.join('?')).toContain('FOR edge IN userConversations');
      expect(ownerAql.values).toEqual(['conversations/conv-1', 'users/owner-key']);
    });

    it('should refuse a message whose conversation has no owner edge for the caller', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'msg-1', conversationId: 'conv-1' }]))
        .mockResolvedValueOnce(createMockCursor([]));
      await expect(queryService.linkQueryToMessage('query-1', 'msg-1', {}, 'intruder-key')).rejects.toThrow(
        'Message not found'
      );
      expect(queryService.chatHistoryService.linkQueryToConversation).not.toHaveBeenCalled();
    });
  });

  describe('searchQueries - additional filters', () => {
    it('should filter by serviceId', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])).mockResolvedValueOnce(createMockCursor([0]));
      await queryService.searchQueries({ serviceId: 'svc-1' });
      expect(mockDb.query).toHaveBeenCalledTimes(2);
    });

    it('should handle multiple filters combined', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])).mockResolvedValueOnce(createMockCursor([0]));
      await queryService.searchQueries({
        userId: 'user-1',
        categoryId: 'cat-1',
        serviceId: 'svc-1',
        isAnswered: false
      });
      expect(mockDb.query).toHaveBeenCalledTimes(2);
    });

    it('should handle empty filter object', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])).mockResolvedValueOnce(createMockCursor([0]));
      await queryService.searchQueries({});
      expect(mockDb.query).toHaveBeenCalledTimes(2);
    });

    it('should validate pagination parameters', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])).mockResolvedValueOnce(createMockCursor([0]));
      await queryService.searchQueries({}, -1, 0);
      expect(mockDb.query).toHaveBeenCalled();
    });
  });

  describe('searchQueries - error paths', () => {
    it('should handle database connection errors', async () => {
      mockDb.query.mockRejectedValueOnce(new Error('Connection lost'));
      await expect(queryService.searchQueries({})).rejects.toThrow('Connection lost');
    });

    it('should handle malformed filter values', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([])).mockResolvedValueOnce(createMockCursor([0]));
      const result = await queryService.searchQueries({ isAnswered: 'not-a-boolean' });
      expect(result).toBeDefined();
    });
  });

  describe('getSimilarQueries - error paths', () => {
    it('should handle empty query text', async () => {
      const result = await queryService.getSimilarQueries('');
      expect(result).toEqual([]);
    });

    it('should handle very short query text', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const result = await queryService.getSimilarQueries('a');
      expect(result).toEqual([]);
    });

    it('should handle special characters in query', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const result = await queryService.getSimilarQueries('tax @#$% rate');
      expect(result).toEqual([]);
    });

    it('should handle null query text', async () => {
      const result = await queryService.getSimilarQueries(null);
      expect(result).toEqual([]);
    });
  });

  describe('createQuery - additional validation', () => {
    it('should handle missing messages array', async () => {
      const data = {
        userId: 'u1',
        sessionId: 's1',
        context: { categoryLabel: 'General', serviceLabels: [] }
      };
      await expect(queryService.createQuery(data)).rejects.toThrow('Missing required query data');
    });

    it('should handle empty messages array', async () => {
      const data = {
        userId: 'u1',
        sessionId: 's1',
        messages: [],
        context: { categoryLabel: 'General', serviceLabels: [] }
      };
      await expect(queryService.createQuery(data)).rejects.toThrow('Missing required query data');
    });
  });

  describe('initStreamQuery - additional validation', () => {
    it('should handle empty messages array', async () => {
      const data = { userId: 'u1', sessionId: 's1', messages: [] };
      await expect(queryService.initStreamQuery(data, {})).rejects.toThrow('Missing required query data');
    });

    it('should handle missing context', async () => {
      const data = { userId: 'u1', sessionId: 's1', messages: [{ role: 'user', content: 'test' }] };
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      const result = await queryService.initStreamQuery(data, {});
      expect(result).toBeDefined();
    });

    it('should handle categoryId resolution failure', async () => {
      const data = createMockQueryData();
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // No category found
        .mockResolvedValueOnce(createMockCursor([])); // No service found
      const result = await queryService.initStreamQuery(data, {});
      expect(result.queryId).toBe('stream-1');
    });
  });

  describe('finalizeStreamQuery - error paths', () => {
    it('should handle database update errors', async () => {
      mockQueriesCollection.update.mockRejectedValueOnce(new Error('Update failed'));
      await expect(queryService.finalizeStreamQuery('q1', 'text', 100, {})).rejects.toThrow('Update failed');
    });

    it('should handle negative responseTime', async () => {
      mockQueriesCollection.update.mockResolvedValueOnce({ new: { _key: 'q1' } });
      await queryService.finalizeStreamQuery('q1', 'text', -100, {});
      expect(mockQueriesCollection.update).toHaveBeenCalled();
    });

    it('should handle empty metadata', async () => {
      mockQueriesCollection.update.mockResolvedValueOnce({ new: { _key: 'q1' } });
      await queryService.finalizeStreamQuery('q1', 'text', 100, null);
      expect(mockQueriesCollection.update).toHaveBeenCalled();
    });
  });

  describe('setQueryCategory - edge cases', () => {
    it('should handle removing category (null categoryId)', async () => {
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: { _key: 'query-1', categoryId: null }
      });
      const result = await queryService.setQueryCategory('query-1', null);
      expect(result.categoryId).toBeNull();
    });

    it('should handle invalid categoryId format', async () => {
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: { _key: 'query-1', categoryId: 'invalid-format' }
      });
      const result = await queryService.setQueryCategory('query-1', 'invalid-format');
      expect(result.categoryId).toBe('invalid-format');
    });

    it('should handle concurrent edge updates', async () => {
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: { _key: 'query-1', categoryId: 'cat-1' }
      });
      mockDb.query.mockRejectedValueOnce(new Error('Concurrent update')).mockResolvedValueOnce(createMockCursor([]));
      const result = await queryService.setQueryCategory('query-1', 'cat-1');
      expect(result.categoryId).toBe('cat-1');
    });
  });

  describe('deleteQuery - edge cases', () => {
    it('should handle query with no edges', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([]));
      const result = await queryService.deleteQuery('query-1');
      expect(result).toBeDefined();
    });

    it('should handle multiple edges', async () => {
      const edges = [
        { _key: 'edge-1', _from: 'queries/query-1' },
        { _key: 'edge-2', _from: 'queries/query-1' }
      ];
      mockDb.query.mockResolvedValueOnce(createMockCursor(edges));
      const result = await queryService.deleteQuery('query-1');
      expect(result).toBeDefined();
    });

    it('should handle database errors during deletion', async () => {
      mockQueriesCollection.remove.mockRejectedValueOnce(new Error('Delete failed'));
      await expect(queryService.deleteQuery('query-1')).rejects.toThrow('Delete failed');
    });
  });

  describe('addFeedback - edge cases', () => {
    it('should handle feedback with minimal data', async () => {
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: { _key: 'query-1', userFeedback: { rating: 1 } }
      });
      const result = await queryService.addFeedback('query-1', { rating: 1 });
      expect(result.userFeedback.rating).toBe(1);
    });

    it('should handle maximum rating', async () => {
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: { _key: 'query-1', userFeedback: { rating: 5 } }
      });
      const result = await queryService.addFeedback('query-1', { rating: 5, comment: 'Perfect!' });
      expect(result.userFeedback.rating).toBe(5);
    });

    it('should handle rating out of range', async () => {
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: { _key: 'query-1', userFeedback: { rating: 10 } }
      });
      const result = await queryService.addFeedback('query-1', { rating: 10 });
      expect(result.userFeedback.rating).toBe(10);
    });

    it('should handle update errors', async () => {
      mockQueriesCollection.update.mockRejectedValueOnce(new Error('Update failed'));
      await expect(queryService.addFeedback('query-1', { rating: 5 })).rejects.toThrow('Update failed');
    });

    it('should skip analytics when analyticsService is not set', async () => {
      queryService.setAnalyticsService(null);
      mockQueriesCollection.update.mockResolvedValueOnce({
        new: { _key: 'query-1', userFeedback: { rating: 3 } }
      });
      const result = await queryService.addFeedback('query-1', { rating: 3 });
      expect(result.userFeedback.rating).toBe(3);
      queryService.setAnalyticsService(mockAnalyticsService);
    });
  });

  describe('initStreamQuery - context branches', () => {
    it('should use text field when messages array is empty', async () => {
      const data = { userId: 'u1', sessionId: 's1', text: 'hello from text' };
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      const result = await queryService.initStreamQuery(data, {});
      expect(result.queryId).toBe('stream-1');
    });

    it('should default serviceLabels to empty array when not an array', async () => {
      const data = {
        userId: 'u1',
        sessionId: 's1',
        messages: [{ role: 'user', content: 'test' }],
        context: { categoryLabel: 'General', serviceLabels: 'not-an-array' }
      };
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      const result = await queryService.initStreamQuery(data, {});
      expect(result.queryId).toBe('stream-1');
    });

    it('should default categoryLabel to General when missing', async () => {
      const data = {
        userId: 'u1',
        sessionId: 's1',
        messages: [{ role: 'user', content: 'test' }],
        context: { serviceLabels: [] }
      };
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      const result = await queryService.initStreamQuery(data, {});
      expect(result.queryId).toBe('stream-1');
    });

    it('should handle category resolution error gracefully', async () => {
      const data = createMockQueryData();
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      mockDb.query
        .mockRejectedValueOnce(new Error('Category lookup failed'))
        .mockResolvedValueOnce(createMockCursor([]));
      const result = await queryService.initStreamQuery(data, {});
      expect(result.queryId).toBe('stream-1');
    });

    it('should handle service resolution error gracefully', async () => {
      const data = createMockQueryData();
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([]))
        .mockRejectedValueOnce(new Error('Service lookup failed'));
      const result = await queryService.initStreamQuery(data, {});
      expect(result.queryId).toBe('stream-1');
    });
  });

  describe('getSimilarQueries - success path', () => {
    it('should return similar queries with DB results', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([{ _key: 'q1', text: 'tax rate', similarity: 0.95 }]));
      const result = await queryService.getSimilarQueries('tax payment');
      expect(result).toHaveLength(1);
      expect(result[0].text).toBe('tax rate');
    });

    it('should return empty array when query text has only stop words', async () => {
      const result = await queryService.getSimilarQueries('the a an is are');
      expect(result).toEqual([]);
    });
  });

  describe('pickUserText', () => {
    const logger = require('../../shared-lib').logger;
    it('prefers the explicit userQuestion field over the messages tail', () => {
      // Quick Help scenario: the dual-prompt mechanism leaves the long hidden
      // persona prompt as the last user message in `messages`, but the
      // frontend also sends the visibleText as `userQuestion`.
      const messages = [
        { role: 'assistant', content: 'Welcome! How can I assist you today?' },
        {
          role: 'user',
          content:
            'You are an expert Agricultural Extension Assistant for CENTA (Centro Nacional de Tecnología Agropecuaria y Forestal) in El Salvador...'
        },
        { role: 'assistant', content: '' }
      ];
      expect(queryService.pickUserText(messages, 'Quiero instrucciones paso a paso para sembrar maíz')).toBe(
        'Quiero instrucciones paso a paso para sembrar maíz'
      );
    });

    it('falls back to the last user-role message when userQuestion is absent', () => {
      const messages = [
        { role: 'assistant', content: 'Welcome!' },
        { role: 'user', content: 'pasos para sembrar maiz' },
        { role: 'assistant', content: '...' }
      ];
      expect(queryService.pickUserText(messages, undefined)).toBe('pasos para sembrar maiz');
    });

    it('skips an empty streaming placeholder tail and returns the last real user message', () => {
      // Defensive: legacy clients (or older builds that still push the empty
      // streaming bot into `messages`) must not have their queries.text
      // polluted by the placeholder.
      const messages = [
        { role: 'user', content: 'instrucciones para sembrar maiz' },
        { role: 'assistant', content: '' }
      ];
      expect(queryService.pickUserText(messages, undefined)).toBe('instrucciones para sembrar maiz');
    });

    it('skips a whitespace-only userQuestion and falls back to messages', () => {
      const messages = [{ role: 'user', content: 'real question' }];
      expect(queryService.pickUserText(messages, '   ', logger)).toBe('real question');
    });

    it('returns an empty string when nothing usable is present', () => {
      expect(queryService.pickUserText([], undefined)).toBe('');
      expect(queryService.pickUserText([{ role: 'assistant', content: '' }], undefined)).toBe('');
      expect(queryService.pickUserText(undefined, undefined)).toBe('');
    });

    it('rejects non-string userQuestion (object) and falls back to messages', () => {
      // Silent-failure-hunter finding: a non-string explicit would coerce to
      // "[object Object]" without the type guard. Reject and fall through.
      const messages = [{ role: 'user', content: 'real question' }];
      expect(queryService.pickUserText(messages, { foo: 'bar' }, logger)).toBe('real question');
    });

    it('rejects non-string userQuestion (number) and falls back to messages', () => {
      const messages = [{ role: 'user', content: 'real question' }];
      expect(queryService.pickUserText(messages, 42, logger)).toBe('real question');
    });

    it('rejects null userQuestion and falls back to messages', () => {
      const messages = [{ role: 'user', content: 'real question' }];
      expect(queryService.pickUserText(messages, null)).toBe('real question');
    });

    it('trims leading/trailing whitespace from the returned userQuestion', () => {
      expect(queryService.pickUserText([], '  How do I plant corn?  ')).toBe('How do I plant corn?');
    });

    it('trims leading/trailing whitespace from a fallback message content', () => {
      const messages = [{ role: 'user', content: '  How do I plant corn?  ' }];
      expect(queryService.pickUserText(messages, undefined)).toBe('How do I plant corn?');
    });
  });

  describe('buildConversationTurns', () => {
    it('carries the prior dialogue and excludes the current question', () => {
      const messages = [
        { role: 'user', content: 'first question' },
        { role: 'assistant', content: 'first answer' },
        { role: 'user', content: 'the current question' }
      ];
      expect(queryService.buildConversationTurns(messages, { maxMessages: 8, maxChars: 12000 })).toEqual([
        { role: 'user', content: 'first question' },
        { role: 'assistant', content: 'first answer' }
      ]);
    });

    it('drops non-dialogue entries and non-string content', () => {
      const messages = [
        { role: 'system', content: 'hidden prompt' }, // never a turn
        { role: 'user', content: 'real prior turn' },
        { role: 'assistant', content: '' }, // empty content
        { role: 'assistant', content: 42 }, // non-string
        { role: 'user', content: 'the current question' }
      ];
      expect(queryService.buildConversationTurns(messages, { maxMessages: 8, maxChars: 12000 })).toEqual([
        { role: 'user', content: 'real prior turn' }
      ]);
    });

    it('keeps the most recent within the message bound', () => {
      const messages = Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `c${i}`
      }));
      messages.push({ role: 'user', content: 'the current question' });
      const turns = queryService.buildConversationTurns(messages, { maxMessages: 8, maxChars: 12000 });
      expect(turns).toHaveLength(8);
      // the LAST kept prior turn is c11 — the message immediately before the question
      expect(turns[turns.length - 1].content).toBe('c11');
    });

    it('the most recent turn survives a char drain — the floor', () => {
      // the same floor the service's apply_turn_bounds keeps: a single
      // oversized turn must not erase the whole history
      const turns = queryService.buildConversationTurns(
        [
          { role: 'user', content: 'L'.repeat(12000) },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: 'the current question' }
        ],
        { maxMessages: 8, maxChars: 12000 }
      );
      expect(turns).toEqual([{ role: 'assistant', content: 'ok' }]);
    });

    it('drops from the oldest end when the chars bound is exceeded', () => {
      // The chars rule mirrored from the service's apply_turn_bounds: keep the
      // most recent, then drop from the OLDEST end while the total content
      // characters exceed the bound. The last user entry is the current
      // question (excluded), so the huge turn here is a PRIOR turn.
      const messages = [
        { role: 'user', content: 'L'.repeat(12000) },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'the current question' }
      ];
      expect(queryService.buildConversationTurns(messages, { maxMessages: 8, maxChars: 12000 })).toEqual([
        { role: 'assistant', content: 'ok' }
      ]);
    });
  });

  describe('turnsBounds', () => {
    it('defaults to 8 messages / 12000 chars when the env is unset', () => {
      const savedMessages = process.env.AGENT_TURNS_MAX_MESSAGES;
      const savedChars = process.env.AGENT_TURNS_MAX_CHARS;
      delete process.env.AGENT_TURNS_MAX_MESSAGES;
      delete process.env.AGENT_TURNS_MAX_CHARS;
      try {
        expect(queryService.turnsBounds()).toEqual({ maxMessages: 8, maxChars: 12000 });
      } finally {
        if (savedMessages !== undefined) process.env.AGENT_TURNS_MAX_MESSAGES = savedMessages;
        if (savedChars !== undefined) process.env.AGENT_TURNS_MAX_CHARS = savedChars;
      }
    });

    it('reads the env knobs when set', () => {
      process.env.AGENT_TURNS_MAX_MESSAGES = '4';
      process.env.AGENT_TURNS_MAX_CHARS = '900';
      try {
        expect(queryService.turnsBounds()).toEqual({ maxMessages: 4, maxChars: 900 });
      } finally {
        delete process.env.AGENT_TURNS_MAX_MESSAGES;
        delete process.env.AGENT_TURNS_MAX_CHARS;
      }
    });

    it('a read below one falls back to the default — the service-side contract', () => {
      // "0" must not drain the dialogue: the service honours its default for
      // a sub-1 read, and the pre-trim mirrors that contract.
      process.env.AGENT_TURNS_MAX_MESSAGES = '0';
      process.env.AGENT_TURNS_MAX_CHARS = '0';
      try {
        expect(queryService.turnsBounds()).toEqual({ maxMessages: 8, maxChars: 12000 });
      } finally {
        delete process.env.AGENT_TURNS_MAX_MESSAGES;
        delete process.env.AGENT_TURNS_MAX_CHARS;
      }
    });
  });

  describe('agentRunTurns', () => {
    it('pairs the assembler with the deployment bounds — concrete output, not mock echoes', () => {
      // The wrapper is the ONE thing a run-body site calls; if it paired the
      // assembler with wrong bounds (or returned nothing), every run body
      // would carry a silently wrong history. Concrete expectation over the
      // real chain: bounds 2/12000 keep the MOST RECENT two turns.
      const savedMessages = process.env.AGENT_TURNS_MAX_MESSAGES;
      const savedChars = process.env.AGENT_TURNS_MAX_CHARS;
      process.env.AGENT_TURNS_MAX_MESSAGES = '2';
      delete process.env.AGENT_TURNS_MAX_CHARS;
      try {
        const turns = queryService.agentRunTurns([
          { role: 'user', content: 'oldest' },
          { role: 'assistant', content: 'middle' },
          { role: 'user', content: 'newer' },
          { role: 'assistant', content: 'newest' },
          { role: 'user', content: 'the current question' }
        ]);
        expect(turns).toEqual([
          { role: 'user', content: 'newer' },
          { role: 'assistant', content: 'newest' }
        ]);
      } finally {
        if (savedMessages !== undefined) process.env.AGENT_TURNS_MAX_MESSAGES = savedMessages;
        else delete process.env.AGENT_TURNS_MAX_MESSAGES;
        if (savedChars !== undefined) process.env.AGENT_TURNS_MAX_CHARS = savedChars;
      }
    });
  });
});

describe('the non-stream entry serves the agentic branch', () => {
  it('mints the doc and completes it through the run leg, never the legacy worker', async () => {
    mockDb.query.mockResolvedValue(createMockCursor([]));
    jest.spyOn(queryService, 'resolveFanoutPosture').mockResolvedValue(legacyPosture());
    axios.post.mockResolvedValue({
      status: 200,
      headers: {},
      data: seamStream([
        envelope('run_started', { question: 'q' }, { seq: 0 }),
        envelope('text_message_content', { text: 'Hello world.' }, { seq: 1 }),
        envelope('run_finished', { outcome: 'answered' }, { seq: 2 }),
        { usage_record: USAGE_RECORD }
      ])
    });
    const result = await queryService.createQuery(createMockQueryData());
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(axios.post.mock.calls[0][0]).toBe('http://agent-service:8010/v1/runs');
    expect(result.response).toBe('Hello world.');
    // The doc was minted first and completed through the ONE tail.
    expect(mockQueriesCollection.save).toHaveBeenCalled();
    expect(mockQueriesCollection.update).toHaveBeenCalledWith(
      'query-1',
      expect.objectContaining({ isAnswered: true, response: 'Hello world.' }),
      { returnNew: true }
    );
  });
});

// ============================================================
// The agent CallerContext builder: the REAL method (the graph-set
// rule is one home shared with the fan-out carrier; the repos mapping
// enforces the contract's own invariant — a repo may never name a graph
// outside the authorized set, and may appear once).
// ============================================================
describe('buildAgentCallerContext (story 2.4)', () => {
  const queryData = {
    userId: 'user-1',
    context: { serviceLabels: ['taxes', 'taxes', '', 42, 'health'] }
  };

  it('a null posture (no bearer / failed resolution) requests NOTHING', () => {
    // The posture could not be read. ADR agentic-017 D15: the fail-open is
    // DELETED — the request names no corpus, so the agent refuses the run
    // (an empty request is an empty intersection — ADR agentic-017 D9).
    // The legacy corpus is never a fallback for a scope that could not be
    // read.
    // The context carries a REQUEST and no identity (#2502): the builder
    // builds NO identity — toEqual pins the exact shape, so a user_id key
    // here would fail this expectation.
    expect(queryService.buildAgentCallerContext(queryData, null)).toEqual({
      requested_graph_names: [],
      requested_repos: [],
      requested_labels: ['taxes', 'health']
    });
  });

  it('hybrid engaged: the legacy graph is requested first, the OKF graphs after', () => {
    const posture = {
      available: true,
      postureUnknown: false,
      mode: 'hybrid',
      engaged: true,
      authorizedGraphs: ['OKF_a_v1', 'OKF_b_v2'],
      legacyGraph: 'GRAPH',
      authz: { repos: [{ repo_id: 'r1', graph_name: 'OKF_a_v1' }] }
    };
    const context = queryService.buildAgentCallerContext(queryData, posture);
    expect(context.requested_graph_names).toEqual(['GRAPH', 'OKF_a_v1', 'OKF_b_v2']);
    expect(context.requested_repos).toEqual([{ repo_id: 'r1', graph_name: 'OKF_a_v1' }]);
  });

  it('okf_only engaged: the legacy graph is never requested', () => {
    const posture = {
      available: true,
      postureUnknown: false,
      mode: 'okf_only',
      engaged: true,
      authorizedGraphs: ['OKF_a_v1'],
      legacyGraph: 'GRAPH',
      authz: { repos: [] }
    };
    expect(queryService.buildAgentCallerContext(queryData, posture).requested_graph_names).toEqual(['OKF_a_v1']);
  });

  it('a repo row naming a graph outside the requested set is dropped', () => {
    const posture = {
      available: true,
      postureUnknown: false,
      mode: 'okf_only',
      engaged: true,
      authorizedGraphs: ['OKF_a_v1'],
      legacyGraph: 'GRAPH',
      authz: {
        repos: [
          { repo_id: 'r-in', graph_name: 'OKF_a_v1' },
          { repo_id: 'r-out', graph_name: 'OKF_not_requested' }
        ]
      }
    };
    expect(queryService.buildAgentCallerContext(queryData, posture).requested_repos).toEqual([
      { repo_id: 'r-in', graph_name: 'OKF_a_v1' }
    ]);
  });

  it('a duplicate repo_id appears once (the first row wins)', () => {
    const posture = {
      available: true,
      postureUnknown: false,
      mode: 'okf_only',
      engaged: true,
      authorizedGraphs: ['OKF_a_v1'],
      legacyGraph: 'GRAPH',
      authz: {
        repos: [
          { repo_id: 'r-in', graph_name: 'OKF_a_v1' },
          { repo_id: 'r-in', graph_name: 'OKF_a_v1' }
        ]
      }
    };
    expect(queryService.buildAgentCallerContext(queryData, posture).requested_repos).toEqual([
      { repo_id: 'r-in', graph_name: 'OKF_a_v1' }
    ]);
  });

  it('an unengaged hybrid posture requests the legacy corpus (the corpus that answers)', () => {
    const posture = {
      available: true,
      postureUnknown: false,
      mode: 'hybrid',
      engaged: false,
      authorizedGraphs: [],
      legacyGraph: 'GRAPH',
      authz: null
    };
    const context = queryService.buildAgentCallerContext(queryData, posture);
    expect(context.requested_graph_names).toEqual(['GRAPH']);
    expect(context.requested_repos).toEqual([]);
  });

  it('the legacy mode requests the legacy corpus (the deployment has no OKF tier)', () => {
    const posture = {
      available: true,
      postureUnknown: false,
      mode: 'legacy',
      engaged: false,
      authorizedGraphs: [],
      legacyGraph: 'GRAPH',
      authz: null
    };
    expect(queryService.buildAgentCallerContext(queryData, posture).requested_graph_names).toEqual(['GRAPH']);
  });

  it('the okf_only mode requests nothing while the fan-out is not engaged', () => {
    // okf_only EXCLUDES the legacy corpus by definition — the mode says
    // "only the OKF repos". With no serving repo there is nothing to
    // request, and the agent refuses the run (an empty request is an
    // empty intersection — ADR agentic-017 D9), never answering from a
    // corpus nobody named.
    const posture = {
      available: true,
      postureUnknown: false,
      mode: 'okf_only',
      engaged: false,
      authorizedGraphs: ['OKF_a_v1'],
      legacyGraph: 'GRAPH',
      authz: null
    };
    expect(queryService.buildAgentCallerContext(queryData, posture).requested_graph_names).toEqual([]);
  });

  it('a posture that could NOT be read requests NOTHING', () => {
    // The resolver's own outage synthesis: the deployment's posture was
    // unreadable (the upstream unreachable, a garbled body), so the
    // composition carries a LOCAL default — `mode: 'legacy'` — and says so
    // with `postureUnknown`. Reading it as a posture answers the run from
    // the legacy corpus: the fail-open ADR agentic-017 D15 deletes
    // (#2544). A posture that could not be read names NO graph.
    const posture = {
      available: true,
      mode: 'legacy',
      engaged: false,
      postureUnknown: true,
      authorizedGraphs: [],
      legacyGraph: 'GRAPH',
      authz: null
    };
    const context = queryService.buildAgentCallerContext(queryData, posture);
    expect(context.requested_graph_names).toEqual([]);
    expect(context.requested_repos).toEqual([]);
  });

  it('a posture that does not say it was read requests NOTHING', () => {
    // The guard is fail-closed by default: only an EXPLICIT
    // `postureUnknown: false` says the posture was read. A posture that
    // omits the flag (a producer that forgot it, a refactor that dropped
    // it) names no corpus — a scope that could not be read is never a
    // wider one. Without this case the polarity could be flipped back to
    // the permissive form with a green suite.
    const posture = {
      available: true,
      mode: 'legacy',
      engaged: false,
      authorizedGraphs: [],
      legacyGraph: 'GRAPH',
      authz: null
    };
    expect(queryService.buildAgentCallerContext(queryData, posture).requested_graph_names).toEqual([]);
  });

  it('a posture without a bearer requests NOTHING', () => {
    // No bearer: the authz endpoints are unreachable for such a caller, so
    // the posture carries the legacy default instead of a read scope. It
    // names no corpus — the request is refused, never answered from the
    // legacy corpus.
    const posture = {
      available: false,
      mode: 'legacy',
      engaged: false,
      postureUnknown: false,
      authorizedGraphs: [],
      legacyGraph: 'GRAPH',
      authz: null
    };
    const context = queryService.buildAgentCallerContext(queryData, posture);
    expect(context.requested_graph_names).toEqual([]);
    expect(context.requested_repos).toEqual([]);
  });
});

describe('the posture resolution → the agent scope (the producer seam)', () => {
  // The posture is DERIVED from the client's composition here, never
  // hand-built: a hand-built posture keeps passing even when the
  // resolution stops consulting the client's last-known-good vocabulary —
  // the exact regression the correction exists to close.
  it("the last-known-good copy reaches the agent scope (the deployment's own mode)", async () => {
    jest.spyOn(retrievalConfigClient, 'getRetrievalConfig').mockResolvedValue({
      config: { mode: 'hybrid' },
      source: 'bff-last-known-good',
      synthesis_reason: 'upstream_unreachable',
      engaged: false,
      serving_graph_count: 0,
      serving_graphs: [],
      warnings: []
    });
    const posture = await queryService.resolveFanoutPosture({ authorization: 'Bearer x' }, { queryId: 'q1' });

    expect(posture.postureUnknown).toBe(true);
    expect(posture.postureFromLastKnownGood).toBe(true);
    // The DEPLOYMENT's mode travelled through the resolution — not the
    // client's local default (`legacy`), which names the same graph.
    expect(posture.mode).toBe('hybrid');
    expect(queryService.buildAgentCallerContext({ context: {} }, posture).requested_graph_names).toEqual(['GRAPH']);
  });

  it('the last-known-good copy of an okf_only deployment names NOTHING', async () => {
    // The copy carries the mode, not the serving set: an `okf_only`
    // deployment's copy names no graph (the mode excludes the legacy
    // corpus by definition), so the run is refused — the exception never
    // widens a deployment's scope.
    jest.spyOn(retrievalConfigClient, 'getRetrievalConfig').mockResolvedValue({
      config: { mode: 'okf_only' },
      source: 'bff-last-known-good',
      synthesis_reason: 'upstream_unreachable',
      engaged: false,
      serving_graph_count: 0,
      serving_graphs: [],
      warnings: []
    });
    const posture = await queryService.resolveFanoutPosture({ authorization: 'Bearer x' }, { queryId: 'q2' });

    expect(posture.postureUnknown).toBe(true);
    expect(posture.postureFromLastKnownGood).toBe(true);
    expect(posture.mode).toBe('okf_only');
    expect(queryService.buildAgentCallerContext({ context: {} }, posture).requested_graph_names).toEqual([]);
  });

  it('the plain local default reaches the agent scope (nothing)', async () => {
    jest.spyOn(retrievalConfigClient, 'getRetrievalConfig').mockResolvedValue({
      config: { mode: 'legacy' },
      source: 'bff-fail-closed-default',
      synthesis_reason: 'upstream_unreachable',
      engaged: false,
      serving_graph_count: 0,
      serving_graphs: [],
      warnings: []
    });
    const posture = await queryService.resolveFanoutPosture({ authorization: 'Bearer x' }, { queryId: 'q3' });

    expect(posture.postureUnknown).toBe(true);
    expect(posture.postureFromLastKnownGood).toBe(false);
    expect(queryService.buildAgentCallerContext({ context: {} }, posture).requested_graph_names).toEqual([]);
  });

  it('a caller with no bearer reaches the agent scope (nothing)', async () => {
    // The resolver's own no-bearer branch: no bearer means no per-caller
    // scope could be resolved, and the posture carries the legacy default
    // instead of a read scope.
    const posture = await queryService.resolveFanoutPosture({}, { queryId: 'q4' });

    expect(posture.available).toBe(false);
    expect(queryService.buildAgentCallerContext({ context: {} }, posture).requested_graph_names).toEqual([]);
  });

  it('an unknown posture emits ONE fanout_warning carrying posture_unknown', async () => {
    const { logger } = require('../../shared-lib');
    jest.spyOn(retrievalConfigClient, 'getRetrievalConfig').mockResolvedValue({
      config: { mode: 'legacy' },
      source: 'bff-fail-closed-default',
      synthesis_reason: 'upstream_unreachable',
      engaged: false,
      serving_graph_count: 0,
      serving_graphs: [],
      warnings: []
    });
    await queryService.resolveFanoutPosture({ authorization: 'Bearer x' }, { queryId: 'q5' });
    const warnings = logger.warn.mock.calls.filter(([message]) => message === 'QueryService.fanout_warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0][1].fanout.warning).toBe('posture_unknown');
  });

  it('a readable posture emits no fanout_warning', async () => {
    const { logger } = require('../../shared-lib');
    jest.spyOn(retrievalConfigClient, 'getRetrievalConfig').mockResolvedValue({
      config: { mode: 'legacy' },
      source: 'database',
      engaged: false,
      serving_graph_count: 0,
      serving_graphs: [],
      warnings: []
    });
    await queryService.resolveFanoutPosture({ authorization: 'Bearer x' }, { queryId: 'q6' });
    const warnings = logger.warn.mock.calls.filter(([message]) => message === 'QueryService.fanout_warning');
    expect(warnings).toHaveLength(0);
  });
});
