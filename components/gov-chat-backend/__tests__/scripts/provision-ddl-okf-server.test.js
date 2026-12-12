'use strict';

/**
 * The OKF server's DDL entry (#2457): every control-plane collection, the
 * frontmatter/model-config/drafts/head-test/PII/arm collections, and the
 * external `files` indexes - the exact set the services used to ensure at
 * runtime. After this lands, nothing in okf-server creates schema.
 */

const ddl = require('../../scripts/provision/ddl/okf-server');
const { COLLECTIONS } = ddl;

describe('the okf-server DDL entry', () => {
  test('creates every control-plane collection and its indexes', async () => {
    const created = [];
    const db = {
      collection: (name) => ({
        exists: async () => false,
        create: async () => created.push(name),
        indexes: async () => [],
        ensureIndex: async (def) => created.push(`${name}.${def.fields.join(',')}`)
      })
    };
    await ddl.up(db);
    for (const name of COLLECTIONS) expect(created).toContain(name);
    expect(created).toContain('okf_repositories.graph_name');
    for (const name of ddl.EXTRA_COLLECTIONS) expect(created).toContain(name);
    expect(created).toContain('okf_repo_frontmatter.repo_id');
    expect(created).toContain('okf_model_configs.name');
    expect(created).toContain('okf_head_test_runs.kind,status');
    // The external files indexes render only when the owning service has
    // created the collection - absent here, so no files row is emitted.
    expect(created.filter((row) => row.startsWith('files.'))).toEqual([]);
  });

  test('is idempotent: an existing collection with its indexes creates nothing', async () => {
    const calls = [];
    const db = {
      collection: (name) => ({
        exists: async () => true,
        create: async () => calls.push(`create:${name}`),
        // The server's own answer shape: every index carries unique/sparse
        // booleans, present or not.
        indexes: async () =>
          name === 'okf_repositories'
            ? ddl.INDEXES.okf_repositories.map((idx) => ({
                type: idx.type,
                fields: idx.fields,
                unique: !!idx.unique,
                sparse: !!idx.sparse
              }))
            : [],
        ensureIndex: async () => calls.push(`ensure:${name}`),
        dropIndex: async (indexName) => calls.push(`drop:${name}:${indexName}`)
      })
    };
    await ddl.up(db);
    expect(calls.filter((c) => c.startsWith('create:'))).toEqual([]);
    // okf_concepts_meta's declared indexes are not among the ones the fake
    // reports, so they ARE ensured - what idempotency pins is the collection
    // create and an already-present index:
    expect(calls.filter((c) => c === 'ensure:okf_repositories')).toEqual([]);
  });

  test('a same-fields index with the wrong definition is dropped and recreated', async () => {
    // An older deployment's non-unique [graph_name] index: ensureIndex-by-name
    // would keep it and the uniqueness would be silently absent.
    const calls = [];
    const db = {
      collection: (name) => ({
        exists: async () => true,
        create: async () => {},
        indexes: async () =>
          name === 'okf_repositories'
            ? ddl.INDEXES.okf_repositories.map((idx) => ({
                name: `idx_${(idx.fields || []).join('_')}`,
                type: idx.type,
                fields: idx.fields,
                unique: false,
                sparse: false
              }))
            : [],
        ensureIndex: async (def) => calls.push(`ensure:${name}:${def.fields.join(',')}`),
        dropIndex: async (indexName) => calls.push(`drop:${indexName}`)
      })
    };
    await ddl.up(db);
    // the unique graph_name index was recreated, the non-unique one dropped
    expect(calls).toContain('drop:idx_graph_name');
    expect(calls).toContain('ensure:okf_repositories:graph_name');
  });
});
