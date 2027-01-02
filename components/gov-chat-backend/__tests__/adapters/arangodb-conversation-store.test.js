// Unit test of the arangodb conversation-store adapter with a fake db: the
// service suite mocks `aql` as a plain tag, so a mistyped collection name or a
// swapped result field in the moved AQL would stay green there. Here each
// query answers a marker derived from its own AQL text, so both mutations bite.
const { createConversationStore } = require('../../src/adapters/arangodb/conversation-store');

// The first known collection a query reads, used as that query's answer.
const COLLECTIONS = [
  'messages',
  'conversationCategories',
  'userConversations',
  'conversationFiles',
  'folderConversations',
  'userFolders',
  'folders'
];

// The FIRST collection the query reads, in text order (the nested subqueries
// read others later).
function markerOf(queryText) {
  let best = 'unknown';
  let bestAt = Infinity;
  for (const name of COLLECTIONS) {
    const at = queryText.search(new RegExp(`IN ${name}\\b`));
    if (at >= 0 && at < bestAt) {
      best = name;
      bestAt = at;
    }
  }
  return best;
}

// The clause keywords that open an AQL statement or a scope. The same one
// twice in a row is never valid: that is the shape of a visibility fragment
// which carries its own keyword once a call site adds the keyword again.
const CLAUSE_KEYWORDS = new Set([
  'FILTER',
  'LET',
  'SORT',
  'LIMIT',
  'FOR',
  'RETURN',
  'COLLECT',
  'REMOVE',
  'UPDATE',
  'INSERT'
]);
const DOUBLED_CLAUSE = new RegExp(`\\b(${[...CLAUSE_KEYWORDS].join('|')})\\s+\\1\\b`, 'gi');

// Line comments, block comments and string literals: the spans the parser
// does not read as code.
const AQL_NON_CODE = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g;

// Every clause keyword that directly follows itself, whitespace alone
// between the two, as "KEYWORD KEYWORD at line:column" of the second one:
// the position the server reports.
function doubledClauses(queryText) {
  // The non-code spans become separators of the same length, so a clause
  // named in a comment or a string is not a clause and every position stays.
  const code = queryText.replace(AQL_NON_CODE, (span) => span.replace(/[^\n]/g, '#'));
  return Array.from(code.matchAll(DOUBLED_CLAUSE), (match) => {
    const keyword = match[1].toUpperCase();
    const secondAt = match.index + match[0].length - match[1].length;
    const line = code.slice(0, secondAt).split('\n').length;
    return `${keyword} ${keyword} at ${line}:${secondAt - code.lastIndexOf('\n', secondAt)}`;
  });
}

// Every fake db of the test being run: the afterEach below reads the queries
// each one recorded, whichever way the test shaped or replaced its mock.
const fakeDbs = [];

const conversations = { document: jest.fn() };

function fakeTransaction(overrides = {}) {
  return {
    step: jest.fn(async (fn) => fn()),
    commit: jest.fn(),
    abort: jest.fn().mockResolvedValue(undefined),
    ...overrides
  };
}

function fakeDb() {
  // The cursor answers one row per next(), like the real one.
  const cursors = [];
  const query = jest.fn((template) => {
    const rows = [markerOf(template.query)];
    const cursor = {
      all: jest.fn().mockResolvedValue(rows),
      next: jest.fn().mockResolvedValueOnce(rows[0])
    };
    cursors.push(cursor);
    return Promise.resolve(cursor);
  });
  const db = { query, cursors, collection: jest.fn(() => conversations) };
  fakeDbs.push(db);
  return db;
}

