'use strict';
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
  });
});
