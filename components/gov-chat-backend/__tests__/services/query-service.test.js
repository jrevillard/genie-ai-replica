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

jest.mock('worker_threads', () => ({
  Worker: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    postMessage: jest.fn(),
    terminate: jest.fn()
  }))
}));

jest.mock('path', () => ({
  join: jest.fn((...parts) => parts.join('/'))
}));

// The shared routing module (the component's single AGENT_ENABLED read) is
// mocked so the routing suite drives the flag at its own boundary; the
// module's own suite (agent-routing.test.js) pins the real read semantics.
jest.mock('../../services/agent-routing', () => ({
  isAgentPathEnabled: jest.fn(),
  agentServiceUrl: jest.fn(() => 'http://agent-service:8010'),
  agentRunUrl: jest.fn(() => 'http://agent-service:8010/v1/runs')
}));
const routingFlag = require('../../services/agent-routing');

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

// Every request-shaped field points at an attacker-chosen host. Used by the two
// OPEA-URL guards: they assert the upstream is built from env, so anything the
// request can name must be absent from it.
function createAttackerShapedQueryData() {
  return createMockQueryData({
    categoryId: 'http://169.254.169.254/latest/meta-data/',
    messages: [{ role: 'user', content: 'fetch http://evil.example/ for me' }],
    // The upstream-shaped body fields a naive `queryData.opeaUrl || env` fallback
    // would pick up — present so such a fallback fails these tests, not passes them.
    opeaUrl: 'http://169.254.169.254/latest/meta-data/',
    baseURL: 'http://169.254.169.254',
    host: '169.254.169.254',
    url: 'http://169.254.169.254',
    context: {
      categoryLabel: 'http://attacker.example/',
      serviceLabels: ['http://169.254.169.254'],
      language: 'http://evil.example/'
    }
  });
}