describe('adapters/arangodb conversation-store', () => {
  beforeEach(() => {
    conversations.document.mockReset();
  });

  afterEach(() => {
    // One structural check over every query the adapter emitted during the
    // test. The fake db answers whatever the test staged and never parses the
    // text, so a doubled clause keyword passes every other assertion here and
    // fails only on the server.
    const broken = fakeDbs.flatMap((db) =>
      db.query.mock.calls
        .map(([template]) => template.query)
        .map((query) => ({ query, doubled: doubledClauses(query) }))
        .filter((entry) => entry.doubled.length > 0)
    );
    fakeDbs.length = 0;
    expect(broken).toEqual([]);
  });

  it('normalizes the id to its key before reading the conversation document', async () => {
    const db = fakeDb();
    conversations.document.mockResolvedValue({ _key: 'abc', title: 't' });

    const detail = await createConversationStore({ getDb: () => db }).findConversationDetail('conversations/abc');

    expect(db.collection).toHaveBeenCalledWith('conversations');
    expect(conversations.document).toHaveBeenCalledWith('abc');
    expect(detail).toMatchObject({ _key: 'abc', title: 't' });
  });

  it('grades a missing conversation document as the domain 404', async () => {
    const db = fakeDb();
    const error = Object.assign(new Error('document not found'), { name: 'ArangoError', errorNum: 1202, code: 404 });
    conversations.document.mockRejectedValue(error);

    await expect(createConversationStore({ getDb: () => db }).findConversationDetail('missing')).rejects.toMatchObject({
      statusCode: 404,
      cause: error
    });
  });

  it('rethrows a real fault from the conversation document read', async () => {
    const db = fakeDb();
    // A missing COLLECTION carries a 404 too: only the errorNum separates it
    // from an absence, and it must stay a fault.
    const fault = Object.assign(new Error('collection not found'), { name: 'ArangoError', errorNum: 1203, code: 404 });
    conversations.document.mockRejectedValue(fault);

    await expect(createConversationStore({ getDb: () => db }).findConversationDetail('abc')).rejects.toBe(fault);
  });

  it('puts each query result in its own field', async () => {
    const db = fakeDb();
    conversations.document.mockResolvedValue({ _key: 'abc' });

    const detail = await createConversationStore({ getDb: () => db }).findConversationDetail('abc');

    expect(db.query).toHaveBeenCalledTimes(4);
    expect(detail.messages).toEqual(['messages']);
    expect(detail.categories).toEqual(['conversationCategories']);
    expect(detail.owners).toEqual(['userConversations']);
    expect(detail.files).toEqual(['conversationFiles']);
  });

  it('reads every collection the detail composes', async () => {
    const db = fakeDb();
    conversations.document.mockResolvedValue({ _key: 'abc' });

    await createConversationStore({ getDb: () => db }).findConversationDetail('abc');

    const joined = db.query.mock.calls.map(([template]) => template.query).join('\n');
    for (const collection of [
      'messages',
      'queryMessages',
      'queries',
      'conversationCategories',
      'serviceCategories',
      'userConversations',
      'users',
      'conversationFiles'
    ]) {
      expect(joined).toMatch(new RegExp(`IN ${collection}\\b`));
    }
  });

  it('pages messages with a literal sort direction', async () => {
    const db = fakeDb();

    await createConversationStore({ getDb: () => db }).findConversationMessages('abc', { limit: 10, offset: 20 });

    const texts = db.query.mock.calls.map(([template]) => template.query);
    expect(texts[0]).toContain('SORT msg.sequence ASC');
    // Pinned in position: LIMIT is (offset, limit), the classic swap.
    expect(Object.values(db.query.mock.calls[0][0].bindVars)).toEqual(['abc', 20, 10]);
    // The second query is the total count over the same collection, filtered
    // on the same key -- an unfiltered count would total the whole collection.
    expect(db.query).toHaveBeenCalledTimes(2);
    expect(texts[1]).toContain('FOR msg IN messages');
    expect(texts[1]).toContain('FILTER msg.conversationId == @');
    expect(texts[1]).toContain('COLLECT WITH COUNT INTO total');
    expect(Object.values(db.query.mock.calls[1][0].bindVars)).toContain('abc');
  });

  it('returns the count as the numeric total, consuming its cursor once', async () => {
    const db = fakeDb();
    const cursors = [];
    db.query.mockImplementation((template) => {
      const cursor = {
        all: jest.fn().mockResolvedValue([markerOf(template.query)]),
        next: jest.fn().mockResolvedValueOnce(42)
      };
      cursors.push(cursor);
      return Promise.resolve(cursor);
    });

    const { totalCount } = await createConversationStore({ getDb: () => db }).findConversationMessages('abc', {
      limit: 10,
      offset: 0
    });

    expect(totalCount).toBe(42);
    // The count cursor is read exactly once: a second next() would yield
    // undefined and turn the total into 0.
    expect(cursors[1].next).toHaveBeenCalledTimes(1);
  });

  it('accepts a full document id, like the detail read', async () => {
    const db = fakeDb();

    await createConversationStore({ getDb: () => db }).findConversationMessages('conversations/abc', {
      limit: 10,
      offset: 0
    });

    // Both the page and the count filter on the bare key.
    for (const [template] of db.query.mock.calls) {
      expect(Object.values(template.bindVars)).toContain('abc');
    }
  });

  it('sorts newest first when asked', async () => {
    const db = fakeDb();

    await createConversationStore({ getDb: () => db }).findConversationMessages('abc', {
      limit: 10,
      offset: 0,
      newestFirst: true
    });

    expect(db.query.mock.calls[0][0].query).toContain('SORT msg.sequence DESC');
  });

  it('reads the query owner and whether the query exists', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ all: jest.fn().mockResolvedValue(['user-1']) });

    await expect(createConversationStore({ getDb: () => db }).findQueryOwner('q1')).resolves.toEqual({
      found: true,
      ownerId: 'user-1'
    });
    const [template] = db.query.mock.calls[0];
    expect(template.query).toMatch(/IN queries\b/);
    expect(template.query).toContain('q._key == @');
    expect(template.query).toContain('RETURN q.userId');
    expect(Object.values(template.bindVars)).toContain('q1');

    db.query.mockResolvedValueOnce({ all: jest.fn().mockResolvedValue([]) });
    await expect(createConversationStore({ getDb: () => db }).findQueryOwner('nope')).resolves.toEqual({
      found: false,
      ownerId: undefined
    });

    // A document that exists but has no userId: found, no owner (AQL yields
    // null for a missing attribute).
    db.query.mockResolvedValueOnce({ all: jest.fn().mockResolvedValue([null]) });
    await expect(createConversationStore({ getDb: () => db }).findQueryOwner('partial')).resolves.toEqual({
      found: true,
      ownerId: null
    });
  });

  it('joins a query to the messages it produced', async () => {
    const db = fakeDb();

    const related = await createConversationStore({ getDb: () => db }).findMessagesForQuery('q1');

    expect(related).toEqual(['messages']);
    const [template] = db.query.mock.calls[0];
    expect(template.query).toMatch(/IN queryMessages\b/);
    expect(template.query).toMatch(/IN messages\b/);
    expect(template.query).toMatch(/IN conversations\b/);
    expect(template.query).toContain('createdAt: edge.createdAt');
    expect(template.query).toContain('responseType: edge.responseType');
    expect(Object.values(template.bindVars)).toContain('queries/q1');
  });

  describe('findUserConversations', () => {
    it('lists and counts with the same filters', async () => {
      const db = fakeDb();

      const { conversations: page, totalCount } = await createConversationStore({
        getDb: () => db
      }).findUserConversations('u1', {
        limit: 10,
        offset: 20,
        includeArchived: false,
        filterStarred: true,
        searchTerm: ''
      });

      expect(page).toEqual(['userConversations']);
      expect(totalCount).toBe('userConversations');
      expect(db.query).toHaveBeenCalledTimes(2);
      const [pageAql, countAql] = db.query.mock.calls.map(([template]) => template.query);
      expect(pageAql).toContain('msg.conversationId == PARSE_IDENTIFIER(conversation._id).key');
      // Both legs read the edge collection from the caller's user id.
      for (const text of [pageAql, countAql]) {
        expect(text).toMatch(/IN userConversations\b/);
        expect(text).toContain('edge._from == @');
      }
      expect(pageAql).toContain('LIMIT @');
      expect(countAql).toContain('COLLECT WITH COUNT INTO total');
      // Positional: the user path, includeArchived, filterStarred, then the
      // page window -- a swap of the two filters changes this tuple.
      expect(Object.values(db.query.mock.calls[0][0].bindVars)).toEqual(['users/u1', false, true, 20, 10]);
      // The count leg carries the same filters, without the page window.
      expect(Object.values(db.query.mock.calls[1][0].bindVars)).toEqual(['users/u1', false, true]);
    });

    it.each([[[]], [[0]]])('falls back to a numeric 0 for an empty count (%p)', async (countRows) => {
      const db = fakeDb();
      db.query.mockImplementationOnce((template) =>
        Promise.resolve({ all: jest.fn().mockResolvedValue([markerOf(template.query)]) })
      );
      db.query.mockImplementationOnce(() => Promise.resolve({ all: jest.fn().mockResolvedValue(countRows) }));

      const { totalCount } = await createConversationStore({ getDb: () => db }).findUserConversations('u1', {
        limit: 10,
        offset: 0
      });

      expect(totalCount).toBe(0);
    });

    it('filters on the search term in both legs', async () => {
      const db = fakeDb();

      await createConversationStore({ getDb: () => db }).findUserConversations('u1', {
        limit: 10,
        offset: 0,
        includeArchived: true,
        filterStarred: false,
        searchTerm: 'tax'
      });

      for (const [template] of db.query.mock.calls) {
        expect(template.query).toMatch(/IN userConversations\b/);
        expect(template.query).toContain('LIKE(LOWER(conversation.title)');
        // Positional: user path, includeArchived, filterStarred, search term,
        // then the page window (page leg only) -- a swap of any two changes it.
        expect(Object.values(template.bindVars).slice(0, 4)).toEqual(['users/u1', true, false, 'tax']);
      }
    });
  });

  it('reads a folder with its conversations, owners and child folders', async () => {
    const db = fakeDb();
    const folders = { document: jest.fn().mockResolvedValue({ _key: 'f1', name: 'n' }) };
    db.collection = jest.fn(() => folders);

    const detail = await createConversationStore({ getDb: () => db }).findFolderDetail('folders/f1');

    expect(db.collection).toHaveBeenCalledWith('folders');
    // The full id is normalized before the relations are addressed.
    expect(folders.document).toHaveBeenCalledWith('f1');
    expect(detail).toMatchObject({ _key: 'f1', name: 'n' });
    expect(detail.conversations).toEqual(['folderConversations']);
    expect(detail.owners).toEqual(['userFolders']);
    expect(detail.childFolders).toEqual(['folders']);
    expect(db.query).toHaveBeenCalledTimes(3);
    const joined = db.query.mock.calls.map(([template]) => template.query).join('\n');
    for (const collection of ['folderConversations', 'conversations', 'userFolders', 'users', 'folders']) {
      expect(joined).toMatch(new RegExp(`IN ${collection}\\b`));
    }
    // Each relation query binds what it filters on: the folder id for the
    // conversation and owner edges, the bare key for the children. Located by
    // AQL text so a reorder of the Promise.all array stays green.
    const bindsOf = (needle) =>
      Object.values(db.query.mock.calls.map(([t]) => t).find((t) => t.query.includes(needle)).bindVars);
    expect(bindsOf('IN folderConversations')).toContain('folders/f1');
    expect(bindsOf('IN userFolders')).toContain('folders/f1');
    expect(bindsOf('parentFolderId')).toContain('f1');
  });

  it('lists the user folders with one query', async () => {
    const db = fakeDb();

    const folders = await createConversationStore({ getDb: () => db }).findUserFolders('u1', {
      includeArchived: true,
      parentFolderId: 'p1'
    });

    // One query; its first collection read is the grouped child count over
    // the caller's edges.
    expect(folders).toEqual(['userFolders']);
    expect(db.query).toHaveBeenCalledTimes(1);
    const [template] = db.query.mock.calls[0];
    expect(template.query).toMatch(/IN userFolders\b/);
    expect(template.query).toMatch(/IN folderConversations\b/);
    // Position matters: the guard must run on the outer edge, before the
    // filters that treat a null folder as passing.
    expect(template.query.indexOf('FILTER folder != null')).toBeGreaterThan(-1);
    expect(template.query.indexOf('FILTER folder != null')).toBeLessThan(template.query.indexOf('folder.isArchived'));
    expect(template.query).toContain('conversationCount: conversationCount');
    expect(template.query).toContain('childFolderCount: childFolderCount');
    // By bind position, not by array length: arangojs dedupes the repeated
    // interpolations, and a swap of two values still shows.
    expect(template.bindVars).toMatchObject({ value0: 'users/u1', value1: true, value2: 'p1' });
  });

  it('counts only conversations that still exist', async () => {
    const db = fakeDb();

    await createConversationStore({ getDb: () => db }).findUserFolders('u1');

    const [template] = db.query.mock.calls[0];
    // A dangling folderConversations edge must not inflate the badge.
    expect(template.query).toContain('FILTER conv._id == convEdge._to');
  });

  it('counts only child folders the caller can see', async () => {
    const db = fakeDb();

    await createConversationStore({ getDb: () => db }).findUserFolders('u1');

    const [template] = db.query.mock.calls[0];
    // The child count walks the caller's own edges, not the whole collection:
    // a shared folder must not count children its viewer cannot list.
    const childCount = template.query.slice(
      template.query.indexOf('LET childFolderCounts'),
      template.query.indexOf('FOR edge IN userFolders')
    );
    expect(childCount).toMatch(/FOR childEdge IN userFolders\b/);
    expect(childCount).toContain('FILTER childEdge._from == @');
    expect(childCount).not.toMatch(/FOR childFolder IN folders\b/);
  });

  it('counts child folders in one pass instead of scanning per listed folder', async () => {
    const db = fakeDb();

    await createConversationStore({ getDb: () => db }).findUserFolders('u1');

    const [template] = db.query.mock.calls[0];
    // The old shape re-ran the folders scan for every listed folder.
    expect(template.query).not.toContain('FILTER childFolder.parentFolderId == folder._key');
    expect(template.query).toMatch(/COLLECT\s+parentFolderId = childFolder\.parentFolderId WITH COUNT INTO/);
  });

  it.each([
    ['a parent folder', { includeArchived: true, parentFolderId: 'p1' }],
    ['no parent folder', {}]
  ])('opens the child-count archived gate with one FILTER, given %s', async (_, options) => {
    const db = fakeDb();
    const includeArchived = options.includeArchived ?? false;

    await createConversationStore({ getDb: () => db }).findUserFolders('u1', options);

    const [template] = db.query.mock.calls[0];
    const childCount = template.query.slice(
      template.query.indexOf('LET childFolderCounts'),
      template.query.indexOf('FOR edge IN userFolders')
    );
    // The gate is bound to the archived flag: the bind variable its clause
    // names carries the caller's value.
    const [archivedBind] = Object.keys(template.bindVars).filter((name) => template.bindVars[name] === includeArchived);
    // The visibility predicate is PURE: the call site writes the one FILTER
    // keyword and the gate is its parenthesized expression. A second keyword
    // would be a syntax error the server rejects on every call.
    const gateLine = childCount.split('\n').find((line) => line.includes(`@${archivedBind} ? true`));
    expect(gateLine.trim()).toBe(
      `FILTER (@${archivedBind} ? true : (childFolder.isArchived == false || childFolder.isArchived == null))`
    );
    // Three clauses in all: the caller's edges, the dangling-folder guard,
    // the archived gate. No parent gate rides the child count.
    expect(childCount.match(/\bFILTER\b/g)).toHaveLength(3);
  });

  it('counts the user folders without projecting them', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ all: jest.fn().mockResolvedValue([7]) });

    const count = await createConversationStore({ getDb: () => db }).countUserFolders('u1', {
      includeArchived: true,
      parentFolderId: 'p1'
    });

    expect(count).toBe(7);
    expect(db.query).toHaveBeenCalledTimes(1);
    const [template] = db.query.mock.calls[0];
    expect(template.query).toMatch(/IN userFolders\b/);
    expect(template.query).toContain('LENGTH(');
    // Same visibility filters as the list, so the two can never disagree.
    expect(template.query).toContain('FILTER folder != null');
    expect(template.bindVars).toMatchObject({ value0: 'users/u1', value1: true, value2: 'p1' });
  });

  it('never reports a role-less edge as owner', async () => {
    const db = fakeDb();

    await createConversationStore({ getDb: () => db }).findUserFolders('u1');

    const [template] = db.query.mock.calls[0];
    // Absence of a role must mean no elevated rights, not full ownership.
    expect(template.query).toContain('userRole: edge.role || null');
    expect(template.query).not.toContain('edge.role || "owner"');
  });

  it('defaults to unarchived root folders', async () => {
    const db = fakeDb();

    await createConversationStore({ getDb: () => db }).findUserFolders('u1');

    expect(db.query.mock.calls[0][0].bindVars).toMatchObject({ value0: 'users/u1', value1: false, value2: null });
  });

  it('guards the conversation list against dangling user edges', async () => {
    const db = fakeDb();

    await createConversationStore({ getDb: () => db }).findUserConversations('u1', { limit: 10, offset: 0 });

    const [template] = db.query.mock.calls[0];
    expect(template.query.indexOf('FILTER conversation != null')).toBeGreaterThan(-1);
    expect(template.query.indexOf('FILTER conversation != null')).toBeLessThan(
      template.query.indexOf('conversation.isArchived')
    );
  });

  it('finds the folder containing a conversation, null when none', async () => {
    const db = fakeDb();
    const store = createConversationStore({ getDb: () => db });

    await expect(store.findConversationFolder('conversations/c1')).resolves.toBe('folderConversations');
    const [template] = db.query.mock.calls[0];
    expect(template.query).toMatch(/IN folderConversations\b/);
    // A full document id is normalized, like every sibling read.
    expect(Object.values(template.bindVars)).toContain('conversations/c1');
    // The dangling-edge guard runs before the projection.
    expect(template.query.indexOf('FILTER folder != null')).toBeGreaterThan(-1);
    expect(template.query.indexOf('FILTER folder != null')).toBeLessThan(template.query.indexOf('RETURN {'));
    expect(template.query).toContain('addedAt: edge.addedAt');
    expect(template.query).toContain('addedBy: edge.addedBy');
    expect(template.query).toContain('name: folder.name');
    expect(template.query).toContain('parentFolderId: folder.parentFolderId');

    db.query.mockResolvedValueOnce({ all: jest.fn().mockResolvedValue([]) });
    await expect(store.findConversationFolder('c2')).resolves.toBeNull();
  });

  it('walks the folder path root first', async () => {
    const db = fakeDb();
    const byKey = {
      leaf: { _key: 'leaf', parentFolderId: 'mid' },
      mid: { _key: 'mid', parentFolderId: 'root' },
      root: { _key: 'root' }
    };
    db.collection = jest.fn(() => ({ document: jest.fn((key) => Promise.resolve(byKey[key])) }));

    const path = await createConversationStore({ getDb: () => db }).findFolderPath('folders/leaf');

    expect(path.map((folder) => folder._key)).toEqual(['root', 'mid', 'leaf']);
  });

  it('rejects when an ancestor is missing', async () => {
    const db = fakeDb();
    db.collection = jest.fn(() => ({
      document: jest.fn((key) =>
        key === 'gone'
          ? Promise.reject(new Error('document not found'))
          : Promise.resolve({ _key: key, parentFolderId: 'gone' })
      )
    }));

    await expect(createConversationStore({ getDb: () => db }).findFolderPath('leaf')).rejects.toThrow(
      'document not found'
    );
  });

  it.each([
    ['a two-node cycle', { a: { _key: 'a', parentFolderId: 'b' }, b: { _key: 'b', parentFolderId: 'a' } }],
    ['a self parent', { a: { _key: 'a', parentFolderId: 'a' } }]
  ])('refuses %s instead of looping', async (label, byKey) => {
    const db = fakeDb();
    // Yields AND is bounded: without the guard the walk fails by name after a
    // few reads instead of starving the event loop until Jest's timeout.
    let reads = 0;
    db.collection = jest.fn(() => ({
      document: jest.fn((key) => {
        reads += 1;
        if (reads > 10) return Promise.reject(new Error('unbounded walk'));
        return new Promise((resolve) => setImmediate(() => resolve(byKey[key])));
      })
    }));

    await expect(createConversationStore({ getDb: () => db }).findFolderPath('a')).rejects.toThrow(/cycle/);
  });

  it('finds the query a message answers, null when none', async () => {
    const db = fakeDb();
    const row = { query: { _key: 'q1' }, relationship: { responseType: 'answer', createdAt: 't' } };
    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(row) });
    const store = createConversationStore({ getDb: () => db });

    await expect(store.findOriginatingQuery('messages/m1')).resolves.toEqual(row);
    const [template] = db.query.mock.calls[0];
    expect(template.query).toMatch(/IN queryMessages\b/);
    expect(template.query).toMatch(/IN queries\b/);
    // The edge filter runs in the right direction: the message is edge._to.
    expect(template.query).toContain('edge._to == @');
    expect(template.query).toContain('createdAt: edge.createdAt');
    expect(Object.values(template.bindVars)).toContain('messages/m1');

    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(null) });
    await expect(store.findOriginatingQuery('m2')).resolves.toBeNull();
  });

  it('computes the conversation stats in one query', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue({ total: 2 }) });

    await expect(createConversationStore({ getDb: () => db }).getConversationStats('u1')).resolves.toEqual({
      total: 2
    });

    const store = createConversationStore({ getDb: () => db });
    // A full document id is normalized: never users/users/<key>.
    await store.getConversationStats('users/u1');
    const [template] = db.query.mock.calls[db.query.mock.calls.length - 1];
    expect(template.query).toMatch(/IN userConversations\b/);
    expect(Object.values(template.bindVars)).toContain('users/u1');
    expect(Object.values(template.bindVars)).not.toContain('users/users/u1');
  });

  it.each([
    [
      'searchConversations',
      'userConversations',
      { limit: 5, offset: 10, includeArchived: true },
      ['users/u1', true, 'tax', 10, 5],
      ['conv.title', 'conv.lastMessage', 'conv.category', 'conv.tags', 'msg.content']
    ],
    [
      'searchFolders',
      'userFolders',
      { includeArchived: false },
      ['users/u1', false, 'tax'],
      ['folder.name', 'folder.description', 'parentFolderId == folder._key']
    ]
  ])('%s searches %s and binds its filters', async (method, collection, options, binds, predicates) => {
    const db = fakeDb();

    await createConversationStore({ getDb: () => db })[method]('u1', 'tax', options);

    expect(db.query).toHaveBeenCalledTimes(1);
    const [template] = db.query.mock.calls[0];
    expect(template.query).toMatch(new RegExp(`IN ${collection}\\b`));
    for (const predicate of predicates) {
      expect(template.query).toContain(predicate);
    }
    // The RETURN projection, so a swapped result field goes red.
    expect(template.query).toContain('role: edge.role');
    // The page window is the tail of the bind list, in (offset, limit) order;
    // the leading values are asserted by presence (arangojs dedupes equals).
    const values = Object.values(template.bindVars);
    expect(values).toEqual(expect.arrayContaining(binds.slice(0, -2)));
    if (binds.length > 3) expect(values.slice(-2)).toEqual(binds.slice(-2));
  });

  it('lists the recent unarchived conversations', async () => {
    const db = fakeDb();

    const recent = await createConversationStore({ getDb: () => db }).findRecentConversations('u1', 7);

    expect(recent).toEqual(['userConversations']);
    const [template] = db.query.mock.calls[0];
    expect(template.query).toMatch(/IN userConversations\b/);
    expect(template.query).toContain('conv.isArchived == false');
    expect(template.query).toContain('lastMessageDetails: lastMessage');
    // The ordering is what makes the list 'recent'.
    expect(template.query).toContain('SORT conv.updated DESC');
    expect(template.query).toContain('SORT msg.sequence DESC');
    // The last-message subquery filters on the conversation KEY, which is
    // what messages store in conversationId.
    expect(template.query).toContain('msg.conversationId == conv._key');
    expect(Object.values(template.bindVars)).toEqual(['users/u1', 7]);
  });

  it.each([
    [0, 0],
    [null, 5],
    [undefined, 5]
  ])('normalizes a limit of %p to %p', async (limit, expected) => {
    const db = fakeDb();

    await createConversationStore({ getDb: () => db }).findRecentConversations('u1', limit);

    expect(Object.values(db.query.mock.calls[0][0].bindVars)).toEqual(['users/u1', expected]);
  });

  it('returns an existing message-query link without saving', async () => {
    const db = fakeDb();
    const queryMessages = { save: jest.fn() };
    db.collection = jest.fn(() => queryMessages);
    const store = createConversationStore({ getDb: () => db });
    const link = { queryId: 'queries/q1', messageId: 'messages/m1', responseType: 'primary', confidenceScore: 1 };

    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue({ _key: 'old' }) });
    await expect(store.ensureMessageQueryLink(link)).resolves.toEqual({ created: false, link: { _key: 'old' } });
    expect(queryMessages.save).not.toHaveBeenCalled();
    // The probe filters both ends of the edge, each on the right side.
    const [template] = db.query.mock.calls[0];
    expect(template.query.indexOf('edge._from ==')).toBeLessThan(template.query.indexOf('edge._to =='));
    expect(template.bindVars).toMatchObject({ value0: 'queries/q1', value1: 'messages/m1' });
  });

  it('creates the message-query link when absent, stamped by the store', async () => {
    const db = fakeDb();
    const queryMessages = { save: jest.fn().mockResolvedValue({ _key: 'e1' }) };
    db.collection = jest.fn(() => queryMessages);
    const link = { queryId: 'queries/q1', messageId: 'messages/m1', responseType: 'primary', confidenceScore: 1 };

    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(null) });
    await expect(createConversationStore({ getDb: () => db }).ensureMessageQueryLink(link)).resolves.toEqual({
      created: true,
      link: { _key: 'e1' }
    });
    expect(queryMessages.save).toHaveBeenCalledWith({
      // Deterministic key: a concurrent insert of the same pair collides on
      // the primary index instead of duplicating the edge.
      _key: '2-q1-2-m1',
      _from: 'queries/q1',
      _to: 'messages/m1',
      responseType: 'primary',
      confidenceScore: 1,
      createdAt: expect.any(String)
    });
  });

  it('re-reads the winner when a concurrent insert takes the link', async () => {
    const db = fakeDb();
    const winner = { _key: '2-q1-2-m1', _from: 'queries/q1', _to: 'messages/m1' };
    const queryMessages = {
      save: jest.fn().mockRejectedValue(Object.assign(new Error('unique constraint violated'), { errorNum: 1210 })),
      document: jest.fn().mockResolvedValue(winner)
    };
    db.collection = jest.fn(() => queryMessages);
    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(null) });

    await expect(
      createConversationStore({ getDb: () => db }).ensureMessageQueryLink({
        queryId: 'queries/q1',
        messageId: 'messages/m1',
        responseType: 'primary',
        confidenceScore: 1
      })
    ).resolves.toEqual({ created: false, link: winner });
    expect(queryMessages.document).toHaveBeenCalledWith('2-q1-2-m1');
  });

  it('appends a message as the next sequence of its conversation', async () => {
    const db = fakeDb();
    db.beginTransaction = jest.fn().mockResolvedValue(fakeTransaction());
    // The driver answers metadata plus `new` when asked (returnNew).
    const messages = {
      save: jest.fn((doc) => Promise.resolve({ _key: 'm2', _id: 'messages/m2', new: { _key: 'm2', ...doc } }))
    };
    db.collection = jest.fn(() => messages);
    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue({ sequence: 4 }) });

    const saved = await createConversationStore({ getDb: () => db }).appendMessage({
      conversationId: 'conversations/c1',
      content: 'hi',
      sender: 'user'
    });

    expect(saved).toMatchObject({ _key: 'm2', conversationId: 'c1', sequence: 5, readStatus: true, metadata: {} });
    expect(messages.save.mock.calls[0][1]).toEqual({ returnNew: true });
    expect(Object.values(db.query.mock.calls[0][0].bindVars)).toContain('c1');
  });

  it('assigns the sequence under an exclusive lock so concurrent appends cannot share it', async () => {
    const db = fakeDb();
    const messages = {
      save: jest.fn((doc) => Promise.resolve({ _key: 'm2', new: { _key: 'm2', ...doc } }))
    };
    db.collection = jest.fn(() => messages);
    db.beginTransaction = jest.fn().mockResolvedValue(fakeTransaction());
    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue({ sequence: 4 }) });

    const saved = await createConversationStore({ getDb: () => db }).appendMessage({
      conversationId: 'conversations/c1',
      content: 'hi',
      sender: 'user'
    });

    expect(saved).toMatchObject({ _key: 'm2', sequence: 5 });
    // The lock is taken before the read, so two appends serialize instead of
    // both reading 4 and both writing 5.
    expect(db.beginTransaction).toHaveBeenCalledWith({ exclusive: ['messages'] });
    expect(db.beginTransaction.mock.invocationCallOrder[0]).toBeLessThan(db.query.mock.invocationCallOrder[0]);
  });

  it('stores every reference snapshot, reporting the failures', async () => {
    const db = fakeDb();
    const conversationFiles = {
      save: jest.fn((snapshot) =>
        snapshot.fileId === 'files/bad' ? Promise.reject(new Error('boom')) : Promise.resolve({ _key: snapshot.fileId })
      )
    };
    db.collection = jest.fn(() => conversationFiles);

    const result = await createConversationStore({ getDb: () => db }).linkReferenceDocuments({
      conversationId: 'c1',
      messageId: 'm1',
      documents: [{ fileId: 'a' }, { fileId: 'files/bad' }]
    });

    expect(db.collection).toHaveBeenCalledWith('conversationFiles');
    expect(result).toEqual({ stored: 1, failed: [{ fileId: 'files/bad', reason: 'boom' }] });
    expect(conversationFiles.save).toHaveBeenCalledTimes(2);
    // A bare id is stored as a full document id; the batch ids are stamped.
    expect(conversationFiles.save.mock.calls[0][0]).toMatchObject({
      fileId: 'files/a',
      conversationId: 'c1',
      messageId: 'm1'
    });
  });

  it('marks the named messages read, or all of them', async () => {
    const db = fakeDb();
    // RETURN NEW._key: the rows are ids.
    db.query.mockResolvedValue({ all: jest.fn().mockResolvedValue(['m1']) });
    const store = createConversationStore({ getDb: () => db });

    await expect(store.markMessagesAsRead('conversations/c1', ['m1'])).resolves.toEqual({
      count: 1,
      ids: ['m1']
    });
    const named = db.query.mock.calls[0][0];
    // The key is normalized: the stored field carries the bare key.
    expect(Object.values(named.bindVars)).toEqual(expect.arrayContaining([['m1'], 'c1']));
    expect(Object.values(named.bindVars)).not.toContain('conversations/c1');
    // The filter (both ends) runs before the update.
    expect(named.query.indexOf('FILTER msg._key IN @')).toBeLessThan(named.query.indexOf('UPDATE msg'));
    expect(named.query.indexOf('msg.conversationId == @')).toBeLessThan(named.query.indexOf('UPDATE msg'));

    await store.markMessagesAsRead('c1', null);
    expect(db.query.mock.calls[1][0].query).toContain('msg.conversationId == @');
    // The "all" branch, not the named one.
    expect(db.query.mock.calls[1][0].query).not.toContain('msg._key IN @');

    await expect(store.markMessagesAsRead('c1', 'm1')).rejects.toThrow(/must be an array/);
  });

  it('touches the user conversation edge', async () => {
    const db = fakeDb();
    const store = createConversationStore({ getDb: () => db });

    await store.touchUserConversation('conversations/c1');
    const touchAql = db.query.mock.calls[0][0];
    expect(touchAql.query).toMatch(/IN userConversations\b/);
    // The owner edge is resolved inside the store from the conversation id.
    expect(touchAql.query).toContain("edge.role == 'owner'");
    expect(Object.values(touchAql.bindVars)).toEqual(expect.arrayContaining(['conversations/c1']));
  });

  describe('folder membership', () => {
    it('creates the folder and its user edge', async () => {
      const db = fakeDb();
      const folders = { save: jest.fn().mockResolvedValue({ _key: 'k1', name: 'normalized' }) };
      const userFolders = { save: jest.fn().mockResolvedValue({ _key: 'e1' }) };
      db.collection = jest.fn((name) => (name === 'folders' ? folders : userFolders));

      const folder = await createConversationStore({ getDb: () => db }).createFolder({
        userId: 'u1',
        userKey: 'u1',
        name: 'n',
        order: 2
      });

      // The stored document wins: save answered _key k1.
      expect(folder).toMatchObject({ _key: 'k1', userId: 'u1', name: 'normalized', order: 2 });
      expect(folders.save).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', name: 'n', order: 2 }));
      expect(userFolders.save).toHaveBeenCalledWith(
        expect.objectContaining({ _from: 'users/u1', _to: 'folders/k1', role: 'owner' })
      );
    });

    it('updates a folder and answers the access questions', async () => {
      const db = fakeDb();
      const folders = { update: jest.fn().mockResolvedValue({ new: { _key: 'f1', name: 'x' } }) };
      db.collection = jest.fn(() => folders);
      const store = createConversationStore({ getDb: () => db });

      await expect(store.updateFolder('folders/f1', { name: 'x' })).resolves.toEqual({ _key: 'f1', name: 'x' });
      expect(folders.update).toHaveBeenCalledWith('f1', { name: 'x' }, { returnNew: true });

      db.query.mockResolvedValue({ next: jest.fn().mockResolvedValue(1) });
      await expect(store.hasFolderAccess('f1', 'u1')).resolves.toBe(true);
      await expect(store.hasConversationAccess('c1', 'u1')).resolves.toBe(true);
      await expect(store.hasConversationOwnership('c1', 'u1')).resolves.toBe(true);
      expect(Object.values(db.query.mock.calls[0][0].bindVars)).toEqual(['folders/f1', 'users/u1']);
      expect(Object.values(db.query.mock.calls[1][0].bindVars)).toEqual(['conversations/c1', 'users/u1']);
      // Owner-only (#2441): the ownership read filters the edge's role.
      expect(db.query.mock.calls[2][0].query).toContain("edge.role == 'owner'");
      expect(Object.values(db.query.mock.calls[2][0].bindVars)).toEqual(['conversations/c1', 'users/u1']);

      db.query.mockResolvedValue({ next: jest.fn().mockResolvedValue(null) });
      await expect(store.hasFolderAccess('f1', 'u1')).resolves.toBe(false);
    });

    it('finds, saves and removes the membership edges', async () => {
      const db = fakeDb();
      const folderConversations = { save: jest.fn().mockResolvedValue({ _key: 'e2' }), remove: jest.fn() };
      db.collection = jest.fn(() => folderConversations);
      const store = createConversationStore({ getDb: () => db });

      db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue({ _key: 'e1', _from: 'folders/f1' }) });
      await expect(store.findMembershipEdgeByConversation('c1')).resolves.toMatchObject({ _key: 'e1' });
      db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(null) });
      await expect(store.findMembershipEdgeInFolder('f1', 'c1')).resolves.toBeNull();

      await expect(
        store.saveFolderConversation({ folderId: 'f1', conversationId: 'c1', addedBy: 'u1' })
      ).resolves.toEqual({
        _key: 'e2'
      });
      expect(folderConversations.save).toHaveBeenCalledWith(
        expect.objectContaining({ _from: 'folders/f1', _to: 'conversations/c1', addedBy: 'u1' })
      );

      await store.removeFolderConversation('e2');
      expect(folderConversations.remove).toHaveBeenCalledWith('e2');
    });
  });

  describe('moveConversationMembership', () => {
    function setUp(existingEdge) {
      const db = fakeDb();
      const edges = {
        save: jest.fn().mockResolvedValue({ _key: 'e-new' }),
        remove: jest.fn().mockResolvedValue(undefined)
      };
      db.collection = jest.fn(() => edges);
      // The depth counter records whether the read ran while a step was active.
      const state = { depth: 0, readDepth: null };
      const trx = fakeTransaction({
        step: jest.fn(async (fn) => {
          state.depth += 1;
          try {
            return await fn();
          } finally {
            state.depth -= 1;
          }
        })
      });
      db.beginTransaction = jest.fn().mockResolvedValue(trx);
      db.query.mockImplementationOnce(() => {
        state.readDepth = state.depth;
        return Promise.resolve({ next: jest.fn().mockResolvedValue(existingEdge) });
      });
      return { db, edges, trx, state, store: createConversationStore({ getDb: () => db }) };
    }

    it('moves an existing edge to the target folder', async () => {
      const { db, edges, trx, state, store } = setUp({ _key: 'e1', _from: 'folders/f1' });

      await expect(
        store.moveConversationMembership({ conversationId: 'c1', targetFolderId: 'f2', addedBy: 'u1' })
      ).resolves.toEqual({ noChangesNeeded: false, sourceFolderId: 'f1' });

      expect(edges.remove).toHaveBeenCalledWith('e1');
      expect(edges.save).toHaveBeenCalledWith(
        expect.objectContaining({ _from: 'folders/f2', _to: 'conversations/c1' })
      );
      expect(trx.commit).toHaveBeenCalled();
      expect(trx.abort).not.toHaveBeenCalled();
      // The membership read ran INSIDE the transaction, on ONE batch: the
      // step callback's single arangojs call must never need a second round
      // trip, which would run without the transaction id.
      expect(state.readDepth).toBe(1);
      expect(db.query.mock.calls[0][0].query).toContain('LIMIT 1');
    });

    it('is a no-op when the edge is already in the target folder', async () => {
      const { edges, trx, store } = setUp({ _key: 'e2', _from: 'folders/f2' });

      await expect(
        store.moveConversationMembership({ conversationId: 'c1', targetFolderId: 'f2', addedBy: 'u1' })
      ).resolves.toMatchObject({ noChangesNeeded: true });

      expect(edges.remove).not.toHaveBeenCalled();
      expect(trx.commit).toHaveBeenCalled();
    });

    it('moves to root by removing the edge only', async () => {
      const { edges, trx, store } = setUp({ _key: 'e3', _from: 'folders/f1' });

      await expect(
        store.moveConversationMembership({ conversationId: 'c1', targetFolderId: null, addedBy: 'u1' })
      ).resolves.toMatchObject({ sourceFolderId: 'f1' });

      expect(edges.remove).toHaveBeenCalledWith('e3');
      expect(edges.save).not.toHaveBeenCalled();
      expect(trx.commit).toHaveBeenCalled();
    });

    it('creates the edge when the conversation is at root', async () => {
      const { edges, trx, store } = setUp(null);

      await expect(
        store.moveConversationMembership({ conversationId: 'c1', targetFolderId: 'f2', addedBy: 'u1' })
      ).resolves.toEqual({ noChangesNeeded: false, sourceFolderId: null });

      expect(edges.save).toHaveBeenCalledWith(expect.objectContaining({ _from: 'folders/f2' }));
      expect(trx.commit).toHaveBeenCalled();
    });

    it('is a no-op for a root conversation moved to root', async () => {
      const { edges, trx, store } = setUp(null);

      await expect(
        store.moveConversationMembership({ conversationId: 'c1', targetFolderId: null, addedBy: 'u1' })
      ).resolves.toEqual({ noChangesNeeded: true, sourceFolderId: null });

      expect(edges.save).not.toHaveBeenCalled();
      expect(edges.remove).not.toHaveBeenCalled();
      expect(trx.commit).toHaveBeenCalled();
    });

    it('rethrows the commit error even when the abort also fails', async () => {
      const { trx, store } = setUp({ _key: 'e5', _from: 'folders/f1' });
      trx.commit.mockRejectedValueOnce(new Error('commit-failed'));
      trx.abort.mockRejectedValueOnce(new Error('abort-failed'));

      await expect(
        store.moveConversationMembership({ conversationId: 'c1', targetFolderId: 'f2', addedBy: 'u1' })
      ).rejects.toThrow('commit-failed');
      expect(trx.abort).toHaveBeenCalled();
    });

    it('aborts and rethrows the original failure', async () => {
      const { edges, trx, store } = setUp({ _key: 'e4', _from: 'folders/f1' });
      edges.remove.mockRejectedValueOnce(new Error('boom'));

      await expect(
        store.moveConversationMembership({ conversationId: 'c1', targetFolderId: 'f2', addedBy: 'u1' })
      ).rejects.toThrow('boom');

      expect(trx.abort).toHaveBeenCalled();
      expect(trx.commit).not.toHaveBeenCalled();
    });
  });

  it('applies the folder order in one batched statement, parent re-checked', async () => {
    const db = fakeDb();
    const trx = fakeTransaction();
    db.beginTransaction = jest.fn().mockResolvedValue(trx);
    db.query.mockResolvedValueOnce({ all: jest.fn().mockResolvedValue(['f1', 'f2']) });
    const store = createConversationStore({ getDb: () => db });

    await store.applyFolderOrder(
      [
        { folderId: 'f1', order: 0 },
        { folderId: 'f2', order: 1 }
      ],
      'p1'
    );

    expect(trx.step).toHaveBeenCalledTimes(1);
    const [template] = db.query.mock.calls[0];
    expect(template.query).toContain('FOR f IN folders');
    expect(template.query).toContain('FILTER f.parentFolderId == @');
    expect(template.query).toContain('UPDATE f WITH { order: o.order } IN folders');
    expect(Object.values(template.bindVars)).toEqual(
      expect.arrayContaining([
        [
          { folderId: 'f1', order: 0 },
          { folderId: 'f2', order: 1 }
        ],
        'p1'
      ])
    );
    expect(trx.commit).toHaveBeenCalled();

    // The parent moved between the caller's check and the write: fewer rows
    // updated than asked, so the transaction aborts.
    db.query.mockResolvedValueOnce({ all: jest.fn().mockResolvedValue([]) });
    await expect(store.applyFolderOrder([{ folderId: 'f3', order: 2 }], 'p1')).rejects.toThrow(/f3 no longer belong/);
    expect(trx.abort).toHaveBeenCalled();
  });

  it('reads a folder membership and its children', async () => {
    const db = fakeDb();
    const store = createConversationStore({ getDb: () => db });

    await expect(store.findFolderConversationLinks('folders/f1')).resolves.toEqual(['folderConversations']);
    const [linksAql] = db.query.mock.calls[0];
    expect(Object.values(linksAql.bindVars)).toContain('folders/f1');
    // The edge is filtered on its source and projected to business fields.
    expect(linksAql.query).toContain('FILTER edge._from ==');
    expect(linksAql.query).toContain('edgeKey: edge._key');
    expect(linksAql.query).toContain('conversationId: PARSE_IDENTIFIER(edge._to).key');

    await expect(store.findChildFolderKeys('folders/f1')).resolves.toEqual(['folders']);
    expect(Object.values(db.query.mock.calls[1][0].bindVars)).toContain('f1');
    expect(Object.values(db.query.mock.calls[1][0].bindVars)).not.toContain('folders/folders/f1');
  });

  describe('conversation writes', () => {
    it('saves the conversation and returns the stored document', async () => {
      const db = fakeDb();
      const convs = {
        save: jest.fn((doc) => Promise.resolve({ _key: 'k1', _id: 'conversations/k1', new: { _key: 'k1', ...doc } }))
      };
      db.collection = jest.fn(() => convs);

      const saved = await createConversationStore({ getDb: () => db }).saveConversation({ title: 't' });

      // The document, not just the metadata the driver answers by default.
      expect(saved).toMatchObject({ _key: 'k1', title: 't', messageCount: 0 });
      // The key is the database's: nothing pre-minted in the payload.
      expect(convs.save.mock.calls[0][0]).not.toHaveProperty('_key');
      expect(convs.save).toHaveBeenCalledWith(expect.objectContaining({ title: 't', messageCount: 0 }), {
        returnNew: true
      });
    });

    it('wires the owner and category edges', async () => {
      const db = fakeDb();
      const edges = { save: jest.fn().mockResolvedValue({ _key: 'e1' }) };
      db.collection = jest.fn(() => edges);
      const store = createConversationStore({ getDb: () => db });

      await store.saveUserConversation({ userKey: 'u1', conversationKey: 'c1' });
      expect(edges.save).toHaveBeenCalledWith(
        expect.objectContaining({ _from: 'users/u1', _to: 'conversations/c1', role: 'owner' })
      );

      await store.saveConversationCategory({ conversationKey: 'c1', categoryId: 'cat1' });
      expect(edges.save).toHaveBeenCalledWith(
        expect.objectContaining({ _from: 'conversations/c1', _to: 'serviceCategories/cat1', relevanceScore: 1 })
      );
    });

    it('updates fields and replaces the category link', async () => {
      const db = fakeDb();
      const convs = { update: jest.fn().mockResolvedValue({ new: { _key: 'c1', title: 'x' } }) };
      const cats = { save: jest.fn().mockResolvedValue({ _key: 'e2' }) };
      db.collection = jest.fn((name) => (name === 'conversations' ? convs : cats));
      const store = createConversationStore({ getDb: () => db });

      await expect(store.updateConversationFields('conversations/c1', { title: 'x' })).resolves.toEqual({
        _key: 'c1',
        title: 'x'
      });
      expect(convs.update).toHaveBeenCalledWith('c1', { title: 'x' }, { returnNew: true });

      // The writes must run WHILE the step is active: asserting it makes the
      // "both or neither" contract real.
      let active = false;
      const trx = fakeTransaction({
        step: jest.fn(async (fn) => {
          active = true;
          try {
            return await fn();
          } finally {
            active = false;
          }
        })
      });
      db.beginTransaction = jest.fn().mockResolvedValue(trx);
      db.query = jest.fn(() => {
        expect(active).toBe(true);
        return Promise.resolve({});
      });
      cats.save = jest.fn(() => {
        expect(active).toBe(true);
        return Promise.resolve({ _key: 'e2' });
      });
      await store.replaceConversationCategory({ conversationId: 'c1', categoryId: 'cat1' });
      expect(db.query.mock.calls[0][0].query).toContain('REMOVE edge IN conversationCategories');
      expect(Object.values(db.query.mock.calls[0][0].bindVars)).toContain('conversations/c1');
      expect(cats.save).toHaveBeenCalledWith(
        expect.objectContaining({ _from: 'conversations/c1', _to: 'serviceCategories/cat1' })
      );
      expect(trx.step).toHaveBeenCalledTimes(2);
      expect(trx.commit).toHaveBeenCalled();
    });

    it('aborts the category replacement when the new edge cannot be saved', async () => {
      const db = fakeDb();
      const cats = { save: jest.fn().mockRejectedValue(new Error('lock')) };
      db.collection = jest.fn(() => cats);
      const trx = fakeTransaction();
      db.beginTransaction = jest.fn().mockResolvedValue(trx);
      db.query.mockResolvedValueOnce({});

      await expect(
        createConversationStore({ getDb: () => db }).replaceConversationCategory({
          conversationId: 'c1',
          categoryId: 'cat1'
        })
      ).rejects.toThrow('lock');

      expect(trx.abort).toHaveBeenCalled();
      expect(trx.commit).not.toHaveBeenCalled();
    });

    it('reads a category name by key', async () => {
      const db = fakeDb();
      db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue('Health') });

      await expect(createConversationStore({ getDb: () => db }).findCategoryName('cat1')).resolves.toBe('Health');
    });
  });

  it('deletes the conversation graph in one transaction', async () => {
    const db = fakeDb();
    const convs = { remove: jest.fn().mockResolvedValue(undefined) };
    db.collection = jest.fn(() => convs);
    const trx = fakeTransaction();
    db.beginTransaction = jest.fn().mockResolvedValue(trx);
    let active = false;
    trx.step.mockImplementation(async (fn) => {
      active = true;
      try {
        return await fn();
      } finally {
        active = false;
      }
    });
    db.query.mockImplementation((template) => {
      // Every write runs while its step is active.
      expect(active).toBe(true);
      const rows = template.query.includes('LENGTH(removed)') ? [2] : [];
      return Promise.resolve({ all: jest.fn().mockResolvedValue(rows), next: jest.fn().mockResolvedValue(rows[0]) });
    });

    const deleted = await createConversationStore({ getDb: () => db }).deleteConversationGraph('conversations/c1');

    expect(deleted).toBe(2);
    expect(trx.commit).toHaveBeenCalled();
    expect(convs.remove).toHaveBeenCalledWith('c1');
    // The collection list is the transaction's contract.
    expect(db.beginTransaction.mock.calls[0][0].write).toEqual(
      expect.arrayContaining([
        'messages',
        'queryMessages',
        'userConversations',
        'conversationCategories',
        'conversations',
        'conversationFiles'
      ])
    );

    const texts = db.query.mock.calls.map(([template]) => template.query).join('\n');
    for (const fragment of [
      'REMOVE edge IN queryMessages',
      'REMOVE msg IN messages',
      'REMOVE edge IN userConversations',
      'REMOVE edge IN conversationCategories',
      'REMOVE doc IN conversationFiles'
    ]) {
      expect(texts).toContain(fragment);
    }
  });

  it('purges the user chat graph in one transaction', async () => {
    const db = fakeDb();
    const trx = fakeTransaction();
    db.beginTransaction = jest.fn().mockResolvedValue(trx);
    let active = false;
    trx.step.mockImplementation(async (fn) => {
      active = true;
      try {
        return await fn();
      } finally {
        active = false;
      }
    });
    db.query.mockImplementation((template) => {
      // Every write runs while its step is active.
      expect(active).toBe(true);
      // The read step answers the ownership sets; the removal step answers
      // one counts row.
      const row = template.query.includes('RETURN { convIds')
        ? { convIds: [], folderIds: [], convKeys: [], msgIds: [], queryIds: [] }
        : { conversations: 3, messages: 3, folders: 3, queries: 3, edges: 18 };
      return Promise.resolve({ next: jest.fn().mockResolvedValue(row) });
    });

    const purged = await createConversationStore({ getDb: () => db }).purgeUserChatGraph({
      userKey: 'u1',
      issSub: 'iss:v1'
    });

    expect(purged).toEqual({
      conversations: 3,
      messages: 3,
      folders: 3,
      queries: 3,
      edges: 18
    });
    expect(trx.commit).toHaveBeenCalled();

    // The transaction's write set covers every chat-history collection the
    // purge touches.
    expect(db.beginTransaction.mock.calls[0][0].write).toEqual(
      expect.arrayContaining([
        'messages',
        'queryMessages',
        'queries',
        'userConversations',
        'conversationCategories',
        'conversations',
        'conversationFiles',
        'folderConversations',
        'folders',
        'userFolders'
      ])
    );

    const texts = db.query.mock.calls.map(([template]) => template.query).join('\n');
    for (const fragment of [
      'REMOVE doc IN messages',
      'REMOVE q IN queries',
      'REMOVE edge IN queryMessages',
      'REMOVE edge IN conversationCategories',
      'REMOVE doc IN conversationFiles',
      'REMOVE edge IN folderConversations',
      'REMOVE edge IN userConversations',
      'REMOVE edge IN userFolders',
      'REMOVE c IN conversations',
      'REMOVE f IN folders'
    ]) {
      expect(texts).toContain(fragment);
    }

    // Two round trips only: the ownership-set read and ONE removal query —
    // the transaction's write locks on ten collections are held across
    // every round trip, so each extra step queues concurrent chat writes.
    expect(db.query.mock.calls.length).toBe(2);

    // The ownership anchors are bound values, never inlined: the user edges
    // read the users/<key> id, the queries leg the caller's iss_sub.
    const readTemplate = db.query.mock.calls
      .map(([template]) => template)
      .find((template) => template.query.includes('RETURN { convIds'));
    const bindValues = Object.values(readTemplate.bindVars);
    expect(bindValues).toContain('users/u1');
    expect(bindValues).toContain('iss:v1');

    // Both ownership legs filter on edge.role == 'owner' (#2441) — a shared
    // (viewer/editor) edge gives access, not ownership, so a reset must
    // never destroy a conversation or folder another user created and
    // shared. FOUR occurrences: the two id-set reads in the read template
    // and the two ownership-edge removals in the removal template — the
    // shared predicate is the same fragment helper at all four sites.
    const ownerOccurrences =
      db.query.mock.calls
        .map(([template]) => template.query)
        .join('\n')
        .split("edge.role == 'owner'").length - 1;
    expect(ownerOccurrences).toBe(4);
  });

  it('sweeps other users edges that target the purged conversations and folders (#3391)', async () => {
    const db = fakeDb();
    const trx = fakeTransaction();
    db.beginTransaction = jest.fn().mockResolvedValue(trx);
    trx.step.mockImplementation(async (fn) => fn());
    db.query.mockImplementation((template) => {
      const row = template.query.includes('RETURN { convIds')
        ? { convIds: ['conversations/c1'], folderIds: ['folders/f1'], convKeys: ['c1'], msgIds: [], queryIds: [] }
        : { conversations: 1, messages: 0, folders: 1, queries: 0, edges: 3 };
      return Promise.resolve({ next: jest.fn().mockResolvedValue(row) });
    });

    await createConversationStore({ getDb: () => db }).purgeUserChatGraph({ userKey: 'u1', issSub: null });

    const readTemplate = db.query.mock.calls
      .map(([template]) => template.query)
      .find((q) => q.includes('RETURN { convIds'));
    const removalTemplate = db.query.mock.calls
      .map(([template]) => template.query)
      .find((q) => !q.includes('RETURN { convIds'));

    // The id-set reads stay owner-filtered — a shared edge must never feed
    // the purge sets (#2441).
    expect(readTemplate).not.toContain('edge._to IN');

    // Another user's viewer/editor edge to a purged OWNED conversation or
    // folder targets a removed row — garbage, swept with the purge. One
    // sweep leg per user-edge collection, anchored on the owner-derived
    // id set (never a fresh scan of the edge collection).
    expect(removalTemplate).toMatch(
      /FOR edge IN userConversations FILTER \(edge\._from == @\w+ AND edge\.role == 'owner'\) OR edge\._to IN @\w+/
    );
    expect(removalTemplate).toMatch(
      /FOR edge IN userFolders FILTER \(edge\._from == @\w+ AND edge\.role == 'owner'\) OR edge\._to IN @\w+/
    );
  });

  it('skips the queries leg when the caller carries no iss_sub', async () => {
    const db = fakeDb();
    const trx = fakeTransaction();
    db.beginTransaction = jest.fn().mockResolvedValue(trx);
    trx.step.mockImplementation(async (fn) => fn());
    db.query.mockImplementation((template) => {
      const row = template.query.includes('RETURN { convIds')
        ? { convIds: [], folderIds: [], convKeys: [], msgIds: [], queryIds: [] }
        : { conversations: 0, messages: 0, folders: 0, queries: 0, edges: 0 };
      return Promise.resolve({ next: jest.fn().mockResolvedValue(row) });
    });

    await createConversationStore({ getDb: () => db }).purgeUserChatGraph({ userKey: 'u1', issSub: null });

    // A null issSub must never produce a `userId == null` filter: that would
    // match every ownerless (partial) query document, not this caller's.
    const texts = db.query.mock.calls.map(([template]) => template.query).join('\n');
    expect(texts).not.toContain('q.userId');
    expect(texts).toContain('LET queryIds = []');
  });

  it('reads a query document by key, or by its bare id', async () => {
    const db = fakeDb();
    const queries = { document: jest.fn().mockResolvedValue({ _key: 'q1', text: 't' }) };
    db.collection = jest.fn(() => queries);
    const store = createConversationStore({ getDb: () => db });

    await expect(store.findQuery('queries/q1')).resolves.toEqual({ _key: 'q1', text: 't' });
    await expect(store.findQuery('q1')).resolves.toEqual({ _key: 'q1', text: 't' });
    expect(queries.document).toHaveBeenNthCalledWith(1, 'q1');
    expect(queries.document).toHaveBeenNthCalledWith(2, 'q1');

    // A foreign prefix is a miss, never a lookup of another collection's key.
    await expect(store.findQuery('messages/abc')).rejects.toMatchObject({ statusCode: 404 });
    expect(queries.document).toHaveBeenCalledTimes(2); // the two valid reads only

    // Absent -> the domain's 404, not the driver error.
    const arangoMissing = Object.assign(new Error('not found'), { errorNum: 1202, code: 404 });
    queries.document.mockRejectedValueOnce(arangoMissing);
    await expect(store.findQuery('nope')).rejects.toMatchObject({ statusCode: 404 });

    // A connection error is rethrown unchanged, never remapped to 404.
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    queries.document.mockRejectedValueOnce(refused);
    await expect(store.findQuery('q2')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('removes a folder graph in one transaction, reparenting its children', async () => {
    const db = fakeDb();
    const folders = { remove: jest.fn().mockResolvedValue(undefined) };
    db.collection = jest.fn((name) => {
      if (name !== 'folders') throw new Error(`unexpected collection ${name}`);
      return folders;
    });
    const trx = fakeTransaction();
    db.beginTransaction = jest.fn().mockResolvedValue(trx);
    const store = createConversationStore({ getDb: () => db });

    await store.deleteFolderGraph({ folderId: 'folders/f1' });

    const templates = db.query.mock.calls.map(([template]) => template);
    // Every membership edge FROM the folder goes: a key list read before the
    // transaction goes stale, and an edge added meanwhile would survive as a
    // dangling edge to a removed folder.
    const links = templates.find((template) => template.query.includes('REMOVE edge IN folderConversations'));
    expect(links.query).toContain('FILTER edge._from == @');
    expect(Object.values(links.bindVars)).toContain('folders/f1');
    expect(db.beginTransaction).toHaveBeenCalledWith({
      write: expect.arrayContaining(['folders', 'userFolders', 'folderConversations'])
    });
    const userEdges = templates.find((template) => template.query.includes('REMOVE edge IN userFolders'));
    expect(Object.values(userEdges.bindVars)).toContain('folders/f1');
    const reparent = templates.find((template) => template.query.includes('parentFolderId: null'));
    // Scans by parent, not by a stale key list.
    expect(reparent.query).toContain('FILTER folder.parentFolderId == @');
    expect(Object.values(reparent.bindVars)).toContain('f1');
    expect(folders.remove).toHaveBeenCalledWith('f1');
    expect(trx.commit).toHaveBeenCalled();
  });

  it('ensures the category edge and the displayed name together', async () => {
    const db = fakeDb();
    const trx = fakeTransaction();
    db.beginTransaction = jest.fn().mockResolvedValue(trx);
    db.query.mockImplementation((template) => {
      const text = template.query;
      if (text.includes('IN serviceCategories'))
        return Promise.resolve({ next: jest.fn().mockResolvedValue('Health') });
      if (text.includes('LIMIT 1') && text.includes('conversationCategories'))
        return Promise.resolve({ next: jest.fn().mockResolvedValue(null) });
      if (text.includes('UPDATE conv WITH')) return Promise.resolve({ next: jest.fn().mockResolvedValue('c1') });
      return Promise.resolve({ next: jest.fn().mockResolvedValue(null) });
    });

    await expect(
      createConversationStore({ getDb: () => db }).ensureConversationCategory('conversations/c1', 'cat1')
    ).resolves.toEqual({ linked: true });

    const templates = db.query.mock.calls.map(([template]) => template);
    const insert = templates.find((template) => template.query.includes('INSERT {'));
    expect(Object.values(insert.bindVars)).toEqual(
      expect.arrayContaining(['conversations/c1', 'serviceCategories/cat1'])
    );
    const update = templates.find((template) => template.query.includes('UPDATE conv WITH'));
    expect(Object.values(update.bindVars)).toContain('Health');
    expect(db.beginTransaction.mock.calls[0][0].write).toEqual(
      expect.arrayContaining(['conversationCategories', 'conversations'])
    );
    expect(trx.commit).toHaveBeenCalled();
  });

  it('writes nothing toward an unknown category', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(null) });

    await expect(
      createConversationStore({ getDb: () => db }).ensureConversationCategory('c1', 'ghost')
    ).resolves.toEqual({ linked: false, reason: 'unknown-category' });
    // Only the name lookup ran: no edge, no document update.
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  it('touches the conversation stats', async () => {
    const db = fakeDb();

    await createConversationStore({ getDb: () => db }).touchConversationStats('conversations/c1', 'hello');

    const [template] = db.query.mock.calls[0];
    // Positional: the key filters the document, the snippet is the stored preview.
    expect(Object.values(template.bindVars)).toEqual(['c1', 'hello', expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)]);
    expect(template.query).toContain('FILTER doc._key == @');
    expect(template.query).toContain('messageCount: doc.messageCount + 1');
    expect(template.query).toContain('updated: @');
  });

  it('reads the conversation of one message', async () => {
    const db = fakeDb();
    const cursor = { next: jest.fn().mockResolvedValue({ conversationId: 'conv-1' }) };
    db.query.mockResolvedValueOnce(cursor);

    await expect(createConversationStore({ getDb: () => db }).findMessageConversation('msg-1')).resolves.toEqual({
      conversationId: 'conv-1'
    });

    const [template] = db.query.mock.calls[0];
    expect(template.query).toContain('FOR msg IN messages');
    expect(template.query).toContain('FILTER msg._key == @');
    expect(Object.values(template.bindVars)).toEqual(['msg-1']);
  });

  it('answers null when no message carries the key', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(null) });

    await expect(createConversationStore({ getDb: () => db }).findMessageConversation('missing')).resolves.toBeNull();
  });

  it('normalizes a missing conversationId to null', async () => {
    const db = fakeDb();
    db.query.mockResolvedValueOnce({ next: jest.fn().mockResolvedValue({}) });

    await expect(createConversationStore({ getDb: () => db }).findMessageConversation('msg-1')).resolves.toEqual({
      conversationId: null
    });
  });

  it('binds each query the identifier it filters on', async () => {
    const db = fakeDb();
    conversations.document.mockResolvedValue({ _key: 'abc' });

    await createConversationStore({ getDb: () => db }).findConversationDetail('abc');

    const templateFor = (needle) =>
      db.query.mock.calls.map(([template]) => template).find((template) => template.query.includes(needle));
    // The messages and files queries filter on the bare key; the category and
    // owner queries on the full conversations/<key> id.
    expect(Object.values(templateFor('IN messages').bindVars)).toContain('abc');
    expect(Object.values(templateFor('IN conversationFiles').bindVars)).toContain('abc');
    expect(Object.values(templateFor('IN conversationCategories').bindVars)).toContain('conversations/abc');
    expect(Object.values(templateFor('IN userConversations').bindVars)).toContain('conversations/abc');
  });
});
