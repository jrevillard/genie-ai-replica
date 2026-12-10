// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Story 6.1b (G8) — authz resolver pins: shared scope authority (the exact
// semantics the write-side callerAuthz enforces), serving ∩ authorized graph
// sets, per-graph label seam shape, and the ≤30s serving-set memo.

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() }))
}));
jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../services/audit-service', () => ({ writeAudit: jest.fn().mockResolvedValue(null) }));

const mockDb = require('../shared-lib/db-connection-service').__mockDb;
const retrievalConfigService = require('../services/retrieval-config-service');
const { deriveScopeAuthz, resolveGraphSet } = require('../services/authz-resolver-service');

function servingRow(overrides) {
  // Model what servingRepos() returns AND what workingGraphName needs: the
  // rows carry lifecycle_state='publish' + ingested_at (the serving truth the
  // AQL filters on AND projects — the projection contract with
  // workingGraphName is pinned in retrieval-config-service's module header).
  // INVARIANT (lifecycle-service.js:405-462): publish is BLOCKED while a
  // drain is pending and publish nulls ingested_at until the drain settles —
  // so any row in the serving set has version === the promoted serving
  // version, and workingGraphName reading `version` is exactly the promoted
  // name. A future mint-without-retract flow would silently break this —
  // these fixtures would need a cross-check then.
  return Object.assign(
    {
      repo_id: 'r-kenya',
      name: 'Kenya Gov',
      domain: 'government',
      version: 3,
      lifecycle_state: 'publish',
      ingested_at: '2026-09-20T00:00:00Z'
    },
    overrides || {}
  );
}

function seedServing(rows) {
  mockDb.query.mockResolvedValueOnce({ all: async () => rows });
}

describe('deriveScopeAuthz (shared with write-side callerAuthz)', () => {
  test('super-admin role → unrestricted', () => {
    expect(deriveScopeAuthz([], true)).toEqual({ isSuperAdmin: true, authorizedRepoIds: null });
  });

  test('#2124: a READ-level wildcard is unrestricted but NOT superadmin', () => {
    expect(deriveScopeAuthz(['okf:itu:*:read'], false)).toEqual({ isSuperAdmin: false, authorizedRepoIds: null });
  });

  test('an ADMIN-level wildcard stays superadmin', () => {
    expect(deriveScopeAuthz(['okf:itu:*:admin'], false)).toEqual({ isSuperAdmin: true, authorizedRepoIds: null });
  });

  test('typo level grants NOTHING — not a wildcard, not in the set', () => {
    const out = deriveScopeAuthz(['okf:itu:*:write', 'okf:itu:repoB:write'], false);
    expect(out.isSuperAdmin).toBe(false);
    expect(out.authorizedRepoIds.size).toBe(0);
  });

  test('exact repo segments accumulate across tenants; admin implies read', () => {
    const out = deriveScopeAuthz(['okf:itu:repoA:read', 'okf:other:repoB:admin'], false);
    expect(out.isSuperAdmin).toBe(false);
    expect([...out.authorizedRepoIds].sort()).toEqual(['repoA', 'repoB']);
  });

  test('malformed scopes (wrong segment count / prefix) are ignored', () => {
    const out = deriveScopeAuthz(['okf:only:three', 'nofx:itu:repoC:read', 'okf:itu:repoD:read:extra'], false);
    expect(out.authorizedRepoIds.size).toBe(0);
  });

  test('no scopes at all → empty set (default deny, G3)', () => {
    const out = deriveScopeAuthz(undefined, false);
    expect(out.isSuperAdmin).toBe(false);
    expect(out.authorizedRepoIds.size).toBe(0);
  });
});

