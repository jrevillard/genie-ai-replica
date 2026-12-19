// Unit test of the arangodb analytics-store adapter with a fake db: it pins
// the two things the service suite cannot see through its passthrough mock --
// the bind parameters actually sent to AQL and the empty-cursor fallback.
const { createAnalyticsStore } = require('../../src/adapters/arangodb/analytics-store');

function fakeDb(cursorValues) {
  const query = jest.fn().mockResolvedValue({
    next: jest.fn().mockResolvedValue(cursorValues),
    // The shared drainer reads rows.
    all: jest.fn().mockResolvedValue(cursorValues === undefined ? [] : [cursorValues])
  });
  return { query };
}

it('inserts a record with no identity without a lookup', async () => {
  const db = fakeDb();
  const store = createAnalyticsStore({ getDb: () => db });

  await expect(store.saveRecord({ event: 'optimize', timestamp: 't' })).resolves.toEqual({ updated: false });

  // One query: the insert. No identity, no lookup.
  expect(db.query).toHaveBeenCalledTimes(1);
  expect(db.query.mock.calls[0][0]).toContain('INSERT');
});
describe('adapters/arangodb analytics-store', () => {
  it('turns an empty window row into zeros', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ all: jest.fn().mockResolvedValue([{ avgTime: null, count: 0 }]) });

    await expect(createAnalyticsStore({ getDb: () => db }).averageResponseTime('a')).resolves.toEqual({
      avgTime: 0,
      count: 0
    });
  });

  it('returns the count and binds the date range into the query', async () => {
    const db = fakeDb(42);
    const store = createAnalyticsStore({ getDb: () => db });

    const count = await store.countUniqueUsers('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');

    expect(count).toBe(42);
    expect(db.query).toHaveBeenCalledTimes(1);
    const [query, bindVars] = db.query.mock.calls[0];
    expect(bindVars).toEqual({
      startDate: '2026-01-01T00:00:00.000Z',
      endDate: '2026-02-01T00:00:00.000Z'
    });
    // The bind object alone says nothing about how the AQL uses it.
    expect(query).toContain('a.timestamp >= @startDate AND a.timestamp <= @endDate');
    // The port promises anonymous queries are excluded from the count.
    expect(query).toContain('a.userId != null AND a.userId != ""');
    expect(query).toContain("a.type == 'query'");
    expect(query).toContain('RETURN DISTINCT a.userId');
  });

  it('falls back to 0 when the cursor has no result', async () => {
    const store = createAnalyticsStore({ getDb: () => fakeDb(undefined) });

    await expect(store.countUniqueUsers('a', 'b')).resolves.toBe(0);
  });

  it('resolves the db handle at call time, not at construction', async () => {
    let db = null;
    const store = createAnalyticsStore({ getDb: () => db });
    db = fakeDb(7);

    await expect(store.countUniqueUsers('a', 'b')).resolves.toBe(7);
  });
});