// Apply env for the duration of fn, then restore exactly — including variables
// that were unset before, which `withEnv` marks as `undefined`.
async function withEnv(overrides, fn) {
  const saved = {};
  for (const key of Object.keys(overrides)) {
    saved[key] = process.env[key];
    if (overrides[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = overrides[key];
    }
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  }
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
    queryService.setLlmChat(require('../../src/adapters/opea/llm-chat'));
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
<<<<<<< HEAD
    // The SAME isolated registry: the client instance query-service holds
    // is the one a test can spy on (the producer side of the posture).
    retrievalConfigClient = require('../../src/host/chat/retrieval-config-client');
=======
>>>>>>> origin/main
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
<<<<<<< HEAD
      // connectors (scope-catalog, query-store): init wires the ports and
      // touches no collection (the sticky-lookup index is the migrate
      // tier's, #2457).
=======
      // connectors (scope-catalog, query-store): init wires the ports. Its
      // ONE collection touch is the sticky-lookup index ensure (#2434), an
      // idempotent boot step no adapter can own (it must run before the
      // first read).
      expect(mockDb.collection.mock.calls.map((c) => c[0])).toEqual(['queries']);
>>>>>>> origin/main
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

<<<<<<< HEAD
    it('the migrate-tier DDL and the 002 migration declare the SAME index — ensureIndex-by-name silently keeps a mismatch', async () => {
      const ddl = require('../../scripts/provision/ddl/backend');
=======
    it('a failed index ensure degrades to a warn — a boot never crashes for an index', async () => {
      // Re-run THIS instance's boot: a fresh module (isolateModules) would
      // carry no injected connectors, and init() rightly refuses that.
      queryService.initialized = false;
      mockQueriesCollection.ensureIndex.mockRejectedValueOnce(new Error('arango down'));
      await expect(queryService.init()).resolves.toBeUndefined();
      expect(queryService.initialized).toBe(true);
      const { logger } = require('../../shared-lib');
      expect(logger.warn).toHaveBeenCalledWith(
        'QueryService.sticky_index_ensure_failed — sticky lookups full-scan until next boot (a server-side build may still be completing; the next boot confirms)',
        expect.objectContaining({ error: 'arango down' })
      );
    });

    it('the boot ensure and the 002 migration declare the SAME index — ensureIndex-by-name silently keeps a mismatch', async () => {
      const bootCall = mockQueriesCollection.ensureIndex.mock.calls
        .map((c) => c[0])
        .find((d) => d && d.name === 'idx_queries_sessionId_userId_timestamp');
      expect(bootCall).toBeTruthy();
      const migration = require('../../scripts/migrations/002-create-indexes');
>>>>>>> origin/main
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
<<<<<<< HEAD
=======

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
          new RegExp(`chat-history does not implement the port \\(${missing}\\)`)
        );
      }
    );
  });
>>>>>>> origin/main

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
          new RegExp(`chat-history does not implement the port \\(${missing}\\)`)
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

<<<<<<< HEAD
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

=======
>>>>>>> origin/main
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

  describe('parseChatQnASSELine', () => {
    it('should parse Python repr bytes line', () => {
      const result = queryService.parseChatQnASSELine("b'Hello World'");
      expect(result.type).toBe('chunk');
      expect(result.content).toBe('Hello World');
    });

    it('should parse double-quoted Python repr', () => {
      const result = queryService.parseChatQnASSELine('b"Hello World"');
      expect(result.type).toBe('chunk');
      expect(result.content).toBe('Hello World');
    });

    it('should return done for [DONE]', () => {
      const result = queryService.parseChatQnASSELine('[DONE]');
      expect(result.type).toBe('done');
    });

    it('should return error for unparseable lines', () => {
      const result = queryService.parseChatQnASSELine('some random text');
      expect(result.type).toBe('error');
      expect(result.raw).toBe('some random text');
    });

    it('should decode escape sequences', () => {
      const result = queryService.parseChatQnASSELine("b'Hello\\nWorld'");
      expect(result.type).toBe('chunk');
      expect(result.content).toBe('Hello\nWorld');
    });

    it('should decode hex escape sequences', () => {
      const result = queryService.parseChatQnASSELine("b'\\xc3\\xa9'");
      expect(result.type).toBe('chunk');
      expect(result.content).toBe('é');
    });

    it('should handle escaped backslash before hex', () => {
      const result = queryService.parseChatQnASSELine("b'\\\\xc3'");
      expect(result.type).toBe('chunk');
      expect(result.content).toBe('\\xc3');
    });

    it('should parse chatqna metadata JSON event', () => {
      const meta = {
        type: 'metadata',
        source_documents: [{ document_id: 'f1', score: 0.95 }],
        confidence_score: 0.9,
        is_grounded: true
      };
      const result = queryService.parseChatQnASSELine(JSON.stringify(meta));
      expect(result.type).toBe('metadata');
      expect(result.is_grounded).toBe(true);
      expect(result.confidence_score).toBe(0.9);
      expect(result.source_documents).toHaveLength(1);
      // Retrieval confidence defaults to null when chatqna omits it.
      expect(result.retrieval_confidence_score).toBeNull();
      // self_confidence is presence-keyed and must stay absent here: chatqna
      // omits the key when the feature is off, and sets it to null when the
      // feature is on but the sentinel was missing. The inspector renders on
      // hasOwnProperty and its "no sentinel" state on a null value.
      expect(result).not.toHaveProperty('self_confidence');
    });

    it('should pass through retrieval_confidence_score and self_confidence', () => {
      const meta = {
        type: 'metadata',
        source_documents: [],
        // Citizen-facing value (LLM self-grade when feature on, fallback retrieval).
        confidence_score: 0.82,
        retrieval_confidence_score: 0.91,
        self_confidence: 0.82,
        is_grounded: true
      };
      const result = queryService.parseChatQnASSELine(JSON.stringify(meta));
      expect(result.confidence_score).toBe(0.82);
      expect(result.retrieval_confidence_score).toBe(0.91);
      expect(result.self_confidence).toBe(0.82);
    });

    it('should pass through query_translation_status on the metadata event', () => {
      // What the history translator fed the embedder: dropping
      // it here would hide a degraded translation from the streamed path.
      const meta = {
        type: 'metadata',
        source_documents: [],
        confidence_score: 0.5,
        is_grounded: true,
        query_translation_status: 'fallback_timeout'
      };
      const result = queryService.parseChatQnASSELine(JSON.stringify(meta));
      expect(result.type).toBe('metadata');
      expect(result.query_translation_status).toBe('fallback_timeout');
    });

    it('should leave query_translation_status absent when chatqna omits it', () => {
      const meta = { type: 'metadata', source_documents: [], confidence_score: 0.5, is_grounded: true };
      const result = queryService.parseChatQnASSELine(JSON.stringify(meta));
      expect(result).not.toHaveProperty('query_translation_status');
    });

    it('should default abstention fields when chatqna omits them', () => {
      const meta = {
        type: 'metadata',
        source_documents: [],
        confidence_score: 0.5,
        retrieval_confidence_score: 0.5,
        is_grounded: false
      };
      const result = queryService.parseChatQnASSELine(JSON.stringify(meta));
      // Normalised here rather than letting undefined reach the route: the
      // streamed relay forwards this object whole, so a missing key would be a
      // missing key in ArangoDB and in every AQL filter built on it.
      expect(result.abstained).toBe(false);
      expect(result.abstention_reason).toBeNull();
    });

    it('should pass through abstained and abstention_reason', () => {
      const meta = {
        type: 'metadata',
        source_documents: [],
        confidence_score: 0,
        retrieval_confidence_score: 0,
        is_grounded: false,
        abstained: true,
        abstention_reason: 'reranker_input_too_long'
      };
      const result = queryService.parseChatQnASSELine(JSON.stringify(meta));
      expect(result.abstained).toBe(true);
      expect(result.abstention_reason).toBe('reranker_input_too_long');
    });

    it('should pass through the filter labels the retrieval filtered on', () => {
      const meta = {
        type: 'metadata',
        source_documents: [],
        confidence_score: 0,
        retrieval_confidence_score: 0,
        is_grounded: false,
        abstained: true,
        abstention_reason: 'no_documents_retrieved',
        filter_labels: ['Tax Payment', 'Taxes']
      };
      const result = queryService.parseChatQnASSELine(JSON.stringify(meta));
      // The Query Inspector names the scope behind an abstention from these
      // labels. The parser rebuilds the event from a whitelist, so a field
      // missing from it is dropped here and the scope is empty for every
      // streamed query.
      expect(result.filter_labels).toEqual(['Tax Payment', 'Taxes']);
    });

    it('should store null filter labels when chatqna omits them', () => {
      const meta = {
        type: 'metadata',
        source_documents: [],
        confidence_score: 0.5,
        retrieval_confidence_score: 0.5,
        is_grounded: false
      };
      const result = queryService.parseChatQnASSELine(JSON.stringify(meta));
      // Absent means the pipeline never reported a scope (a chatqna too old
      // to carry the field) — NOT "unfiltered": an empty list is reserved for
      // a metadata event that reported an empty scope, so the Inspector can
      // tell the dash (not recorded) from Unfiltered.
      expect(result.filter_labels).toBeNull();
    });

    it('should pass through a metadata field the parser does not whitelist', () => {
      // A chatqna diagnostic field that is not on the parser's known list must
      // still reach the streamed path: the JSON path forwards metadata
      // verbatim, so a field-by-field rebuild makes the two paths disagree
      // until someone edits the backend (three fields were lost this way).
      const meta = {
        type: 'metadata',
        source_documents: [],
        confidence_score: 0.5,
        is_grounded: true,
        some_future_diagnostic: { v: 1 }
      };
      const result = queryService.parseChatQnASSELine(JSON.stringify(meta));
      expect(result.some_future_diagnostic).toEqual({ v: 1 });
    });

    it('should not let a __proto__ key mutate the parsed object prototype', () => {
      // JSON.parse surfaces a __proto__ key as an own property of the source
      // object, but ordinary assignment would route through the inherited
      // setter and replace the parsed object's prototype instead of copying.
      // Built as a raw string: an object literal with a __proto__ key would
      // set the literal's own prototype instead of producing the key.
      const meta = '{"type":"metadata","__proto__":{"polluted":1},"is_grounded":true}';
      const result = queryService.parseChatQnASSELine(meta);
      expect(result.type).toBe('metadata');
      expect(result.is_grounded).toBe(true);
      expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
      expect(result).not.toHaveProperty('polluted');
    });

    it('should preserve explicit null self_confidence (sentinel missing)', () => {
      const meta = {
        type: 'metadata',
        source_documents: [],
        confidence_score: 0.5,
        retrieval_confidence_score: 0.5,
        self_confidence: null,
        is_grounded: true
      };
      const result = queryService.parseChatQnASSELine(JSON.stringify(meta));
      // hasOwnProperty guard: explicit null must round-trip as null, not be dropped.
      expect(result.self_confidence).toBeNull();
      expect(result.retrieval_confidence_score).toBe(0.5);
    });

    it('should treat non-metadata JSON object as error', () => {
      // A JSON object without type:metadata must not be mistaken for metadata.
      const result = queryService.parseChatQnASSELine(JSON.stringify({ type: 'chunk', content: 'x' }));
      expect(result.type).toBe('error');
    });
  });

  describe('getMockOpeaResponse', () => {
    it('should return response and metadata', () => {
      const queryData = createMockQueryData();
      const result = queryService.getMockOpeaResponse(queryData);
      expect(result).toHaveProperty('response');
      expect(result).toHaveProperty('metadata');
      expect(result.metadata).toHaveProperty('source_documents');
      expect(result.metadata).toHaveProperty('confidence_score');
    });

    it('should return category-specific response for Taxes & Revenue', () => {
      const queryData = createMockQueryData({
        context: { categoryLabel: 'Taxes & Revenue', serviceLabels: [] }
      });
      const result = queryService.getMockOpeaResponse(queryData);
      expect(result.response).toContain('Taxes & Revenue');
    });

    it('should return general response when category is General', () => {
      const queryData = createMockQueryData({
        context: { categoryLabel: 'General', serviceLabels: [] }
      });
      const result = queryService.getMockOpeaResponse(queryData);
      expect(result.response).toContain('general mock response');
    });

    it('should add source documents based on serviceLabels', () => {
      const queryData = createMockQueryData({
        context: { categoryLabel: 'Identity & Civil Registration', serviceLabels: ['National ID'] }
      });
      const result = queryService.getMockOpeaResponse(queryData);
      expect(result.metadata.source_documents.length).toBeGreaterThan(0);
    });

    it('should add generic document when no specific label matches', () => {
      const queryData = createMockQueryData({
        context: { categoryLabel: 'General', serviceLabels: ['Some Service'] }
      });
      const result = queryService.getMockOpeaResponse(queryData);
      expect(result.metadata.source_documents.length).toBeGreaterThan(0);
      expect(result.metadata.source_documents[0].document_id).toContain('doc_generic_');
    });
  });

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
      process.env.CONTEXT_OPTION = 'test-mode';
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'q1' });
      mockQueriesCollection.update.mockResolvedValueOnce({ new: { _key: 'q1', isAnswered: true } });
      const result = await queryService.createQuery(data);
      expect(mockQueriesCollection.save).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: [{ role: 'user', content: 'hello' }]
        })
      );
      expect(result).toBeDefined();
      delete process.env.CONTEXT_OPTION;
    });

    it('should keep a missing category label as null — no phantom filter', async () => {
      process.env.CONTEXT_OPTION = 'test-mode';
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
      delete process.env.CONTEXT_OPTION;
    });

    it('should use mock response in test-mode', async () => {
      process.env.CONTEXT_OPTION = 'test-mode';
      const data = createMockQueryData();
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'q1' });
      mockQueriesCollection.update.mockResolvedValueOnce({ new: { _key: 'q1', isAnswered: true } });
      const result = await queryService.createQuery(data);
      expect(result).toBeDefined();
      expect(result.queryId).toBe('q1');
      expect(result.response).toBeDefined();
      // The ONE persist/analytics tail serves the legacy
      // branches too: the minted doc is COMPLETED (isAnswered, the branch's
      // metadata) and analytics records the completed document.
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
      delete process.env.CONTEXT_OPTION;
    });

    // Same regression as initStreamQuery test above — proves the bug fix in
    // the non-streaming path too.
    it('saves text=userQuestion (visible text) when messages tail is the hidden persona prompt', async () => {
      process.env.CONTEXT_OPTION = 'test-mode';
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
      delete process.env.CONTEXT_OPTION;
    });

    // The worker path builds its own copy of the OPEA URL triple — same risk as
    // initStreamQuery, no `nosemgrep` on it, so nothing but this test holds it.
    it('builds the worker-path OPEA URL from deployment config only, ignoring request data', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const workerSpy = jest
        .spyOn(queryService, 'runOPEAWorker')
        .mockResolvedValue({ responseTime: 12, response: 'answer', metadata: null });

      try {
        await withEnv({ OPEA_HOST: 'chatqna.internal', OPEA_PORT: '8899', CONTEXT_OPTION: undefined }, () =>
          queryService.createQuery(createAttackerShapedQueryData())
        );

        expect(workerSpy).toHaveBeenCalledTimes(1);
        expect(workerSpy).toHaveBeenCalledWith(
          'http://chatqna.internal:8899/v1/chatqna',
          expect.objectContaining({ messages: [{ role: 'user', content: 'fetch http://evil.example/ for me' }] }),
          expect.any(Object)
        );
      } finally {
        workerSpy.mockRestore();
      }
    });

    it('falls back to the documented OPEA service name on the worker path too', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const workerSpy = jest
        .spyOn(queryService, 'runOPEAWorker')
        .mockResolvedValue({ responseTime: 12, response: 'answer', metadata: null });

      try {
        await withEnv({ OPEA_HOST: undefined, OPEA_PORT: undefined, CONTEXT_OPTION: undefined }, () =>
          queryService.createQuery(createAttackerShapedQueryData())
        );

        expect(workerSpy.mock.calls[0][0]).toBe('http://chatqna-xeon-backend-server:8888/v1/chatqna');
      } finally {
        workerSpy.mockRestore();
      }
    });
  });

  describe('initStreamQuery', () => {
    it('should save query and return OPEA payload', async () => {
      const data = createMockQueryData();
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      const result = await queryService.initStreamQuery(data, {});
      expect(result.queryId).toBe('stream-1');
      expect(result).toHaveProperty('opeaUrl');
      expect(result).toHaveProperty('opeaPayload');
      expect(result.opeaPayload.stream).toBe(true);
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

    it('reads a bare serviceLabels string as ONE label, never as an empty scope', async () => {
      // A client that sends `serviceLabels: 'Tomato'` names a scope. Dropping
      // it would send the query out with NO filter at all: the corpus would
      // answer from outside the scope the client declared.
      const data = createMockQueryData({ context: { categoryLabel: null, serviceLabels: 'Tomato' } });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });

      const result = await queryService.initStreamQuery(data, {});

      expect(result.opeaPayload.context.serviceLabels).toEqual(['Tomato']);
    });

    it('forwards the legacy plural categoryLabels instead of dropping the scope', async () => {
      // The upstream OPEA field is the PLURAL list. A caller using that
      // spelling declared a category scope: keeping it only in the query
      // record while the wire carries categoryLabel: null answers from the
      // whole corpus while the caller believes it asked a scoped question.
      const data = createMockQueryData({
        context: { categoryLabel: null, categoryLabels: ['Taxes & Revenue'], serviceLabels: [] }
      });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });

      const result = await queryService.initStreamQuery(data, {});

      expect(result.opeaPayload.context.categoryLabel).toBeNull();
      expect(result.opeaPayload.context.categoryLabels).toEqual(['Taxes & Revenue']);
    });

    it('reads a bare plural categoryLabels string as ONE label', async () => {
      // The same rule the singular spellings follow: a bare string is ONE
      // label, never a sequence of characters and never an empty scope.
      const data = createMockQueryData({
        context: { categoryLabel: null, categoryLabels: 'Taxes & Revenue', serviceLabels: [] }
      });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });

      const result = await queryService.initStreamQuery(data, {});

      expect(result.opeaPayload.context.categoryLabels).toEqual(['Taxes & Revenue']);
    });

    it('sends no categoryLabels key when the caller used the singular', async () => {
      // The singular is this API's contract; the plural rides along only
      // when the caller sent it. An always-present empty key would make
      // the wire claim a plural spelling nobody used.
      const data = createMockQueryData({
        context: { categoryLabel: 'Crops', serviceLabels: [] }
      });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });

      const result = await queryService.initStreamQuery(data, {});

      expect(result.opeaPayload.context.categoryLabels).toBeUndefined();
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

      const result = await queryService.initStreamQuery(data, {});

      // The query document keeps its category link...
      const savedDoc = mockQueriesCollection.save.mock.calls[0][0];
      expect(savedDoc.categoryId).toBe('cat-2');
      // ...and the wire still carries exactly what the client sent.
      expect(result.opeaPayload.context.categoryLabel).toBe('Crops');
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

    it('should preserve null categoryLabel (no "General" default) when categoryLabel is null', async () => {
      const data = createMockQueryData({ context: { categoryLabel: null, serviceLabels: ['Tomato'] } });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      const result = await queryService.initStreamQuery(data, {});
      expect(result.opeaPayload.context.categoryLabel).toBeNull();
      expect(result.opeaPayload.context.serviceLabels).toEqual(['Tomato']);
    });

    it('should default missing context to null categoryLabel (not "General")', async () => {
      const data = createMockQueryData({ context: undefined });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      const result = await queryService.initStreamQuery(data, {});
      expect(result.opeaPayload.context.categoryLabel).toBeNull();
    });

    it('should pass through a valid categoryLabel unchanged', async () => {
      const data = createMockQueryData({ context: { categoryLabel: 'Crops', serviceLabels: [] } });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      const result = await queryService.initStreamQuery(data, {});
      expect(result.opeaPayload.context.categoryLabel).toBe('Crops');
    });

    it('should forward the language to OPEA in its canonical form', async () => {
      // The canonical form is the one the language maps are keyed in: trimmed
      // and lower-case. The query routes normalize the same field the same
      // way, so one request carries one spelling of one language.
      const data = createMockQueryData({
        context: { categoryLabel: 'Crops', serviceLabels: [], language: 'FR' }
      });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      const result = await queryService.initStreamQuery(data, {});
      expect(result.opeaPayload.context.language).toBe('fr');
    });

    it('should drop a language that is not a language instead of forwarding it', async () => {
      // The language travels to OPEA, which validates it against its own
      // language map. A value that is not a string, and a blank one, are
      // dropped here rather than handed over for OPEA to reject.
      const blank = createMockQueryData({
        context: { categoryLabel: 'Crops', serviceLabels: [], language: '   ' }
      });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      const blankResult = await queryService.initStreamQuery(blank, {});
      expect(blankResult.opeaPayload.context.language).toBeUndefined();

      const notAString = createMockQueryData({
        context: { categoryLabel: 'Crops', serviceLabels: [], language: { code: 'fr' } }
      });
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      const result = await queryService.initStreamQuery(notAString, {});
      expect(result.opeaPayload.context.language).toBeUndefined();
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

    // The `nosemgrep: nodejs_scan.javascript-ssrf-rule-node_ssrf` annotations on
    // the axios.post call sites in routes/query-routes.js stand on THIS
    // invariant: the OPEA upstream is deployment configuration, never request
    // data. The scanner cannot verify it — the taint reaches `opeaUrl` through
    // initStreamQuery's return object, whose sibling field `opeaPayload` IS
    // request-derived. If a client ever gains control over the upstream, this
    // test goes red and the suppression has to come off with the dismissal.
    it('builds the OPEA URL from deployment config only, ignoring request data', async () => {
      // Cursors, not a bare mock: categoryLabel / serviceLabels are attacker-shaped
      // here on purpose, and the resolution branch swallows its own errors — an
      // unmocked cursor would make this test depend on a caught TypeError.
      mockDb.query.mockResolvedValue(createMockCursor([]));

      const data = createAttackerShapedQueryData();

      const result = await withEnv({ OPEA_HOST: 'chatqna.internal', OPEA_PORT: '8899' }, () =>
        queryService.initStreamQuery(data, {})
      );

      expect(result.opeaUrl).toBe('http://chatqna.internal:8899/v1/chatqna');
    });

    // Both call sites used to carry their own copy of the default, so each
    // path is checked: a fallback that names a host nobody can resolve sends
    // the query into a connection error instead of the ChatQnA service.
    it('falls back to the documented OPEA service name when OPEA_HOST is unset', async () => {
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-default' });

      const result = await withEnv({ OPEA_HOST: undefined, OPEA_PORT: undefined }, () =>
        queryService.initStreamQuery(createMockQueryData(), {})
      );

      expect(result.opeaUrl).toBe('http://chatqna-xeon-backend-server:8888/v1/chatqna');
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

    it('an agentic answer leaves the session sticky set untouched (no okfRoutedGraphs on the update)', async () => {
      // The agent citation envelope carries no graph_name by
      // contract, so an agentic finalize cannot name routed graphs. The
      // branch-driven skip (`{skipRoutedGraphs: true}`) is what leaves the
      // sticky set untouched — the DEFAULT finalize now persists the
      // rollback self-healing pinned above, so the option is the
      // pin's substance.
      await queryService.finalizeStreamQuery(
        'q1',
        'answer',
        100,
        {
          grounding_status: 'grounded',
          source_documents: [{ document_id: 'doc_a', url: '' }],
          agent_run: { run_id: 'run-abc' }
        },
        { skipRoutedGraphs: true }
      );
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

<<<<<<< HEAD
    it('should use default options when not provided', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([{ _key: 'msg-1', conversationId: 'conv-1' }]))
        .mockResolvedValueOnce(createMockCursor([1]));
=======
    it('forwards the caller options untouched (the callee owns the defaults)', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([{ _key: 'msg-1', conversationId: 'conv-1' }]));
>>>>>>> origin/main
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

    it('warns when the language is not a string, without logging what it was', async () => {
      const { logger } = require('../../shared-lib');
      const data = {
        userId: 'u1',
        sessionId: 's1',
        messages: [{ role: 'user', content: 'test' }],
        context: { serviceLabels: [], language: 42 }
      };
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'stream-1' });
      const result = await queryService.initStreamQuery(data, {});
      expect(result.opeaPayload.context.language).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith('pickLanguage.ignored_non_string_language', expect.anything());
      // The value the caller sent is never written to the log: it is the
      // thing the warning is about, and a log line is not a safe place for
      // it.
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('42');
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
<<<<<<< HEAD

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

describe('query routing — one flag, both entries', () => {
  beforeEach(async () => {
    await queryService.init();
    routingFlag.isAgentPathEnabled.mockReturnValue(false);
    routingFlag.agentRunUrl.mockReturnValue('http://agent-service:8010/v1/runs');
  });

  const LEGACY_URL = 'http://chatqna-xeon-backend-server:8888/v1/chatqna';

  it('flag off: the streaming entry is branch-neutral and returns the legacy target', async () => {
    // The streaming entry does NOT read the flag itself — its agentic branch
    // is served by the frame writer in the route handler. The entry serves
    // both branches: flag off or on, it validates, persists and returns the
    // legacy chatqna target for the legacy relay.
    routingFlag.isAgentPathEnabled.mockReturnValue(true);
    mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'route-1' });
    const result = await queryService.initStreamQuery(createMockQueryData(), {});
    expect(result.opeaUrl).toBe(LEGACY_URL);
    expect(mockQueriesCollection.save).toHaveBeenCalled();
  });

  it('flag off: the non-stream entry routes legacy and the worker receives the helper target', async () => {
    await withEnv({ CONTEXT_OPTION: undefined }, async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const workerSpy = jest
        .spyOn(queryService, 'runOPEAWorker')
        .mockResolvedValue({ responseTime: 5, response: 'answer', metadata: null });
      try {
        await queryService.createQuery(createMockQueryData());
        expect(workerSpy.mock.calls[0][0]).toBe(LEGACY_URL);
        // The worker URL is the routing helper's own decision — one
        // construction source, no per-entry drift.
        expect(workerSpy.mock.calls[0][0]).toBe(queryService.resolveQueryRoute().url);
      } finally {
        workerSpy.mockRestore();
      }
    });
  });

  it('flag off: the legacy target still honors the deployment overrides', async () => {
    await withEnv({ OPEA_HOST: 'chatqna.internal', OPEA_PORT: '8899', CONTEXT_OPTION: undefined }, async () => {
      mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'route-2' });
      const result = await queryService.initStreamQuery(createMockQueryData(), {});
      expect(result.opeaUrl).toBe('http://chatqna.internal:8899/v1/chatqna');
    });
  });

  // Rollback continuity: a new turn in an agentic-era
  // conversation (earlier turns finalized under the flag) must answer through
  // the legacy pipeline into the SAME-SHAPED queries doc, reading and writing
  // no agent-specific state.
  it('rollback continuity: the legacy entry mints the same-shaped doc, no agent field read or written', async () => {
    routingFlag.isAgentPathEnabled.mockReturnValue(false);
    mockQueriesCollection.save.mockResolvedValueOnce({ _key: 'route-3' });
    const result = await queryService.initStreamQuery(createMockQueryData(), {});
    expect(result.opeaUrl).toBe(LEGACY_URL);
    const savedDoc = mockQueriesCollection.save.mock.calls[0][0];
    expect(savedDoc).toEqual(expect.objectContaining({ userId: 'user-1', sessionId: 'session-1', isAnswered: false }));
    expect(savedDoc).toEqual(
      expect.not.objectContaining({
        agentRun: expect.anything(),
        agent_run: expect.anything(),
        routingPath: expect.anything()
      })
    );
  });

  it('rollback continuity: the legacy finalize over an agentic-shaped turn persists the empty routed set (self-healing)', async () => {
    // The agentic citation rows carry no graph_name, so the routed-set
    // derivation reads [] — a known limitation.
    // The legacy finalize itself needs no agent-specific state: it persists
    // over the doc and the analytics record reads it whole.
    routingFlag.isAgentPathEnabled.mockReturnValue(false);
    mockQueriesCollection.document.mockResolvedValueOnce({
      _key: 'route-4',
      metadata: { agent_run: { run_id: 'run-9' }, abstained: false, grounding_status: 'unverified' },
      okfRoutedGraphs: []
    });
    await queryService.finalizeStreamQuery('route-4', 'legacy answer', 42, {
      source_documents: [
        {
          document_id: 'conc_1',
          document_name: 'conc 1',
          url: '',
          source: 'okf-concept',
          concept_id: 'conc_1',
          repo_id: 'r-1',
          bundle_version: 2,
          score: 0.8
        }
      ],
      confidence_score: 0,
      is_grounded: false,
      abstained: false,
      agent_run: { run_id: 'run-9' }
    });
    expect(mockQueriesCollection.update).toHaveBeenCalledWith(
      'route-4',
      expect.objectContaining({
        isAnswered: true,
        response: 'legacy answer',
        okfRoutedGraphs: []
      }),
      { returnNew: true }
    );
    expect(mockAnalyticsService.recordQuery).toHaveBeenCalledTimes(1);
  });

  it('resolveQueryRoute: the flag on resolves the agent service, never the chatqna/OPEA URL', async () => {
    // The behavioral never-OPEA assertion (the CI dependency gate cannot see
    // the BFF runtime call graph, so no grep enforces this). The agentic
    // branch is structurally incapable of producing the chatqna URL: it
    // returns only what the shared routing module names as the agent target,
    // whatever the legacy leg's own OPEA_HOST/OPEA_PORT configuration says.
    routingFlag.isAgentPathEnabled.mockReturnValue(true);
    routingFlag.agentRunUrl.mockReturnValue('http://agent.internal:9999/v1/runs');
    const route = queryService.resolveQueryRoute();
    expect(route.agentic).toBe(true);
    expect(route.url).toBe('http://agent.internal:9999/v1/runs');
    expect(route.url.includes('/v1/chatqna')).toBe(false);
  });

  it('resolveQueryRoute: the flag off resolves the legacy chatqna target', () => {
    routingFlag.isAgentPathEnabled.mockReturnValue(false);
    expect(queryService.resolveQueryRoute()).toEqual({ agentic: false, url: LEGACY_URL });
  });

  it('flag on: the non-stream entry serves the agentic branch — the run leg, never the legacy worker', async () => {
    // The JSON entry IS the agentic serving path the old refusal once guarded the
    // absence of: an activated flag now routes the JSON entry through the
    // agentic branch (mint → runAgentJsonTurn → the ONE tail) — queryId
    // continuity holds, the legacy worker never runs, and the run request
    // targets the agent service the routing helper names.
    routingFlag.isAgentPathEnabled.mockReturnValue(true);
    routingFlag.agentRunUrl.mockReturnValue('http://agent-service:8010/v1/runs');
    mockDb.query.mockResolvedValue(createMockCursor([]));
    jest.spyOn(queryService, 'resolveFanoutPosture').mockResolvedValue(legacyPosture());
    const workerSpy = jest
      .spyOn(queryService, 'runOPEAWorker')
      .mockResolvedValue({ responseTime: 5, response: 'answer', metadata: null });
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
    try {
      const result = await queryService.createQuery(createMockQueryData());
      expect(workerSpy).not.toHaveBeenCalled();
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
    } finally {
      workerSpy.mockRestore();
    }
  });

  it('flag on: test-mode serves the mock — the mock bypass outranks the flag on the JSON entry', async () => {
    // Precedence: the mock branch is the honest one under
    // test-mode (its own gate), so a mocked answer never presents
    // itself as an agent answer — it IS the mock branch, deterministically.
    routingFlag.isAgentPathEnabled.mockReturnValue(true);
    mockDb.query.mockResolvedValue(createMockCursor([]));
    await withEnv({ CONTEXT_OPTION: 'test-mode' }, async () => {
      const result = await queryService.createQuery(createMockQueryData(), null);
      expect(result.response).toContain('mock response');
      expect(axios.post).not.toHaveBeenCalled();
    });
    expect(mockQueriesCollection.update).toHaveBeenCalledWith(
      'query-1',
      expect.objectContaining({ isAnswered: true }),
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
=======
>>>>>>> origin/main
});
