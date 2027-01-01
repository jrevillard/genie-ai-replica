// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// In-memory ArangoDB mock for the repository-service unit tests. Implements the
// subset of arangojs the OKF services use (collection().save/firstExample/document/
// update + db.query cursor). Collection handles are cached per name (like real
// arangojs), so a test can program a handle's method before triggering the service:
//   jest.mock('../shared-lib/db-connection-service', () => {
//     const mockDb = require('../mocks/arango-mock').createMockDb();
//     return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
//   });
//
// THE EXISTENCE MODEL (the server's, not a mock's own): a collection EXISTS
// from the moment it is created — empty or not. So the store entry IS the
// collection's existence, and the two probes of it AGREE: `exists()` and
// `listCollections()` answer the same question (#2616 — the mock used to
// answer `exists()` on document presence, so an empty collection read as
// missing while the inventory listed it). Asking for a handle is a LOOKUP,
// not a create: `db.collection('x')` alone does not bring the collection into
// existence. The first WRITE creates it — the server would refuse that write
// on an absent collection (errorNum 1202); the mock stays lenient so a test
// does not have to provision every collection it writes into.

function createMockDb() {
  const stores = {}; // collectionName -> { key: doc } — the collection EXISTS iff it has an entry here
  const handles = {}; // collectionName -> cached handle (stable across calls)
  const graphNames = new Set(); // the named graphs the database knows

  function handleFor(name) {
    if (handles[name]) return handles[name];
    // The handle's OWN name is mutable: the driver rebinds it on a rename
    // (arangojs collection.js:184-187 — `this._name = newName`), so a
    // write through a renamed handle lands in the RENAMED collection.
    let currentName = name;
    const store = () => (stores[currentName] = stores[currentName] || {});
    const handle = {
      exists: jest.fn(async () => !!stores[currentName]),
      create: jest.fn(async () => {
        store();
      }),
      ensureIndex: jest.fn(async () => {}),
      save: jest.fn(async (doc) => {
        const s = store();
        const k = doc._key || doc.repo_id || `k${++counter}`;
        s[k] = { ...doc, _key: k, _id: `${currentName}/${k}`, _rev: '1' };
        return { ...s[k] };
      }),
      firstExample: jest.fn(async (ex) => {
        const s = stores[currentName];
        const found = s && Object.values(s).find((d) => Object.keys(ex).every((k) => d[k] === ex[k]));
        return found ? { ...found } : null;
      }),
      document: jest.fn(async (k) => {
        const s = stores[currentName];
        if (!s || !s[k]) {
          const e = new Error('not found');
          e.code = 404;
          e.errorNum = 1204;
          throw e;
        }
        return { ...s[k] };
      }),
      update: jest.fn(async (k, patch) => {
        const s = stores[currentName];
        if (!s || !s[k]) {
          const e = new Error('not found');
          e.code = 404;
          e.errorNum = 1204;
          throw e;
        }
        s[k] = { ...s[k], ...patch };
        return { ...s[k] };
      }),
      replace: jest.fn(async (k, doc, opts) => {
        const s = stores[currentName];
        if (!s || !s[k]) {
          const e = new Error('not found');
          e.code = 404;
          e.errorNum = 1204;
          throw e;
        }
        // The driver's own rule (measured live, 2026-11-25 review round):
        // a carried `_rev` is a PRECONDITION only when the caller passes
        // `ignoreRevs: false` — the default IGNORES it, so the mock must
        // too, or every optimistic-concurrency test is a lie that passes.
        if (opts && opts.ignoreRevs === false && doc._rev != null && String(doc._rev) !== String(s[k]._rev)) {
          const e = new Error('conflict');
          e.code = 409;
          e.statusCode = 409;
          e.errorNum = 1200;
          throw e;
        }
        const nextRev = String((Number(s[k]._rev) || 1) + 1);
        s[k] = { ...doc, _key: k, _id: `${currentName}/${k}`, _rev: nextRev };
        return { ...s[k] };
      }),
      indexes: jest.fn(async () => []),
      rename: jest.fn(async (newName) => {
        // The server renames a collection: the source must EXIST (empty or
        // not) and the target must NOT (the server refuses a duplicate
        // name).
        const from = currentName;
        if (!stores[from]) {
          const e = new Error('not found');
          e.code = 404;
          e.errorNum = 1204;
          throw e;
        }
        if (stores[newName]) {
          const e = new Error('duplicate name');
          e.code = 409;
          throw e;
        }
        stores[newName] = stores[from];
        delete stores[from];
        // The handle FOLLOWS the rename (the driver's own rule): it now
        // addresses the renamed collection, so a write through it lands in
        // the new one — and the old name answers "no such collection".
        currentName = newName;
        delete handles[from];
        handles[newName] = handle;
      }),
      drop: jest.fn(async () => {
        if (!stores[currentName]) {
          const e = new Error('not found');
          e.code = 404;
          e.errorNum = 1204;
          throw e;
        }
        delete stores[currentName];
        delete handles[currentName];
      }),
      remove: jest.fn(async (key) => {
        const s = stores[currentName];
        if (!s || !s[key]) {
          const e = new Error('not found');
          e.code = 404;
          e.errorNum = 1204;
          throw e;
        }
        delete s[key];
        return { _key: key };
      }),
      truncate: jest.fn(async () => {
        stores[currentName] = {};
      })
    };
    handles[name] = handle;
    return handle;
  }

  const collection = jest.fn((name) => handleFor(name));

  // Default query handler — shape-aware for the SPEC-#1020 conditional
  // single-statement writes, which the real code relies on returning their
  // matched-row count:
  //   settle CAS (lifecycle-service._settleIngest): reports ONE matched row
  //   so the settle proceeds (lease acquired).
  // Everything else returns no rows (the historical default) — EXCEPT the
  // collection scan, which the mock now really runs (below).
  function defaultQuery(q, bindVars) {
    const text = typeof q === 'string' ? q : q && q.query ? String(q.query) : '';
    // arangojs's OWN rule (node_modules/arangojs/database.js:1524-1526):
    // for an `aql` TEMPLATE the second argument is the OPTIONS and the bind
    // variables come from the template's own `bindVars`. Reading the second
    // argument as bind vars would let through a query the engine REFUSES
    // (an unbound `@@name`) — which is exactly how the graph-retract
    // service's orphan sweep reached production broken and stayed green
    // here (measured live, 2026-11-22).
    const vars = q && q.query ? q.bindVars : bindVars;
    if (text.includes('UPDATE r WITH') && text.includes('settle_claimed_at')) {
      return Promise.resolve({ all: async () => [{ _key: 'settle-lease' }] });
    }
    // The durable source_documents[] upsert (the documents and crawl imports'
    // shared op, adapters/arangodb/repo-conversion-ops.js): the domain reads
    // the matched-row count and refuses the import when NO row updated (the
    // repository document is gone). Like the settle CAS above, this is a
    // conditional single-statement write the real code branches on; the
    // suites that pin its statement shape override this handler wholesale.
    if (text.includes('APPEND(kept, @docs)')) {
      return Promise.resolve({ all: async () => [1] });
    }
    // The COLLECTION-NAME bind parameter is resolved the way the engine
    // resolves it — and refused the way the engine refuses it. A wrong key
    // used to pass every unit test here and answer HTTP 500 in production
    // (measured live, 2026-11-22: the evaluation-context list endpoint).
    const missing = missingCollectionBindParams(text, vars);
    if (missing.length) {
      return Promise.reject(new Error(`no value specified for declared bind parameter '${missing[0]}'`));
    }
    // The VALUE bind parameter gets the same treatment (#2899, W-A153 review):
    // a query text declaring `@name` with no `name` key in the binds is
    // REFUSED, the way the engine refuses it — the concept-rename `@new` bug
    // rode exactly this class through every suite green because nothing read
    // the binds. Both refusals live HERE, once, so the mock and the suites
    // that pin the contract cannot drift apart (the header's own principle).
    const missingValues = missingValueBindParams(text, vars);
    if (missingValues.length) {
      return Promise.reject(new Error(`no value specified for declared bind parameter '${missingValues[0]}'`));
    }
    // A BARE `FOR x IN @@coll ... RETURN x` scan really scans the store, so
    // a LIST endpoint's rows are the ones it saved. `SORT ... created_at DESC`
    // really sorts. A query with a FILTER is NOT executed here — the mock
    // has no AQL engine, and pretending to filter would hand a caller rows
    // the real database would never return (the pii-service's flagged-rows
    // query is exactly that case).
    const scan = text.match(/FOR\s+\w+\s+IN\s+@@([A-Za-z_][A-Za-z0-9_]*)/i);
    if (scan && !/\bfilter\b/i.test(text)) {
      const rows = Object.values(stores[vars[`@${scan[1]}`]] || {});
      if (/created_at/i.test(text) && /\bdesc\b/i.test(text)) {
        rows.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
      }
      return Promise.resolve({ all: async () => rows.map((r) => ({ ...r })) });
    }
    return Promise.resolve({ all: async () => [] });
  }

  // Raw _api routes (gharial graph definitions etc.) — minimal passthrough.
  const route = jest.fn((_path) => ({
    get: jest.fn(async () => ({ body: {} })),
    delete: jest.fn(async () => ({ body: {} })),
    post: jest.fn(async () => ({ body: {} }))
  }));

  return {
    collection,
    route,
    query: jest.fn(defaultQuery),
    exists: jest.fn(async () => true),
    /** Collection inventory + creation (frontmatter/head-suite ensure paths). */
    listCollections: jest.fn(async () => Object.keys(stores).map((n) => ({ name: n }))),
    createCollection: jest.fn(async (n) => {
      stores[n] = stores[n] || {};
    }),
    /**
     * The NAMED GRAPHS — the same route the teardown drops through
     * (`_api/gharial`). A graph name is not a collection: the member
     * collections are `NAME_SOURCE` / `NAME_ENTITY`, so a graph inventory
     * cannot be derived from the collection store.
     */
    listGraphs: jest.fn(async () => [...graphNames].map((n) => ({ name: n }))),
    /** Named-graph handles: existence derived from member collections. */
    graph: jest.fn((n) => {
      graphNames.add(n);
      return {
        exists: jest.fn(async () => {
          const src = stores[n + '_SOURCE'];
          const ent = stores[n + '_ENTITY'];
          return !!((src && Object.keys(src).length) || (ent && Object.keys(ent).length));
        }),
        drop: jest.fn(async () => ({}))
      };
    }),
    createGraph: jest.fn(async (n) => {
      graphNames.add(n);
      return {};
    }),
    /** Clear all stored docs + reset call history + drop cached handles (call in beforeEach). */
    _reset() {
      for (const k of Object.keys(stores)) delete stores[k];
      for (const k of Object.keys(handles)) delete handles[k];
      graphNames.clear();
      collection.mockClear();
      route.mockClear();
      this.graph.mockClear();
      this.createGraph.mockClear();
      this.query.mockReset();
      this.query.mockImplementation(defaultQuery);
    },
    _stores: stores
  };
}

