'use strict';
// The audit sink and the retrieval-config store against a REAL ArangoDB -
// the KEEP projections, the SORT/LIMIT and the conflict mapping the fake db
// cannot validate (a duplicate _key is the engine's 1210 riding HTTP 409, a
// stale _rev the 1200). Skips itself without ARANGO_TEST_URL; the CI job
// refuses a run where everything skipped.
const { HOOK_TIMEOUT_MS, openArango } = require('./helpers/arango');
const { createAuditStore } = require('../../src/adapters/arangodb/audit-store');
const { createRetrievalConfigStore } = require('../../src/adapters/arangodb/retrieval-config-store');

const DB_NAME = 'okf_hex_integration_audit_rc';
const REPOS = 'okf_repositories';

const TEST_URL = process.env.ARANGO_TEST_URL;
const describeWithDatabase = TEST_URL ? describe : describe.skip;

jest.setTimeout(HOOK_TIMEOUT_MS);

let venue;
let db;
let audit;
let rc;

describeWithDatabase('audit and retrieval-config stores against a real ArangoDB', () => {
  beforeAll(async () => {
    venue = await openArango(DB_NAME);
    if (venue.skip) return;
    db = venue.db;
    const existing = new Set((await db.listCollections()).map((c) => c.name));
    for (const name of [REPOS, 'okf_audit_logs', 'okf_system_config']) {
      if (!existing.has(name)) await db.createCollection(name);
    }
    audit = createAuditStore({ getDb: async () => db });
    rc = createRetrievalConfigStore({ getDb: async () => db });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (venue && !venue.skip) await venue.close();
  }, HOOK_TIMEOUT_MS);

  test('audit listByRepo filters, orders newest-first, limits and projects', async () => {
    await audit.append({ repo_id: 'r1', ts: '2026-01-01', action: 'a1', actor: 'u', secret: 'dropped' });
    await audit.append({ repo_id: 'r1', ts: '2026-02-01', action: 'a2', actor: 'u' });
    await audit.append({ repo_id: 'r2', ts: '2026-03-01', action: 'a1', actor: 'u' });
    const rows = await audit.listByRepo({ repoId: 'r1', limit: 10 });
    expect(rows.map((r) => r.action)).toEqual(['a2', 'a1']);
    expect(rows[0].repo_id).toBeUndefined();
    expect(rows[1].secret).toBeUndefined();
    await expect(audit.listByRepo({ repoId: 'r1', limit: 1 })).resolves.toHaveLength(1);
  });

  test('audit listByAction filters by action across repos', async () => {
    const rows = await audit.listByAction({ action: 'a1', limit: 10 });
    expect(rows.map((r) => r.ts)).toEqual(['2026-03-01', '2026-01-01']);
  });

  test('retrieval config: absence is null, save/update round-trip, stale rev is STORE_CONFLICT', async () => {
    await expect(rc.fetchConfigDoc('cfg1')).resolves.toBeNull();
    await rc.saveConfigDoc('cfg1', { enabled: true });
    await expect(rc.fetchConfigDoc('cfg1')).resolves.toMatchObject({ enabled: true });

    // the first-ever PUT race: a duplicate _key is 1210 riding HTTP 409
    await expect(rc.saveConfigDoc('cfg1', { enabled: false })).rejects.toMatchObject({
      code: 'STORE_CONFLICT',
      cause: { errorNum: 1210 }
    });

    const doc = await rc.fetchConfigDoc('cfg1');
    await rc.updateConfigDoc('cfg1', { enabled: false }, doc._rev);
    await expect(rc.fetchConfigDoc('cfg1')).resolves.toMatchObject({ enabled: false });

    // a stale revision is the engine's 1200
    await expect(rc.updateConfigDoc('cfg1', { enabled: true }, doc._rev)).rejects.toMatchObject({
      code: 'STORE_CONFLICT',
      cause: { errorNum: 1200 }
    });
  });

  test('fetchServingRows keeps only published, ingested, live repos and projects the KEEP fields', async () => {
    const repos = db.collection(REPOS);
    await repos.save({
      _key: 's1',
      repo_id: 's1',
      name: 'B',
      lifecycle_state: 'publish',
      ingested_at: 'T',
      extra: 'x'
    });
    await repos.save({ _key: 's2', repo_id: 's2', name: 'A', lifecycle_state: 'publish', ingested_at: 'T' });
    await repos.save({ _key: 's3', repo_id: 's3', name: 'C', lifecycle_state: 'draft', ingested_at: 'T' });
    await repos.save({ _key: 's4', repo_id: 's4', name: 'D', lifecycle_state: 'publish' });
    await repos.save({
      _key: 's5',
      repo_id: 's5',
      name: 'E',
      lifecycle_state: 'publish',
      ingested_at: 'T',
      deleted_at: 'X'
    });
    const rows = await rc.fetchServingRows();
    const names = rows.map((r) => r.name).filter((n) => ['A', 'B', 'C', 'D', 'E'].includes(n));
    expect(names).toEqual(['A', 'B']);
    expect(rows.find((r) => r.name === 'B').extra).toBeUndefined();
  });
});
