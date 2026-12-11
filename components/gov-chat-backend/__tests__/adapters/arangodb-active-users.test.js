// Unit test of the arangodb active-users adapter with a fake db: it pins the
// two things the service suite cannot see through its passthrough mock -- the
// bind parameters actually sent to AQL and the open upper bound.
const { createActiveUsers } = require('../../src/adapters/arangodb/active-users');

function fakeDb(users) {
  const query = jest.fn().mockResolvedValue({
    all: jest.fn().mockResolvedValue(users)
  });
  return { query };
}

describe('adapters/arangodb active-users', () => {
  it('counts the distinct users and binds the start of the window', async () => {
    const db = fakeDb(['u1', 'u2']);
    const activeUsers = createActiveUsers({ getDb: () => db });

    const count = await activeUsers.countUniqueActiveUsers('2026-01-01T00:00:00.000Z');

    expect(count).toBe(2);
    expect(db.query).toHaveBeenCalledTimes(1);
    const [query, bindVars] = db.query.mock.calls[0];
    expect(bindVars).toEqual({ startDate: '2026-01-01T00:00:00.000Z', endDate: null });
    expect(query).toContain('FOR s IN sessions');
    expect(query).toContain('FILTER s.startTime >= @startDate');
    // An omitted endDate leaves the upper bound open.
    expect(query).toContain('@endDate == null OR s.startTime < @endDate');
    expect(query).toContain('COLLECT userId = s.userId');
  });

  it('binds both bounds when an end of the window is given', async () => {
    const db = fakeDb(['u1']);
    const activeUsers = createActiveUsers({ getDb: () => db });

    await activeUsers.countUniqueActiveUsers('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');

    const [, bindVars] = db.query.mock.calls[0];
    expect(bindVars).toEqual({
      startDate: '2026-01-01T00:00:00.000Z',
      endDate: '2026-02-01T00:00:00.000Z'
    });
  });

  it('returns 0 when the window holds no session', async () => {
    const activeUsers = createActiveUsers({ getDb: () => fakeDb([]) });

    await expect(activeUsers.countUniqueActiveUsers('a', 'b')).resolves.toBe(0);
  });

  it('resolves the db handle at call time, not at construction', async () => {
    let db = null;
    const activeUsers = createActiveUsers({ getDb: () => db });
    db = fakeDb(['u1', 'u2', 'u3']);

    await expect(activeUsers.countUniqueActiveUsers('a')).resolves.toBe(3);
  });
});