describe('adapters/arangodb analytics-store — response time', () => {
  it('averages and counts the window in milliseconds, binding both bounds', async () => {
    const db = fakeDb({ avgTime: 150, count: 10 });
    const store = createAnalyticsStore({ getDb: () => db });

    const stats = await store.averageResponseTime('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');

    expect(stats).toEqual({ avgTime: 150, count: 10 });
    expect(db.query).toHaveBeenCalledTimes(1);
    const [query, bindVars] = db.query.mock.calls[0];
    expect(bindVars).toEqual({ startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-02-01T00:00:00.000Z' });
    expect(query).toContain('FOR q IN queries');
    expect(query).toContain('q.timestamp >= @startDate');
    expect(query).toContain('@endDate == null OR q.timestamp < @endDate');
    expect(query).toContain('AVERAGE(q.responseTime)');
  });

  it('leaves the upper bound open when no end date is given', async () => {
    const db = fakeDb({ avgTime: 42, count: 1 });
    const store = createAnalyticsStore({ getDb: () => db });

    await store.averageResponseTime('2026-01-01T00:00:00.000Z');

    expect(db.query.mock.calls[0][1]).toEqual({ startDate: '2026-01-01T00:00:00.000Z', endDate: null });
  });

  it('falls back to a zero average and count when the window is empty', async () => {
    const store = createAnalyticsStore({ getDb: () => fakeDb(undefined) });

    await expect(store.averageResponseTime('a', 'b')).resolves.toEqual({ avgTime: 0, count: 0 });
  });
});

describe('adapters/arangodb analytics-store — monthly records', () => {
  it('finds the latest monthly record of the window and binds its bounds', async () => {
    const record = { _key: 'a1', uptime: 99.5, errorRate: 2.5 };
    const db = fakeDb(record);
    const store = createAnalyticsStore({ getDb: () => db });

    const found = await store.findMonthlyRecord('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');

    expect(found).toEqual(record);
    const [query, bindVars] = db.query.mock.calls[0];
    expect(bindVars).toEqual({ from: '2026-01-01T00:00:00.000Z', to: '2026-02-01T00:00:00.000Z' });
    expect(query).toContain("a.period == 'monthly'");
    expect(query).toContain('a.startDate >= @from AND a.startDate < @to');
    expect(query).toContain('SORT a.startDate DESC');
    expect(query).toContain('LIMIT 1');
  });

  it('returns null when the window holds no record', async () => {
    const store = createAnalyticsStore({ getDb: () => fakeDb(undefined) });

    await expect(store.findMonthlyRecord('a', 'b')).resolves.toBeNull();
  });
});

describe('adapters/arangodb analytics-store — dashboard aggregate', () => {
  it('probes with one trivial read and returns the row it answered', async () => {
    const db = fakeDb({ test: 'Connection is working' });
    const store = createAnalyticsStore({ getDb: () => db });

    await expect(store.probe()).resolves.toEqual({ test: 'Connection is working' });

    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query.mock.calls[0][0]).toContain('RETURN {');
  });

  it('probes to null when the store answers nothing', async () => {
    const store = createAnalyticsStore({ getDb: () => fakeDb(undefined) });

    await expect(store.probe()).resolves.toBeNull();
  });

  it('summarizes the window in one query over the analytics collection', async () => {
    const summary = { queries: { total: 5 }, categories: [], feedback: {}, users: {}, topQueries: [] };
    const db = fakeDb(summary);
    const store = createAnalyticsStore({ getDb: () => db });

    await expect(store.summarizeDashboard('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')).resolves.toEqual(
      summary
    );

    expect(db.query).toHaveBeenCalledTimes(1);
    const [query, bindVars] = db.query.mock.calls[0];
    expect(bindVars).toEqual({ startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-02-01T00:00:00.000Z' });
    // The collection name is literal AQL text, not a bind parameter.
    expect(query).toContain('FOR a IN analytics');
    expect(query).toContain("a.type == 'query'");
    expect(query).toContain("a.type == 'feedback'");
  });

  it('unwraps the feedback and users subqueries so both paths return objects', async () => {
    const db = fakeDb({});
    await createAnalyticsStore({ getDb: () => db }).summarizeDashboard('a', 'b');

    const [query] = db.query.mock.calls[0];
    // The empty-data path returns plain objects; a one-element array with data
    // would make feedback.total / users.activeCount undefined.
    expect(query).toMatch(/LET feedbackStatsData = \([\s\S]*?\)\[0\]/);
    expect(query).toMatch(/LET userStatsData = \([\s\S]*?\)\[0\]/);
  });

  it("restricts each top query's average response time to the requested window", async () => {
    const db = fakeDb({});
    await createAnalyticsStore({ getDb: () => db }).summarizeDashboard('a', 'b');

    const [query] = db.query.mock.calls[0];
<<<<<<< HEAD
    // Without the window filter the aggregate averages the whole history.
    // The one-pass COLLECT (#2678) scans the collection once, so the window
    // filter sits on that scan, before the grouping.
    const topQueries = query.slice(query.indexOf('LET topQueriesData'), query.indexOf('topQueries: topQueriesData'));
    expect(topQueries).toContain('FILTER a.timestamp >= @startDate AND a.timestamp <= @endDate');
=======
    // Without the window filters the inner loop averages the whole history.
    expect(query).toContain('FILTER q.timestamp >= @startDate AND q.timestamp <= @endDate');
>>>>>>> origin/main
  });

  it('passes the aggregate row through unchanged', async () => {
    const db = fakeDb();
    const row = { sentinel: true };
    db.query.mockResolvedValueOnce({ all: jest.fn().mockResolvedValue([row]) });
    const store = createAnalyticsStore({ getDb: () => db });

    await expect(store.summarizeDashboard('a', 'b')).resolves.toBe(row);
  });
});

describe('adapters/arangodb analytics-store — activity series', () => {
  it.each([
    ['hourly', '%Y-%m-%dT%H:00:00Z'],
    ['daily', '%Y-%m-%d'],
    ['weekly', '%Y-W%W'],
    ['monthly', '%Y-%m'],
    ['quarterly', '%Y-%m-%d'],
    ['toString', '%Y-%m-%d']
  ])('groups the %s interval with its DATE_FORMAT token', async (interval, dateFormat) => {
    const rows = [{ date: '2026-01-15', totalQueries: 10, uniqueUsers: 3 }];
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ all: jest.fn().mockResolvedValue(rows) });
    const store = createAnalyticsStore({ getDb: () => db });

    await expect(store.listQueryActivityByBucket('s', 'e', interval)).resolves.toEqual(rows);

    const [query, bindVars] = db.query.mock.calls[0];
    expect(bindVars).toEqual({ startDate: 's', endDate: 'e', dateFormat });
    expect(query).toContain('FOR q IN queries');
    expect(query).toContain('DATE_FORMAT(q.timestamp, @dateFormat)');
<<<<<<< HEAD
    expect(query).toContain('FOR u IN groups[*].q');
    expect(query).toContain('u.userId != null AND u.userId != ""');
    expect(query).toContain('RETURN DISTINCT u.userId');
  });

  it('excludes anonymous userIds from the uniqueUsers series but not from totalQueries (#2890)', async () => {
    // #2661's exclusion at the third user-counting site: a null and an
    // empty-string userId are anonymous traffic, not a user — the time
    // series must not count them as one, while totalQueries keeps counting
    // every query in the bucket (no top-level FILTER would do both).
    const rows = [{ date: '2026-01-15', totalQueries: 10, uniqueUsers: 3 }];
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ all: jest.fn().mockResolvedValue(rows) });
    const store = createAnalyticsStore({ getDb: () => db });

    await expect(store.listQueryActivityByBucket('s', 'e', 'daily')).resolves.toEqual(rows);

    const [query] = db.query.mock.calls[0];
    // The exclusion rides the uniqueUsers computation, aliased to the
    // queries collection; its own pins — the subquery shape, the predicate
    // and the DISTINCT count — belong to the interval shape test above.
    // This test owns what that test cannot express: the exclusion sitting
    // INSIDE the per-bucket subquery (a top-level FILTER would divide
    // totalQueries too) and the query count of the bucket staying whole.
    expect(query).toContain(
      'FOR u IN groups[*].q\n          FILTER u.userId != null AND u.userId != ""\n          RETURN DISTINCT'
    );
    expect(query).toContain('totalQueries = LENGTH(groups)');
=======
    expect(query).toContain('UNIQUE(groups[*].q.userId)');
>>>>>>> origin/main
  });
});

