// Unit test of the arangodb session-store adapter with a fake db: it pins the
// collections each query addresses (inlined as AQL text, never bind values),
// the bind values, and the shapes the session service consumes.
const { createSessionStore } = require('../../src/adapters/arangodb/session-store');

function fakeDb() {
  const cursor = { next: jest.fn(), all: jest.fn() };
  const collection = { document: jest.fn(), update: jest.fn() };
  const db = { collection: jest.fn().mockReturnValue(collection), query: jest.fn().mockResolvedValue(cursor) };
  return { db, cursor, collection };
}

function lastQuery(db) {
  return db.query.mock.calls[db.query.mock.calls.length - 1][0];
}

describe('adapters/arangodb session-store', () => {
  it('finds the newest active session, addressing the sessions collection literally', async () => {
    const { db, cursor } = fakeDb();
    cursor.next.mockResolvedValue({ _key: 's1', userId: 'u1' });

    await expect(createSessionStore({ getDb: () => db }).findActiveSession('u1')).resolves.toEqual({
      _key: 's1',
      userId: 'u1'
    });

    const query = lastQuery(db);
    expect(query.query).toContain('FOR session IN sessions');
    expect(Object.values(query.bindVars)).toContain('u1');
    expect(query.query).toMatch(/FILTER session\.endTime == null/);
    expect(query.query).toMatch(/LIMIT 1\b/);
    expect(query.query).toMatch(/FILTER session\.active == true/);
    expect(query.query).toMatch(/SORT session\.startTime DESC/);
  });

  it('answers null when no active session exists', async () => {
    const { db, cursor } = fakeDb();
    cursor.next.mockResolvedValue(undefined);

    await expect(createSessionStore({ getDb: () => db }).findActiveSession('u1')).resolves.toBeNull();
  });

  it('matches the legacy key as an alternative identity', async () => {
    const { db, cursor } = fakeDb();
    cursor.next.mockResolvedValue(null);

    await createSessionStore({ getDb: () => db }).findActiveSession('u1', { legacyKey: 'legacy-1' });

    const query = lastQuery(db);
    expect(Object.values(query.bindVars)).toContain('u1');
    expect(Object.values(query.bindVars)).toContain('legacy-1');
  });

  it('lists the user sessions, optionally keeping only the active ones', async () => {
    const { db, cursor } = fakeDb();
    cursor.all.mockResolvedValue([{ _key: 's1' }]);

    await expect(createSessionStore({ getDb: () => db }).findUserSessions('u1', { activeOnly: true })).resolves.toEqual(
      [{ _key: 's1' }]
    );

    const query = lastQuery(db);
    expect(query.query).toContain('FOR session IN sessions');
    expect(query.query).toMatch(/FILTER session\.active == true/);
    expect(query.query).toMatch(/SORT session\.startTime DESC/);
  });

  it('reads one session document by id', async () => {
    const { db, collection } = fakeDb();
    collection.document.mockResolvedValue({ _key: 's1' });

    await expect(createSessionStore({ getDb: () => db }).findSession('sessions/s1')).resolves.toEqual({ _key: 's1' });
    expect(collection.document).toHaveBeenCalledWith('sessions/s1');
  });

  it('ends an active session and reports the change', async () => {
    const { db, collection } = fakeDb();
    collection.document.mockResolvedValue({ _key: 's1', active: true });
    collection.update.mockResolvedValue({ new: { _key: 's1', active: false } });

    await expect(createSessionStore({ getDb: () => db }).endSession('sessions/s1')).resolves.toEqual({
      session: { _key: 's1', active: false },
      changed: true
    });
    expect(collection.update).toHaveBeenCalledWith('sessions/s1', expect.objectContaining({ active: false }), {
      returnNew: true
    });
  });

  it('leaves an already-inactive session untouched', async () => {
    const { db, collection } = fakeDb();
    collection.document.mockResolvedValue({ _key: 's1', active: false });

    await expect(createSessionStore({ getDb: () => db }).endSession('sessions/s1')).resolves.toEqual({
      session: { _key: 's1', active: false },
      changed: false
    });
    expect(collection.update).not.toHaveBeenCalled();
  });

  it('lists at most `limit` expired sessions with the limit as a bind value', async () => {
    const { db, cursor } = fakeDb();
    const expired = [{ _key: 's1' }, { _key: 's2' }];
    cursor.all.mockResolvedValue(expired);

    await expect(
      createSessionStore({ getDb: () => db }).findExpiredSessions('2026-01-01T00:00:00.000Z', 100)
    ).resolves.toEqual(expired);

    const query = lastQuery(db);
    expect(query.query).toContain('FOR session IN sessions');
    expect(query.query).not.toMatch(/LIMIT 100/);
    expect(Object.values(query.bindVars)).toEqual(expect.arrayContaining(['2026-01-01T00:00:00.000Z', 100]));
    expect(query.query).toMatch(/session\.lastActiveTime == null OR session\.lastActiveTime </);
  });

  it('removes the userSessions links of a session and answers how many', async () => {
    const { db, cursor } = fakeDb();
    cursor.all.mockResolvedValue([{ _id: 'userSessions/e1' }, { _id: 'userSessions/e2' }]);

    await expect(createSessionStore({ getDb: () => db }).removeUserSessionLinks('sessions/s1')).resolves.toBe(2);

    const query = lastQuery(db);
    expect(query.query).toContain('FOR edge IN userSessions');
    expect(query.query).toContain('REMOVE edge IN userSessions');
    expect(Object.values(query.bindVars)).toContain('sessions/s1');
  });

  it('removes the sessionQueries links of a session and answers how many', async () => {
    const { db, cursor } = fakeDb();
    cursor.all.mockResolvedValue([]);

    await expect(createSessionStore({ getDb: () => db }).removeSessionQueryLinks('sessions/s1')).resolves.toBe(0);

    const query = lastQuery(db);
    expect(query.query).toContain('FOR edge IN sessionQueries');
    expect(query.query).toContain('REMOVE edge IN sessionQueries');
    expect(Object.values(query.bindVars)).toContain('sessions/s1');
  });

  it('answers the statistics document over the period', async () => {
    const { db, cursor } = fakeDb();
    const stats = { totalSessions: 2, activeSessions: 1, uniqueUsers: 2, avgSessionDuration: 10, sessionsByDevice: [] };
    cursor.next.mockResolvedValue(stats);

    await expect(
      createSessionStore({ getDb: () => db }).sessionStatistics('2026-01-01', '2026-02-01')
    ).resolves.toEqual(stats);

    const query = lastQuery(db);
    expect(query.query).toContain('FOR session IN sessions');
    expect(query.query).toMatch(/COLLECT WITH COUNT INTO/);
    expect(Object.values(query.bindVars)).toEqual(expect.arrayContaining(['2026-01-01', '2026-02-01']));
  });

  it("counts DISTINCT users, not one user group's session count", async () => {
    const { db, cursor } = fakeDb();
    cursor.next.mockResolvedValue({ uniqueUsers: 2 });

    await createSessionStore({ getDb: () => db }).sessionStatistics('2026-01-01', '2026-02-01');

    const query = lastQuery(db);
    // One group per distinct user, then the group count is the answer.
    expect(query.query).toContain('COLLECT userId = session.userId');
    expect(query.query).toContain('uniqueUsers: LENGTH(');
    expect(query.query).not.toMatch(/COLLECT userId = session\.userId WITH COUNT INTO count/);
  });

  it('excludes anonymous sessions from the unique-user count', async () => {
    const { db, cursor } = fakeDb();
    cursor.next.mockResolvedValue({ uniqueUsers: 2 });

    await createSessionStore({ getDb: () => db }).sessionStatistics('2026-01-01', '2026-02-01');

    const query = lastQuery(db).query;
    // A null or empty userId is not a user (#2661): the same exclusion the
    // analytics-collection count applies must guard the COLLECT here, in the
    // distinctUsers subquery.
    const block = query.slice(query.indexOf('LET distinctUsers'), query.indexOf('LET avgSessionDuration'));
    const filterAt = block.indexOf('FILTER session.userId != null AND session.userId != ""');
    expect(filterAt).toBeGreaterThan(-1);
    expect(filterAt).toBeLessThan(block.indexOf('COLLECT userId = session.userId'));
  });
});
