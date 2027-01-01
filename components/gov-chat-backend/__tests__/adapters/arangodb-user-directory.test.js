// Unit test of the arangodb user-directory adapter with a fake db: it pins
// what the service suite cannot see through its passthrough mock -- the AQL
// sent to ArangoDB, the bind parameters, the query order and the projection.
const { createUserDirectory } = require('../../src/adapters/arangodb/user-directory');

// A db whose nth query answers from the nth handler: {next} for a count
// cursor, {all} for a list cursor.
function fakeDb(handlers = []) {
  let call = 0;
  const query = jest.fn(async () => {
    const handler = handlers[call++] || {};
    return {
      next: jest.fn().mockResolvedValue(handler.next),
      // A count cursor answers one aggregate row through the shared drainer.
      all: jest.fn().mockResolvedValue(handler.all ?? (handler.next === undefined ? [] : [handler.next]))
    };
  });
  return { query };
}

// ArangoDB (error 1552) rejects bind vars the query text does not declare,
// and a declared var left unbound fails too. Check both directions on every
// query the adapter issued.
function expectDeclaredBindsMatchBound(db) {
  for (const [query, boundVars = {}] of db.query.mock.calls) {
    // A query is either the rendered string or the aql template object.
    const [queryText, bindVars = {}] = typeof query === 'string' ? [query, boundVars] : [query.query, query.bindVars];
    // String literals first: an '@' inside one (an email pattern) is not a bind.
    const withoutLiterals = queryText.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, "''");
    const declared = new Set(Array.from(withoutLiterals.matchAll(/(?<!@)@([A-Za-z_][A-Za-z0-9_]*)/g), (m) => m[1]));
    expect([...declared].sort()).toEqual(Object.keys(bindVars).sort());
  }
}

