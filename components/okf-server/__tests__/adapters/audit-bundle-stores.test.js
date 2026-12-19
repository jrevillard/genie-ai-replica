'use strict';
<<<<<<< HEAD
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suites for the audit-store and bundle-rows adapters (#2899). Both
// are single-collection readers/writers whose contract the through-shim
// mocks could not see: WHICH collection the AQL names (audit lives in
// okf_audit_logs since the 2026-08-31 rename — a revert to the old name
// must be red HERE) and that every declared placeholder rides its bindVars.
const { createMockDb } = require('../mocks/arango-mock');
const { unboundValuePlaceholders, captureQueries } = require('../helpers/bind-coverage');
const { createAuditStore, COLLECTION } = require('../../src/adapters/arangodb/audit-store');
const { createBundleRows, META } = require('../../src/adapters/arangodb/bundle-rows');

describe('adapters/arangodb audit-store', () => {
  test('append saves onto the renamed audit collection (the 2026-08-31 rename contract)', async () => {
    const db = createMockDb();
    const store = createAuditStore({ getDb: async () => db });
    const row = { ts: '2026-12-19T00:00:00Z', actor: 'sub-1', action: 'repo.create', repo_id: 'r1' };
    await store.append(row);
    // the exported constant IS the collection the write landed in — one fact
    expect(COLLECTION).toBe('okf_audit_logs');
    const stored = Object.values(db._stores[COLLECTION]);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject(row);
  });

  test('listByRepo queries the audit collection with repo + limit bound', async () => {
    const db = createMockDb();
    const { issued } = captureQueries(db);
    const store = createAuditStore({ getDb: async () => db });
    await store.listByRepo({ repoId: 'r1', limit: 25 });
    expect(issued).toHaveLength(1);
    expect(issued[0].text).toContain(COLLECTION);
    expect(unboundValuePlaceholders(issued[0].text, issued[0].bindVars)).toEqual([]);
    expect(issued[0].bindVars).toEqual({ rid: 'r1', limit: 25 });
  });

  test('listByAction binds the action + limit and returns the cursor rows', async () => {
    const db = createMockDb();
    const rows = [
      { ts: 't2', action: 'repo.publish' },
      { ts: 't1', action: 'repo.publish' }
    ];
    const { issued } = captureQueries(db, [rows]);
    const store = createAuditStore({ getDb: async () => db });
    await expect(store.listByAction({ action: 'repo.publish', limit: 10 })).resolves.toBe(rows);
    expect(unboundValuePlaceholders(issued[0].text, issued[0].bindVars)).toEqual([]);
    expect(issued[0].bindVars).toEqual({ act: 'repo.publish', limit: 10 });
  });
});

describe('adapters/arangodb bundle-rows', () => {
  test('fetchConceptRows reads the META collection, binds repo_id, returns the cursor rows', async () => {
    const db = createMockDb();
    const rows = [
      { concept_id: 'a', title: 'A', frontmatter: {}, body: '...', is_index: false },
      { concept_id: 'b', title: 'B', frontmatter: {}, body: '...', is_index: true }
    ];
    const { issued } = captureQueries(db, [rows]);
    const store = createBundleRows({ getDb: async () => db });
    await expect(store.fetchConceptRows('repo-9')).resolves.toBe(rows);
    expect(META).toBe('okf_concepts_meta');
    expect(issued).toHaveLength(1);
    expect(issued[0].text).toContain(META);
    expect(unboundValuePlaceholders(issued[0].text, issued[0].bindVars)).toEqual([]);
    expect(issued[0].bindVars).toEqual({ repo_id: 'repo-9' });
=======
// The audit sink and the bundle concept-rows adapters: their binds, their
// projections and the connection cache's retry contract.
const { createAuditStore, COLLECTION: AUDIT_COLLECTION } = require('../../src/adapters/arangodb/audit-store');
const { createBundleRows, META } = require('../../src/adapters/arangodb/bundle-rows');

function fakeDb() {
  const calls = { query: [], save: [] };
  return {
    calls,
    collection(name) {
      return {
        async save(row) {
          calls.save.push({ name, row });
          return { _key: 'k', _id: `${name}/k` };
        }
      };
    },
    async query(aql, binds) {
      calls.query.push({ aql: String(aql), binds: binds || {} });
      return { all: async () => [{ ts: 't' }] };
    }
  };
}

describe('audit-store', () => {
  test('append writes to okf_audit_logs (the renamed collection)', async () => {
    const db = fakeDb();
    const store = createAuditStore({ getDb: async () => db });
    const row = { action: 'x', repo_id: 'r1' };
    await expect(store.append(row)).resolves.toMatchObject({ _key: 'k' });
    expect(db.calls.save).toEqual([{ name: 'okf_audit_logs', row }]);
    expect(AUDIT_COLLECTION).toBe('okf_audit_logs');
  });

  test('both listings bind their filter and limit, and project only their KEEP fields', async () => {
    const db = fakeDb();
    const store = createAuditStore({ getDb: async () => db });
    await store.listByRepo({ repoId: 'r1', limit: 5 });
    await store.listByAction({ action: 'publish', limit: 7 });
    const [byRepo, byAction] = db.calls.query;
    expect(byRepo.binds).toEqual({ rid: 'r1', limit: 5 });
    expect(byAction.binds).toEqual({ act: 'publish', limit: 7 });
    expect(byRepo.aql).toContain('SORT l.ts DESC LIMIT @limit');
    // the repo listing carries the repo-scoped extras the action listing must not
    expect(byRepo.aql).toContain('"concept_id"');
    expect(byRepo.aql).toContain('"trace_id"');
    expect(byAction.aql).not.toContain('"trace_id"');
  });

  test('a failing getDb is retried on the next call (the resolved proxy is cached, never the rejection)', async () => {
    let calls = 0;
    const db = fakeDb();
    const getDb = async () => {
      calls += 1;
      if (calls === 1) throw new Error('connection refused');
      return db;
    };
    const store = createAuditStore({ getDb });
    await expect(store.append({})).rejects.toThrow('connection refused');
    await expect(store.append({})).resolves.toMatchObject({ _key: 'k' });
    expect(calls).toBe(2);
    await store.append({}); // now cached
    expect(calls).toBe(2);
  });
});

describe('bundle-rows', () => {
  test('fetchConceptRows binds the repo id, sorts by concept_id and projects KEEP', async () => {
    const db = fakeDb();
    const store = createBundleRows({ getDb: async () => db });
    await expect(store.fetchConceptRows('r1')).resolves.toEqual([{ ts: 't' }]);
    const [{ aql, binds }] = db.calls.query;
    expect(aql).toContain(`FOR m IN ${META}`);
    expect(aql).toContain('SORT m.concept_id ASC');
    expect(aql).toContain('KEEP(m, ["concept_id", "title", "frontmatter", "body", "is_index"])');
    expect(binds).toEqual({ repo_id: 'r1' });
    expect(META).toBe('okf_concepts_meta');
  });

  test('a query error REJECTS (never an empty bundle)', async () => {
    const db = fakeDb();
    db.query = async () => {
      throw new Error('arango down');
    };
    const store = createBundleRows({ getDb: async () => db });
    await expect(store.fetchConceptRows('r1')).rejects.toThrow('arango down');
>>>>>>> origin/main
  });
});