describe('adapters/arangodb analytics-store — category satisfaction', () => {
  it('binds the period bounds and returns one average per category', async () => {
    const rows = [{ categoryId: 'cat1', average: 4 }];
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ all: jest.fn().mockResolvedValue(rows) });
    const store = createAnalyticsStore({ getDb: () => db });

    await expect(store.listCategorySatisfaction(1000, 2000)).resolves.toEqual(rows);

    const [query, bindVars] = db.query.mock.calls[0];
    expect(bindVars).toEqual({ from: 1000, to: 2000 });
    expect(query).toContain('FOR q IN queries');
    expect(query).toContain('q.userFeedback.rating != null');
    expect(query).toContain('DATE_TIMESTAMP(q.timestamp) >= @from AND DATE_TIMESTAMP(q.timestamp) <= @to');
    expect(query).toContain('COLLECT categoryId = q.categoryId');
  });
});

describe('adapters/arangodb analytics-store — saveRecord', () => {
  it('writes the identity-keyed record in one atomic upsert', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue({ updated: true, key: 'existing-1' }) });
    const store = createAnalyticsStore({ getDb: () => db });
    const record = { period: 'monthly', startDate: '2026-01-01T00:00:00.000Z', uptime: 99.5 };

    await expect(store.saveRecord(record)).resolves.toEqual({ updated: true, key: 'existing-1' });

    expect(db.query).toHaveBeenCalledTimes(1);
    const [query, binds] = db.query.mock.calls[0];
    expect(query).toContain('UPSERT { period: @period, startDate: @startDate }');
    expect(query).toContain('INSERT @data');
    expect(query).toContain('UPDATE @data');
    expect(binds).toEqual({ period: 'monthly', startDate: '2026-01-01T00:00:00.000Z', data: record });
  });

  it('falls back to not-updated when the upsert answers nothing', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(null) });

    await expect(
      createAnalyticsStore({ getDb: () => db }).saveRecord({ period: 'daily', startDate: 'd' })
    ).resolves.toEqual({ updated: false });
  });
});