describe('adapters/arangodb user-directory', () => {
  it('refuses a bad limit at the boundary', async () => {
    const directory = createUserDirectory({ getDb: () => fakeDb([]) });

    for (const bad of [undefined, -1, 1.5, '10']) {
      await expect(directory.listRecentlyUpdatedUsers(bad)).rejects.toThrow(TypeError);
    }
  });

  it('counts non-deleted users', async () => {
    const db = fakeDb([{ next: 7 }]);
    const directory = createUserDirectory({ getDb: () => db });

    await expect(directory.countUsers()).resolves.toBe(7);
    const [query] = db.query.mock.calls[0];
    expect(query).toContain('FOR u IN users FILTER u.deleted != true');

    const empty = createUserDirectory({ getDb: () => fakeDb([{ next: null }]) });
    await expect(empty.countUsers()).resolves.toBe(0);
  });

  it('falls back to 0 on an empty count cursor', async () => {
    const db = fakeDb([{ all: [] }]);
    await expect(createUserDirectory({ getDb: () => db }).countUsers()).resolves.toBe(0);
  });

  it('counts users created in the last month', async () => {
    const db = fakeDb([{ next: 3 }]);
    const directory = createUserDirectory({ getDb: () => db });

    await expect(directory.countNewUsersInLastMonth()).resolves.toBe(3);
    const [query] = db.query.mock.calls[0];
    expect(query).toContain('DATE_SUBTRACT(DATE_NOW(), 1, "month")');
    expect(query).toContain('FILTER u.deleted != true');
    expect(query).toContain('DATE_TIMESTAMP(u.createdAt) >= DATE_TIMESTAMP(oneMonthAgo)');
  });

  it('lists the most recently updated users with the admin projection', async () => {
    const rows = [{ _key: 'u1', loginName: 'admin', roles: ['admin'] }];
    const db = fakeDb([{ all: rows }]);
    const directory = createUserDirectory({ getDb: () => db });

    await expect(directory.listRecentlyUpdatedUsers(10)).resolves.toEqual(rows);
    const [query, bindVars] = db.query.mock.calls[0];
    expect(bindVars).toEqual({ limit: 10 });
    expect(query).toContain('SORT u.updatedAt DESC');
    expect(query).toContain('LIMIT @limit');
    expect(query).toContain('personalIdentification');
    expect(query).toContain('_key: u._key');
    expectDeclaredBindsMatchBound(db);
  });

  it('searches without a term: count first, then the page', async () => {
    const users = [{ _key: 'u1' }];
    const db = fakeDb([{ next: 1 }, { all: users }]);
    const directory = createUserDirectory({ getDb: () => db });

    const result = await directory.searchUsers({ field: 'all', term: '', limit: 20, offset: 5 });

    expect(result).toEqual({ total: 1, users });
    expect(db.query).toHaveBeenCalledTimes(2);
    // Pagination vars join ONLY the users query: the count query has no
    // LIMIT clause and Arango rejects undeclared bind vars.
    expect(db.query.mock.calls[0][1]).toEqual({});
    expect(db.query.mock.calls[1][1]).toEqual({ limit: 20, offset: 5 });
    expect(db.query.mock.calls[1][0]).toMatch(/LIMIT\s+@offset,\s+@limit/);
    expectDeclaredBindsMatchBound(db);
  });

  it('binds the escaped LIKE term to both queries for a field filter', async () => {
    const db = fakeDb([{ next: 0 }, { all: [] }]);
    const directory = createUserDirectory({ getDb: () => db });

    await directory.searchUsers({ field: 'email', term: 'A_B%', limit: 10, offset: 0 });

    expect(db.query.mock.calls[0][1]).toEqual({ term: '%a\\_b\\%%' });
    expect(db.query.mock.calls[1][1]).toEqual({ term: '%a\\_b\\%%', limit: 10, offset: 0 });
    expect(db.query.mock.calls[1][0]).toContain('LOWER(u.email) LIKE @term');
    expectDeclaredBindsMatchBound(db);
  });

  it('binds the exact email without LIKE escaping', async () => {
    const db = fakeDb([{ next: 1 }, { all: [] }]);
    const directory = createUserDirectory({ getDb: () => db });

    await directory.searchUsers({ field: 'exactEmail', term: 'Admin@Example.COM', limit: 20, offset: 0 });

    expect(db.query.mock.calls[0][1]).toEqual({ exactTerm: 'admin@example.com' });
    expect(db.query.mock.calls[1][0]).toContain('LOWER(u.email) == @exactTerm');
    expectDeclaredBindsMatchBound(db);
  });

  it.each([
    ['name', ['LOWER(u.loginName) LIKE @term', 'LOWER(u.name) LIKE @term', 'personalIdentification']],
    ['role', ['HAS(u, "roles")', 'LOWER(r) LIKE @term']],
    ['all', ['LOWER(u.email) LIKE @term', 'HAS(u, "roles")']]
  ])('maps the %s field to its filter', async (field, fragments) => {
    const db = fakeDb([{ next: 0 }, { all: [] }]);
    const directory = createUserDirectory({ getDb: () => db });

    await directory.searchUsers({ field, term: 'x', limit: 20, offset: 0 });

    for (const fragment of fragments) {
      expect(db.query.mock.calls[1][0]).toContain(fragment);
    }
    expectDeclaredBindsMatchBound(db);
  });

  it('reads one user identity, null when the key matches none', async () => {
    const identity = { fullName: 'Ada Lovelace', email: 'ada@example.org' };
    const db = fakeDb([{ next: identity }]);

    await expect(createUserDirectory({ getDb: () => db }).findUserIdentity('u1')).resolves.toEqual(identity);
    const [query, bindVars] = db.query.mock.calls[0];
    expect(query).toContain('FOR u IN users');
    expect(query).toContain('FILTER u._key == @userId');
    expect(bindVars).toEqual({ userId: 'u1' });
    expectDeclaredBindsMatchBound(db);

    const empty = createUserDirectory({ getDb: () => fakeDb([{ next: null }]) });
    await expect(empty.findUserIdentity('missing')).resolves.toBeNull();
  });

  it('derives the identity display name like the listings do', async () => {
    const db = fakeDb([{ next: { fullName: 'Ada Lovelace', email: 'ada@example.org' } }]);

    await expect(createUserDirectory({ getDb: () => db }).findUserIdentity('u1')).resolves.toEqual({
      fullName: 'Ada Lovelace',
      email: 'ada@example.org'
    });

    const [queryText, bindVars] = db.query.mock.calls[0];
    expect(queryText).toContain('HAS(u, "personalIdentification")');
    expect(queryText).toContain(': u.name');
    expect(bindVars).toEqual({ userId: 'u1' });
  });

  it('answers null identity fields when the document has none', async () => {
    const db = fakeDb([{ next: {} }]);

    await expect(createUserDirectory({ getDb: () => db }).findUserIdentity('u1')).resolves.toEqual({
      fullName: null,
      email: null
    });
  });

  it('resolves one user identity by key, carrying the tombstone digest', async () => {
    const db = fakeDb([{ next: { sub: 'uuid-1', issSub: 'iss#sub', erasedKey: 'digest-1' } }]);
    const directory = createUserDirectory({ getDb: () => db });

    await expect(directory.findIdentity('u1')).resolves.toEqual({
      sub: 'uuid-1',
      issSub: 'iss#sub',
      erasedKey: 'digest-1'
    });

    const [template] = db.query.mock.calls[0];
    expect(template.query).toContain('FOR u IN users');
    expect(template.query).toContain('FILTER u._key == ');
    expect(template.query).toContain('RETURN { sub: u.sub, issSub: u.iss_sub, erasedKey: u.erased_key }');
    expect(Object.values(template.bindVars)).toContain('u1');
    expectDeclaredBindsMatchBound(db);
  });

  it('answers null when no document carries the key', async () => {
    const db = fakeDb([{ next: undefined }]);
    const directory = createUserDirectory({ getDb: () => db });
    await expect(directory.findIdentity('missing')).resolves.toBeNull();
    expectDeclaredBindsMatchBound(db);
  });

  it('normalizes an unbound identity field to null (erased record: no identity, digest only)', async () => {
    const db = fakeDb([{ next: { sub: '', issSub: null, erasedKey: 'digest-kept' } }]);
    await expect(createUserDirectory({ getDb: () => db }).findIdentity('u1')).resolves.toEqual({
      sub: null,
      issSub: null,
      erasedKey: 'digest-kept'
    });
    expectDeclaredBindsMatchBound(db);
  });

  it('resolves the db handle at call time, not at construction', async () => {
    let db = null;
    const directory = createUserDirectory({ getDb: () => db });
    db = fakeDb([{ next: 4 }]);

    await expect(directory.countUsers()).resolves.toBe(4);
  });
});
