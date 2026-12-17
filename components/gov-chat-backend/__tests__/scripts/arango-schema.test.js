'use strict';

// The cross-surface sweep requires scripts that run `dotenv.config()` at
// module load (keycloak-user-migration.js) — keep a local .env out of the
// unit-test worker, per the suite convention.
jest.mock('dotenv', () => ({ config: jest.fn() }));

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

// The shared capture + projection: one fixture for every ensureIndex
// surface this suite compares (002 migration, provision DDL, keycloak user
// migration) against the schema snapshot.
const schemaKey = (idx) => ({
  type: idx.type,
  fields: idx.fields,
  unique: idx.unique,
  sparse: idx.sparse,
  name: idx.name
});

function captureMigration(up) {
  const captured = [];
  const fakeDb = {
    collection: (name) => ({
      ensureIndex: async (def) => {
        captured.push({ name, def });
      }
    })
  };
  return up(fakeDb).then(() => captured);
}

const capture002 = () => captureMigration(require('../../scripts/migrations/002-create-indexes').up);
const captureDdl = () => captureMigration(require('../../scripts/provision/ddl/backend').up);
// The keycloak user migration is not db-injectable (it opens its own
// connection), so its surface is compared through the exported definition
// constant instead of a captured ensureIndex call.
const keycloakIssSubDef = () => require('../../scripts/new-schema-scripts/keycloak-user-migration').ISS_SUB_INDEX_DEF;

describe('arango-schema.json — the index surfaces of the #2652 wave', () => {
  it('users carries the unique sparse iss_sub index on both surfaces (#2679)', async () => {
    const captured = await capture002();
    const migEntry = captured.find((c) => c.name === 'users' && c.def.name === 'idx_users_iss_sub_unique');
    expect(migEntry).toBeTruthy();
    const users = schema.collections.find((c) => c.name === 'users');
    const idx = users.indexes.find((i) => i.name === 'idx_users_iss_sub_unique');
    expect(idx).toBeTruthy();
    expect(schemaKey(idx)).toEqual(migEntry.def);
  });

  it('sessions carries a persistent startTime index on both surfaces (#2677)', async () => {
    // The five MAU/CAU scans (getSystemHealth ×2, getUserStats ×2) and
    // cleanupExpiredSessions all filter sessions.startTime; sessions are
    // never purged, so the scans grow with collection age. NOT sparse: the
    // optimizer cannot prove a range bound non-null, and a sparse index may
    // be skipped (the erased_key rule, 002-create-indexes.js).
    const captured = await capture002();
    const migEntry = captured.find((c) => c.name === 'sessions' && c.def.name === 'idx_sessions_startTime');
    expect(migEntry).toBeTruthy();
    expect(migEntry.def.type).toBe('persistent');
    expect(migEntry.def.fields).toEqual(['startTime']);
    expect(migEntry.def.sparse).toBe(false);
    const sessions = schema.collections.find((c) => c.name === 'sessions');
    const idx = sessions.indexes.find((i) => i.name === 'idx_sessions_startTime');
    expect(idx).toBeTruthy();
    expect(schemaKey(idx)).toEqual(migEntry.def);
  });

  it('analytics carries a persistent timestamp index on both surfaces (#2678)', async () => {
    // The service writes a.timestamp (never createdAt) and every window
    // filter reads it; without the index all of them full-scan.
    const captured = await capture002();
    const migEntry = captured.find((c) => c.name === 'analytics' && c.def.name === 'idx_analytics_timestamp');
    expect(migEntry).toBeTruthy();
    expect(migEntry.def.type).toBe('persistent');
    expect(migEntry.def.fields).toEqual(['timestamp']);
    expect(migEntry.def.sparse).toBe(false);
    const analytics = schema.collections.find((c) => c.name === 'analytics');
    const idx = analytics.indexes.find((i) => i.name === 'idx_analytics_timestamp');
    expect(idx).toBeTruthy();
    expect(schemaKey(idx)).toEqual(migEntry.def);
  });

  it('the iss_sub index is byte-equal on ALL FOUR surfaces (#2679) — the sweep', async () => {
    // Four surfaces ensure this index: the 002 migration, the keycloak user
    // migration, the provision DDL entry and the schema snapshot the fresh
    // creator builds from. ensureIndex-by-name silently keeps the FIRST
    // definition, so a drift between any two is invisible at runtime — the
    // per-surface pins above hold the definitions' shapes; this sweep holds
    // the full set to ONE definition.
    const snapshot = schema.collections.find((c) => c.name === 'users');
    const snapIdx = snapshot.indexes.find((i) => i.name === 'idx_users_iss_sub_unique');
    expect(snapIdx).toBeTruthy();
    const expected = schemaKey(snapIdx);

    const surfaces = [
      ['002-create-indexes', (await capture002()).find((c) => c.def.name === 'idx_users_iss_sub_unique')],
      ['keycloak-user-migration', { def: keycloakIssSubDef() }],
      ['provision/ddl/backend', (await captureDdl()).find((c) => c.def.name === 'idx_users_iss_sub_unique')]
    ];
    const swept = [];
    for (const [surface, entry] of surfaces) {
      expect(entry).toBeTruthy(); // a falsy entry names the surface that lost the index
      expect(schemaKey(entry.def)).toEqual(expected); // a mismatch names the surface that drifted
      swept.push(surface);
    }
    // The swept set stays explicit: editing the surfaces array without
    // updating this pin fails here. (A production surface nobody ADDS to
    // this test drifts unobserved — no test can detect code it never
    // references; the pin is the maintenance tripwire, not a detector.)
    expect(swept.sort()).toEqual(['002-create-indexes', 'keycloak-user-migration', 'provision/ddl/backend']);
  });
});
