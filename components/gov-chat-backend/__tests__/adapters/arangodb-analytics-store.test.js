// Unit test of the arangodb analytics-store adapter with a fake db: it pins
// the two things the service suite cannot see through its passthrough mock --
// the bind parameters actually sent to AQL and the empty-cursor fallback.
const { createAnalyticsStore } = require('../../src/adapters/arangodb/analytics-store');

function fakeDb(cursorValues) {
  const query = jest.fn().mockResolvedValue({
    next: jest.fn().mockResolvedValue(cursorValues)
  });
  return { query };
}

describe('adapters/arangodb analytics-store', () => {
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