describe('resolveGraphSet (serving ∩ authorized)', () => {
  beforeEach(() => {
    mockDb._reset();
    retrievalConfigService._resetServingCache();
  });

  test('superadmin → ALL serving graphs, per-graph shape complete', async () => {
    seedServing([
      servingRow(),
      servingRow({ repo_id: 'r-health', name: 'Health Services', domain: 'health', version: 1, ingested_version: 1 })
    ]);
    const out = await resolveGraphSet({ okfScopes: [], isSuperAdmin: true });
    expect(out.superadmin).toBe(true);
    expect(out.graph_names).toEqual(['OKF_kenya-gov_v3', 'OKF_health-services_v1']);
    expect(out.per_graph_labels).toEqual({
      'OKF_kenya-gov_v3': null, // G8 seam: shape today, values null
      'OKF_health-services_v1': null
    });
    expect(out.domains['OKF_kenya-gov_v3']).toBe('government');
    expect(out.repos).toHaveLength(2);
    expect(out.ttl_seconds).toBe(30);
    expect(out.generated_at).toBeTruthy();
  });

  test('CLOSED mode: scoped caller → intersection only (isolation: repo A never sees repo B)', async () => {
    // The Story-6.1 exact list lives in closed mode now — open mode bases
    // every caller on the public set (David's rule: grants sit ON TOP of
    // public repos, never remove them).
    process.env.OKF_SCOPE_MODE = 'closed';
    try {
      seedServing([servingRow(), servingRow({ repo_id: 'r-health', name: 'Health Services', version: 1 })]);
      const out = await resolveGraphSet({ okfScopes: ['okf:itu:r-kenya:read'], isSuperAdmin: false });
      expect(out.graph_names).toEqual(['OKF_kenya-gov_v3']); // r-health ABSENT
      expect(out.repos.map((r) => r.repo_id)).toEqual(['r-kenya']);
      expect(out.superadmin).toBe(false);
    } finally {
      delete process.env.OKF_SCOPE_MODE;
    }
  });

  test('CLOSED mode: zero overlap → empty sets (zero-hit by construction)', async () => {
    process.env.OKF_SCOPE_MODE = 'closed';
    try {
      seedServing([servingRow()]);
      const out = await resolveGraphSet({ okfScopes: ['okf:itu:r-other:read'], isSuperAdmin: false });
      expect(out.graph_names).toEqual([]);
      expect(out.per_graph_labels).toEqual({});
      expect(out.repos).toEqual([]);
    } finally {
      delete process.env.OKF_SCOPE_MODE;
    }
  });

  test('authorized but NOT serving (draft/retracted) → excluded', async () => {
    // The serving query returns only publish+ingested rows; a draft repo the
    // caller holds a scope for simply never appears in the rows.
    seedServing([]); // nothing serving
    const out = await resolveGraphSet({ okfScopes: ['okf:itu:r-draft:admin'], isSuperAdmin: false });
    expect(out.graph_names).toEqual([]);
  });

  test('the resolver REFUSES when the store is unreachable — it never answers an empty set', async () => {
    // ADR agentic-017 D15 (fail-closed): on a posture-resolver failure the
    // DERIVED set is empty, never the legacy graph. The first half of that
    // contract lives HERE: an empty graph list is a LEGITIMATE answer ("this
    // caller may read nothing"), so a resolver that swallowed a store
    // failure into an empty list would make an outage indistinguishable
    // from "no access" — and the caller would proceed as if the caller had
    // been told. The failure must SURFACE (the route answers 5xx, and the
    // consumer's fail-closed default takes over).
    mockDb.query.mockRejectedValueOnce(new Error('connection refused'));
    await expect(resolveGraphSet({ okfScopes: [], isSuperAdmin: true })).rejects.toThrow('connection refused');
  });

  test('serving-set memo: repeat calls reuse the cache until reset', async () => {
    seedServing([servingRow()]);
    const first = await resolveGraphSet({ okfScopes: [], isSuperAdmin: true });
    // The serving query resolves ONCE — the second call is served from the memo
    // even though the programmed query reply changed.
    seedServing([servingRow({ repo_id: 'r-new', name: 'New Repo', version: 1 })]);
    const second = await resolveGraphSet({ okfScopes: [], isSuperAdmin: true });
    expect(second.graph_names).toEqual(first.graph_names);
    expect(mockDb.query).toHaveBeenCalledTimes(1);

    retrievalConfigService._resetServingCache();
    const third = await resolveGraphSet({ okfScopes: [], isSuperAdmin: true });
    expect(third.graph_names).toEqual(['OKF_new-repo_v1']);
    expect(mockDb.query).toHaveBeenCalledTimes(2);
  });
});