let counter = 0;

/**
 * ArangoDB's COLLECTION-NAME bind-parameter rule, measured against the local
 * ArangoDB on 2026-11-22: a query placeholder `@@name` is a collection-name
 * bind parameter, and its value lives under the key `@name` — the sigil
 * STAYS in the key, which is the opposite of the value form (`@name` reads
 * the key `name`). A query whose placeholder has no value is REFUSED by the
 * engine with "no value specified for declared bind parameter '@name'".
 *
 * The rule is here, once, so the mock and the tests that pin the contract
 * cannot drift apart.
 *
 * @param {string} text - the AQL
 * @param {object} bindVars - the bind variables as the caller passed them
 * @returns {string[]} the placeholders the engine would refuse
 */
function missingCollectionBindParams(text, bindVars) {
  const vars = bindVars || {};
  const missing = [];
  for (const m of String(text || '').matchAll(/@@([A-Za-z_][A-Za-z0-9_]*)/g)) {
    if (!Object.prototype.hasOwnProperty.call(vars, `@${m[1]}`)) missing.push(`@${m[1]}`);
  }
  return missing;
}

/**
 * The VALUE-bind counterpart (#2899): the `@name` placeholders a query text
 * declares (single sigil, NOT inside a string literal or a // comment) that
 * the binds do not cover. Literals (single- AND double-quoted) and `//`
 * comments are stripped first — the engine does not read binds inside
 * `'a@b.c'`, `"a@b.c"` or a trailing note, so none may read as a placeholder.
 * Exported once here so the bind-coverage helper and this refusal cannot
 * drift apart (the same principle as missingCollectionBindParams).
 *
 * @param {string} text - the AQL
 * @param {object} bindVars - the bind variables as the caller passed them
 * @returns {string[]} the uncovered placeholder names, without the sigil
 */
function missingValueBindParams(text, bindVars) {
  const vars = bindVars || {};
  const stripped = String(text || '')
    .replace(/(['"])(?:\\.|(?!\1)[^\\])*?\1/g, "''")
    .replace(/(^|\s)\/\/[^\n]*/g, '$1');
  const missing = [];
  for (const m of stripped.matchAll(/(?<!@)@([A-Za-z_][A-Za-z0-9_]*)/g)) {
    if (!Object.prototype.hasOwnProperty.call(vars, m[1]) && !missing.includes(m[1])) missing.push(m[1]);
  }
  return missing;
}

module.exports = { createMockDb, missingCollectionBindParams, missingValueBindParams };
