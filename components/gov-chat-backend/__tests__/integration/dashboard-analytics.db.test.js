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
 * It is SKIPPED unless ARANGO_TEST_URL points at a database
 * (ARANGO_TEST_USER / ARANGO_TEST_PASSWORD for an authenticated one):
 *
 *   ARANGO_TEST_URL=http://127.0.0.1:8529 npx jest __tests__/integration
 *
 * The lifecycle — wait for the server, own throwaway database, drop it —
 * lives in ./helpers/arango.js.
 */

jest.mock('dotenv', () => ({ config: jest.fn() }));

// Delegate the barrel surface to the central mock (same pattern as the
// tree suite): one home for logger / dbService, so a barrel-surface
// change cannot drift this suite away from the rest.
jest.mock('../../shared-lib', () => require('../mocks/shared-lib'), { virtual: true });

// The dashboard localizes the category names through this service; the
// aggregate under test carries no category, so the surface is stubbed to
// an empty tree (the shared stub, so the two analytics suites cannot
// drift).
jest.mock('../../src/host/catalog/service-category-service', () => require('../mocks/service-category-service'));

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
// it: two queries of the SAME text inside the window, two queries of the
// same text OUTSIDE it — one before the window and one after it — and
// three feedback rows, two inside the window and one after it.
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
  // count, nor the average response time. TWO such rows, one before the
  // window and one after it: the upper bound is only observable with a
  // row that falls on the far side of it.
  {
    type: 'query',
    userId: 'u3',
    timestamp: '2026-01-05T12:00:00.000Z',
    data: { text: QUERY_TEXT, responseTime: 5000, isAnswered: true }
  },
  {
    type: 'query',
    userId: 'u4',
    timestamp: '2026-07-05T12:00:00.000Z',
    data: { text: QUERY_TEXT, responseTime: 5000, isAnswered: true }
  },
  { type: 'feedback', timestamp: '2026-06-12T12:00:00.000Z', data: { rating: 5 } },
  { type: 'feedback', timestamp: '2026-06-13T12:00:00.000Z', data: { rating: 1 } },
  // A feedback row OUTSIDE the window: it must not enter the counts, so
  // the feedback loop's UPPER bound is observable here. Its lower bound is
  // not: the row before the window is a query, and the feedback loop
  // filters on the feedback type — the unit pin covers that one.
  { type: 'feedback', timestamp: '2026-07-06T12:00:00.000Z', data: { rating: 5 } }
];

async function seed(db) {
  await db.collection('analytics').create({ type: 2 });
  await db.collection('analytics').saveAll(ANALYTICS_DOCS);
}

describeWithDatabase('the dashboard aggregate (against a real ArangoDB)', () => {
  let db;
  let analyticsService;
  let dashboard;

  beforeAll(async () => {
    // The CI service container is RUNNING long before ArangoDB serves:
    // the suite waits for the server, not for the container.
    await waitForServer(TEST_URL, AUTH, WAIT_BUDGET_MS);
    // Loaded HERE and not at the top of the file: a SKIPPED suite must
    // not open a connection, and the driver keeps one open until it is
    // closed.
    const { Database } = require('arangojs');
    analyticsService = require('../../src/host/admin/analytics-service');
    // The database is created over the HTTP API (arangojs 8's Database
    // binds to an existing one) and dropped in afterAll: a database
    // left behind by an interrupted run is dropped first, both halves
    // checked (the shared helper).
    await recreateDatabase(TEST_URL, DB_NAME, AUTH);
    db = new Database(databaseConfig(TEST_URL, DB_NAME, TEST_USER, TEST_PASSWORD));
    await seed(db);
    // The service is a singleton whose init() would dial the configured
    // ArangoDB; the test hands it THIS database instead - and the store,
    // which the hexagon takes by injection (its AQL reads the same db).
    const { createAnalyticsStore } = require('../../src/adapters/arangodb/analytics-store');
    const { dbService } = require('../../shared-lib');
    dbService.getConnection.mockResolvedValue(db);
    analyticsService.db = db;
    analyticsService.setAnalyticsStore(createAnalyticsStore({ getDb: async () => db }));
    // The aggregate's non-store dependency: the category tree (stubbed to
    // empty above). The stub is swapped in after this module captured the
    // real singleton, so init() is what re-points the field.
    analyticsService.serviceCategoryService = require('../mocks/service-category-service');
    // initialized stays FALSE: init() is the only place the store's db is
    // bound (getDb reads the configured ArangoDB), and a flag set by hand
    // skips it - the aggregate then reads through an unbound store and
    // answers its empty shape. init() here dials the real dbService (the
    // shared-lib mock hands it THIS database) and finds the store already
    // injected, so its remaining steps are the ones the root runs.
    await analyticsService.init();
    // ONE evaluation, three assertions: the aggregate reads a fixed
    // corpus, and each evaluation costs a probe query plus the
    // aggregate's own scans of the collection.
    dashboard = await analyticsService.getDashboardAnalytics(WINDOW_START, WINDOW_END);
    // The service swallows its own errors and answers the empty-data
    // shape, where `feedback` is already an object — so a broken
    // aggregate would pass the shape assertions vacuously. The corpus
    // holds two in-window queries: an empty answer means the query
    // failed.
    expect(dashboard.queries.total).toBe(2);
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

  it('returns the feedback stats as an object, not a one-element array', () => {
    expect(Array.isArray(dashboard.feedback)).toBe(false);
    expect(dashboard.feedback.total).toBe(2);
    expect(dashboard.feedback.positive).toBe(1);
    expect(dashboard.feedback.negative).toBe(1);
    expect(dashboard.feedback.neutral).toBe(0);
    expect(dashboard.feedback.positivePercentage).toBe(50);
  });

  it('returns the user stats as an object, not a one-element array', () => {
    expect(Array.isArray(dashboard.users)).toBe(false);
    // Two of the four query rows are inside the window, and they carry
    // two distinct users.
    expect(dashboard.users.activeCount).toBe(2);
  });

  it('averages the response times of the window, not of all history', () => {
    expect(dashboard.topQueries).toHaveLength(1);
    expect(dashboard.topQueries[0].count).toBe(2);
    // (100 + 200) / 2 — the two out-of-window 5000 ms rows of the same
    // text must not enter the average.
    expect(dashboard.topQueries[0].avgTime).toBe(150);
  });
});
