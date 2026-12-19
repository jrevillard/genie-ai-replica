// Unit test of the arangodb active-users adapter with a fake db: it pins the
// bind parameters actually sent to AQL and the open upper bound.
const { createActiveUsers } = require('../../src/adapters/arangodb/active-users');

function fakeDb(total) {
  const query = jest.fn().mockResolvedValue({
    // The AQL aggregates server-side: one numeric row.
    all: jest.fn().mockResolvedValue(total === undefined ? [] : [total])
  });
  return { query };
}

describe('adapters/arangodb active-users', () => {
  it('answers the count the aggregate returns and binds the start of the window', async () => {
    const db = fakeDb(2);
    const activeUsers = createActiveUsers({ getDb: () => db });

    const count = await activeUsers.countUniqueActiveUsers('2026-01-01T00:00:00.000Z');

    expect(count).toBe(2);
    expect(db.query).toHaveBeenCalledTimes(1);
    const [query, bindVars] = db.query.mock.calls[0];
    expect(bindVars).toEqual({ startDate: '2026-01-01T00:00:00.000Z', endDate: null });
    // The clauses that carry the semantics (the collection, the window,
    // the distinct users, the server count) - not the whole string.
    for (const clause of [
      'FOR s IN sessions',
      'FILTER s.startTime >= @startDate',
      'FILTER @endDate == null OR s.startTime < @endDate',
<<<<<<< HEAD
      // An anonymous session is not a user (#2661, #2920): the shared
      // predicate guards the COLLECT.
      'FILTER s.userId != null AND s.userId != ""',
=======
>>>>>>> origin/main
      'COLLECT userId = s.userId',
      'COLLECT WITH COUNT INTO total',
      'RETURN total'
    ]) {
      expect(query).toContain(clause);
    }
  });

  it('counts the users whose session STARTED in the last day (abandoned sessions excluded, #146)', async () => {
    const db = fakeDb(5);

    await expect(createActiveUsers({ getDb: () => db }).countActiveUsersInLastDay()).resolves.toBe(5);

    const [query] = db.query.mock.calls[0];
    // #146 - the window is the ONLY arm: sessions flip inactive only on an
    // explicit logout, so an `OR s.active` arm counts abandoned sessions.
    expect(query).toContain('s.startTime >= oneDayAgo');
    expect(query).not.toContain('s.active');
<<<<<<< HEAD
    // An anonymous session is not a user (#2920): the same shared predicate
    // the other adapters apply guards this COLLECT too.
    expect(query).toContain('FILTER s.userId != null AND s.userId != ""');
=======
>>>>>>> origin/main
    expect(query).toContain('FOR s IN sessions');
  });

  it('falls back to 0 when the aggregate answers nothing', async () => {
    await expect(createActiveUsers({ getDb: () => fakeDb(undefined) }).countActiveUsersInLastDay()).resolves.toBe(0);
  });

  it('binds both bounds when an end of the window is given', async () => {
    const db = fakeDb(1);
    const activeUsers = createActiveUsers({ getDb: () => db });

    await activeUsers.countUniqueActiveUsers('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');

    const [, bindVars] = db.query.mock.calls[0];
    expect(bindVars).toEqual({
      startDate: '2026-01-01T00:00:00.000Z',
      endDate: '2026-02-01T00:00:00.000Z'
    });
  });

  it('falls back to 0 when the aggregate answers nothing', async () => {
    const activeUsers = createActiveUsers({ getDb: () => fakeDb(undefined) });

    await expect(activeUsers.countUniqueActiveUsers('a', 'b')).resolves.toBe(0);
  });

  it('resolves the db handle at call time, not at construction', async () => {
    let db = null;
    const activeUsers = createActiveUsers({ getDb: () => db });
    db = fakeDb(3);

    await expect(activeUsers.countUniqueActiveUsers('a')).resolves.toBe(3);
  });
});
