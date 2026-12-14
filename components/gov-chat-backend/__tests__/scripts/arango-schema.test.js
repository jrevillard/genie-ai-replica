'use strict';

/**
 * #2434 — the schema snapshot is what arango-schema-creator.js builds FRESH
 * databases from: a queries collection without the sticky index would put
 * every new deployment back on the unbounded scan (#2434: _loadStickyGraphs
 * full-scans queries per engaged chat query) the moment it is created.
 *
 * The field list and options mirror the boot ensure in query-service.js and
 * the 002 migration entry — ensureIndex-by-name silently keeps a mismatched
 * definition if the three surfaces ever drift (the erased_key warning,
 * 002-create-indexes.js).
 */

const schema = require('../../scripts/new-schema-scripts/arango-schema.json');

describe('arango-schema.json — the queries sticky index (#2434)', () => {
  it('the queries collection declares the compound sticky index', () => {
    const queries = schema.collections.find((c) => c.name === 'queries');
    expect(queries).toBeTruthy();
    const idx = queries.indexes.find((i) => i.name === 'idx_queries_sessionId_userId_timestamp');
    expect(idx).toBeTruthy();
    expect(idx.type).toBe('persistent');
    expect(idx.fields).toEqual(['sessionId', 'userId', 'timestamp']);
    expect(idx.unique).toBe(false);
    expect(idx.sparse).toBe(false);
    expect(idx.deduplicate).toBe(false);
  });

  it('and it matches the 002 migration definition exactly', async () => {
    const migration = require('../../scripts/migrations/002-create-indexes');
    const captured = [];
    const fakeDb = {
      collection: (name) => ({
        ensureIndex: async (def) => {
          captured.push({ name, def });
        }
      })
    };
    await migration.up(fakeDb);
    const migEntry = captured.find((c) => c.name === 'queries');
    expect(migEntry).toBeTruthy(); // names the real drift: the entry is GONE, not mismatched
    const queries = schema.collections.find((c) => c.name === 'queries');
    const idx = queries.indexes.find((i) => i.name === 'idx_queries_sessionId_userId_timestamp');
    expect(idx).toBeTruthy();
    expect({
      type: idx.type,
      fields: idx.fields,
      unique: idx.unique,
      sparse: idx.sparse,
      deduplicate: idx.deduplicate,
      name: idx.name
    }).toEqual(migEntry.def);
  });
});