describe('resolveGraphSet DEFAULT-OPEN (OKF_SCOPE_MODE, product decision 2026-10-16)', () => {
  beforeEach(() => {
    mockDb._reset();
    retrievalConfigService._resetServingCache();
  });
  afterEach(() => {
    delete process.env.OKF_SCOPE_MODE;
  });

  test('open (default): a scopeless caller gets ALL serving graphs', async () => {
    seedServing([
      servingRow(),
      servingRow({ repo_id: 'r-health', name: 'Health Services', domain: 'health', version: 1 })
    ]);
    const out = await resolveGraphSet({ okfScopes: [], isSuperAdmin: false });
    expect(out.superadmin).toBe(false); // honest — default-open is NOT superadmin
    expect(out.scope_mode).toBe('open');
    expect(out.graph_names).toEqual(['OKF_kenya-gov_v3', 'OKF_health-services_v1']);
    expect(out.repos.map((r) => r.repo_id)).toEqual(['r-kenya', 'r-health']);
  });

  test('open: a caller holding a NON-granting scope still sees the PUBLIC repos (grants never remove access)', async () => {
    // David's rule (2026-10-16): "the user's ACL list determines what they
    // have access to ON TOP of the repos that are open for public access."
    // A scope that names nothing relevant changes NOTHING in open mode —
    // the exact list is closed-mode semantics only.
    seedServing([servingRow(), servingRow({ repo_id: 'r-health', name: 'Health Services', version: 1 })]);
    const out = await resolveGraphSet({ okfScopes: ['okf:itu:r-other:read'], isSuperAdmin: false });
    expect(out.graph_names).toEqual(['OKF_kenya-gov_v3', 'OKF_health-services_v1']); // public set intact
  });

  test('open: a MALFORMED-only claim sees the PUBLIC repos but NO restricted ones (restriction intended)', async () => {
    // Raw-list rule: the token carries okf entries, so no restricted repo
    // falls open — but public access is never revoked by garbage claims.
    seedServing([
      servingRow({ acl: { restricted: true } }),
      servingRow({ repo_id: 'r-open', name: 'Open', version: 1 })
    ]);
    const out = await resolveGraphSet({ okfScopes: ['okf:only-three', 'okf:t1:r-kenya:write'], isSuperAdmin: false });
    expect(out.graph_names).toEqual(['OKF_open_v1']); // restricted kenya gated out, public repo intact
  });

  test('an EXPLICIT garbage OKF_SCOPE_MODE degrades to closed (never silent-open)', async () => {
    process.env.OKF_SCOPE_MODE = 'opn'; // operator typo
    seedServing([servingRow()]);
    const out = await resolveGraphSet({ okfScopes: [], isSuperAdmin: false });
    expect(out.scope_mode).toBe('closed');
    expect(out.graph_names).toEqual([]);
  });

  test('an explicitly EMPTY OKF_SCOPE_MODE is garbage, not absence — degrades to closed', async () => {
    // Contract (env template): only the variable's ABSENCE means open; a
    // present-but-empty value is a misconfigured pin attempt and must fail
    // closed (compose passes it through via the unset-only ${VAR-open} form).
    process.env.OKF_SCOPE_MODE = '';
    seedServing([servingRow()]);
    const out = await resolveGraphSet({ okfScopes: [], isSuperAdmin: false });
    expect(out.scope_mode).toBe('closed');
    expect(out.graph_names).toEqual([]);
  });

  test('closed restores the historical default-deny for scopeless callers', async () => {
    process.env.OKF_SCOPE_MODE = 'closed';
    seedServing([servingRow()]);
    const out = await resolveGraphSet({ okfScopes: [], isSuperAdmin: false });
    expect(out.scope_mode).toBe('closed');
    expect(out.graph_names).toEqual([]);
  });

  test('open does not change superadmin or wildcard (already unrestricted)', async () => {
    seedServing([servingRow()]);
    const out = await resolveGraphSet({ okfScopes: [], isSuperAdmin: true });
    expect(out.superadmin).toBe(true);
    expect(out.graph_names).toEqual(['OKF_kenya-gov_v3']);
  });
});
