// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Seam tests for the retrieval-config factory (src/domain/retrieval-config/service.js).
// The through-shim suites (retrieval-config-service.test.js + retrieval-config-routes.test.js)
// drive the real hexagon over the mock db — TTL expiry (fake timers), the
// conflict retry (the raw arango errorNum shape), scoping and the audit
// trail are theirs. These pin the factory contracts only stubs reach: the
// INJECTED TTL CLOCK (a moved clockNow expires the serving memo — the new
// factory dependency), the fresh bypass, and the StoreConflict SENTINEL at
// the domain boundary (the port's string convention: the adapter classifies
// 1200-conflicts into code 'STORE_CONFLICT'; the domain's retry-once keys
// on that code — if the spelling drifts, this fails at one remove instead
// of two).

const { createRetrievalConfig } = require('../../src/domain/retrieval-config/service');

const SERVING_ROWS = [
  { repo_id: 'r-1', name: 'R1', domain: 'd', version: 1, lifecycle_state: 'publish', ingested_at: 'x', acl: null },
  { repo_id: 'r-2', name: 'R2', domain: 'd', version: 2, lifecycle_state: 'publish', ingested_at: 'y', acl: null }
];

function makeDeps(overrides = {}) {
  const store = {
    fetchConfigDoc: jest.fn(async () => null),
    saveConfigDoc: jest.fn(async () => ({})),
    updateConfigDoc: jest.fn(async () => ({})),
    fetchServingRows: jest.fn(async () => SERVING_ROWS)
  };
  const deps = {
    store,
    authz: {
      deriveReadAuthz: jest.fn(() => ({ isSuperAdmin: false, authorizedRepoIds: [], scopeMode: 'open' })),
      baseWithinMode: jest.fn((_ids, _mode, rows) => rows)
    },
    filterServingByAcl: jest.fn((rows) => rows),
    audit: { writeAudit: jest.fn(async () => ({})), listAuditLogsByAction: jest.fn(async () => []) },
    validator: {
      MODES: ['legacy', 'okf_only', 'hybrid'],
      LIMITS: { max_fanout_graphs: { min: 1, max: 16 } },
      sanitizeConfigShape: (x) => x,
      validateRetrievalConfigPatch: (b) => b
    },
    workingGraphName: jest.fn((r) => 'OKF_' + String(r.name).toLowerCase() + '_v' + r.version),
    retrievalEnv: {
      mode: 'legacy',
      maxFanoutGraphs: 6,
      spineMaxHops: 4,
      extractedHopCap: 6,
      candidateCapPerGraph: 24,
      candidateCapGlobal: 96
    },
    logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
    withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() })),
    nowIso: () => '2026-12-15T00:00:00.000Z',
    clockNow: jest.fn(() => 1_000_000)
  };
  return Object.assign({ ...deps, ...overrides }, { _store: deps.store });
}

describe('retrieval-config factory — the injected TTL clock', () => {
  test('a MOVED clockNow expires the serving memo; fresh bypasses regardless', async () => {
    const deps = makeDeps();
    const svc = createRetrievalConfig(deps);
    const first = await svc.servingRepos();
    const second = await svc.servingRepos();
    expect(deps._store.fetchServingRows).toHaveBeenCalledTimes(1); // memoized within the TTL
    expect(second).toBe(first);
    deps.clockNow.mockReturnValue(1_000_000 + 30_001); // past SERVING_TTL_MS
    await svc.servingRepos();
    expect(deps._store.fetchServingRows).toHaveBeenCalledTimes(2); // expired → re-query
    deps._store.fetchServingRows.mockClear();
    await svc.servingRepos({ fresh: true });
    expect(deps._store.fetchServingRows).toHaveBeenCalledTimes(1); // fresh always re-queries
  });

  test('the memo carries the WORKING graph names (the authority applied per row)', async () => {
    const deps = makeDeps();
    const svc = createRetrievalConfig(deps);
    const rows = await svc.servingRepos({ fresh: true });
    expect(rows.map((r) => r.graph_name)).toEqual(['OKF_r1_v1', 'OKF_r2_v2']);
    expect(deps.workingGraphName).toHaveBeenCalledTimes(2);
  });
});

describe('retrieval-config factory — the StoreConflict sentinel (the port convention)', () => {
  test('attempt 0 conflict → ONE retry → the write lands, revision bumped, one audit', async () => {
    const deps = makeDeps();
    deps._store.fetchConfigDoc = jest.fn(async () => null); // first-ever PUT path
    const svc = createRetrievalConfig(deps);
    // The store classifies 1200 into code 'STORE_CONFLICT' (see the port);
    // simulate exactly what the ADAPTER throws on a lost update race.
    deps._store.saveConfigDoc = jest
      .fn()
      // the conflict is forced on the SAVE path (first-ever PUT takes it)
      .mockRejectedValueOnce(Object.assign(new Error('conflict'), { code: 'STORE_CONFLICT' }))
      .mockResolvedValueOnce({});
    const out = await svc.putRetrievalConfig({ mode: 'hybrid' }, { sub: 'steward-1', name: 'S' }, '10.0.0.9');
    expect(out.revision).toBe(1);
    expect(deps._store.saveConfigDoc).toHaveBeenCalledTimes(2); // retry-once
    expect(deps.audit.writeAudit).toHaveBeenCalledTimes(1);
  });
});
