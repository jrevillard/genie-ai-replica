'use strict';

/**
 * The dashboard aggregate's SHAPE is decided by the database, not by the
 * service: a subquery yields an ARRAY, so the feedback stats and the user
 * stats came back as one-element arrays while every client — and the
 * service's own empty-data path — reads objects. The dashboard therefore
 * showed zero users and zero feedback whenever data existed (#2601). The
 * unit suite mocks the database and cannot observe that; this file runs
 * the real query against a real ArangoDB.
 *
 * The same file pins the WINDOW of the top-query average response time
 * (#2602): the inner loop averaged the response times of the same query
 * text over ALL history, so the number never answered the question the
 * requested window asks.
 *
 * It is SKIPPED unless ARANGO_TEST_URL points at a database:
 *
 *   ARANGO_TEST_URL=http://127.0.0.1:8529 npx jest __tests__/integration
 *
 * An authenticated database takes ARANGO_TEST_USER and ARANGO_TEST_PASSWORD
 * (the deployment's own credentials):
 *
 *   ARANGO_TEST_URL=https://arango:8529 ARANGO_TEST_USER=root \
 *   ARANGO_TEST_PASSWORD=… npx jest __tests__/integration
 *
 * The suite has no database of its own: the CI job points ARANGO_TEST_URL
 * at the job's own ArangoDB service container, and this test creates its
 * OWN throwaway database and drops it afterwards — it never touches the
 * one the application uses.
 */

jest.mock('dotenv', () => ({ config: jest.fn() }));

// Delegate the barrel surface to the central mock (same pattern as the
// tree suite): one home for logger / dbService, so a barrel-surface
// change cannot drift this suite away from the rest.
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

// The dashboard localizes the category names through this service; the
// aggregate under test carries no category, so the surface is stubbed to
// an empty tree.
jest.mock('../../services/service-category-service', () => ({
  init: jest.fn().mockResolvedValue(undefined),
  getAllCategoriesWithServices: jest.fn().mockResolvedValue([]),
  getCategoryTranslations: jest.fn().mockResolvedValue([])
}));

const {
  WAIT_BUDGET_MS,
  HOOK_TIMEOUT_MS,
  authHeader,
  waitForServer,
  recreateDatabase,
  dropDatabase,
  databaseConfig
} = require('./helpers/arango');

const TEST_URL = process.env.ARANGO_TEST_URL;
const TEST_USER = process.env.ARANGO_TEST_USER || '';
const TEST_PASSWORD = process.env.ARANGO_TEST_PASSWORD || '';
const DB_NAME = 'genie_dashboard_analytics_test';

// The HTTP calls (creating a database, creating a collection) carry the
// same credentials the driver does.
const AUTH = authHeader(TEST_USER, TEST_PASSWORD);

const describeWithDatabase = TEST_URL ? describe : describe.skip;

// The window the dashboard is asked about, and the documents that answer
// it: two queries of the SAME text inside the window, one query of the
// same text OUTSIDE it, and two feedback rows inside the window.
const WINDOW_START = '2026-06-01T00:00:00.000Z';
const WINDOW_END = '2026-06-30T23:59:59.999Z';
const QUERY_TEXT = 'How do I register?';

const ANALYTICS_DOCS = [
  {
    type: 'query',
    userId: 'u1',
    timestamp: '2026-06-10T12:00:00.000Z',
    data: { text: QUERY_TEXT, responseTime: 100, isAnswered: true }
  },
  {
    type: 'query',
    userId: 'u2',
    timestamp: '2026-06-11T12:00:00.000Z',
    data: { text: QUERY_TEXT, responseTime: 200, isAnswered: true }
  },
  // Outside the window: it enters neither the counts, nor the active-user
  // count, nor the average response time.
  {
    type: 'query',
    userId: 'u3',
    timestamp: '2026-01-05T12:00:00.000Z',
    data: { text: QUERY_TEXT, responseTime: 5000, isAnswered: true }
  },
  { type: 'feedback', timestamp: '2026-06-12T12:00:00.000Z', data: { rating: 5 } },
  { type: 'feedback', timestamp: '2026-06-13T12:00:00.000Z', data: { rating: 1 } }
];

async function seed(db) {
  await db.collection('analytics').create({ type: 2 });
  await db.collection('analytics').saveAll(ANALYTICS_DOCS);
}

describeWithDatabase('the dashboard aggregate (against a real ArangoDB)', () => {
  let db;
  let analyticsService;

  beforeAll(async () => {
    // The CI service container is RUNNING long before ArangoDB serves:
    // the suite waits for the server, not for the container.
    await waitForServer(TEST_URL, AUTH, WAIT_BUDGET_MS);
    // Loaded HERE and not at the top of the file: a SKIPPED suite must
    // not open a connection, and the driver keeps one open until it is
    // closed.
    const { Database } = require('arangojs');
    analyticsService = require('../../services/analytics-service');
    // The database is created over the HTTP API (arangojs 8's Database
    // binds to an existing one) and dropped in afterAll: a database
    // left behind by an interrupted run is dropped first, both halves
    // checked (the shared helper).
    await recreateDatabase(TEST_URL, DB_NAME, AUTH);
    db = new Database(databaseConfig(TEST_URL, DB_NAME, TEST_USER, TEST_PASSWORD));
    await seed(db);
    // The service is a singleton whose init() would dial the configured
    // ArangoDB; the test hands it THIS database instead.
    analyticsService.db = db;
    analyticsService.initialized = true;
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    // The database is dropped over the HTTP API (arangojs 8's Database
    // binds to an existing one).
    try {
      await dropDatabase(TEST_URL, DB_NAME, AUTH);
    } finally {
      // The driver's connection is closed: an open one keeps the test
      // process alive after the run — closed even when the drop fails.
      if (db) {
        db.close();
      }
    }
  }, HOOK_TIMEOUT_MS);

  const dashboard = () => analyticsService.getDashboardAnalytics(WINDOW_START, WINDOW_END);

  it('returns the feedback stats as an object, not a one-element array', async () => {
    const result = await dashboard();
    expect(Array.isArray(result.feedback)).toBe(false);
    expect(result.feedback.total).toBe(2);
    expect(result.feedback.positive).toBe(1);
    expect(result.feedback.negative).toBe(1);
    expect(result.feedback.neutral).toBe(0);
    expect(result.feedback.positivePercentage).toBe(50);
  });

  it('returns the user stats as an object, not a one-element array', async () => {
    const result = await dashboard();
    expect(Array.isArray(result.users)).toBe(false);
    // Two of the three query rows are inside the window, and they carry
    // two distinct users.
    expect(result.users.activeCount).toBe(2);
  });

  it('averages the response times of the window, not of all history', async () => {
    const result = await dashboard();
    expect(result.queries.total).toBe(2);
    expect(result.topQueries).toHaveLength(1);
    expect(result.topQueries[0].count).toBe(2);
    // (100 + 200) / 2 — the out-of-window 5000 ms row of the same text
    // must not enter the average.
    expect(result.topQueries[0].avgTime).toBe(150);
  });
});
