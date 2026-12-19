'use strict';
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
  });
});
