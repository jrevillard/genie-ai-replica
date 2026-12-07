// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * #2124 — the wildcard's LEVEL is what it grants (Option A, David's go
 * 2026-12-07). Before this fix deriveScopeAuthz set wildcard=true on a `*`
 * repo segment LEVEL-BLIND, so `okf:*:*:read` returned
 * { isSuperAdmin: true, authorizedRepoIds: null } — byte-identical to the
 * admin wildcard — and every `privileged = authorizedRepoIds === null` call
 * site treated a READ wildcard as superadmin: restricted-repo traversal, the
 * steward class (draft reads, ceiling field), the management list filter and
 * the retrieval-config privileged verdict.
 *
 * The narrowed semantics, pinned here at every boundary:
 *   - the authority: read-wildcard → { isSuperAdmin: false, authorizedRepoIds: null }
 *     (unrestricted READ base, never privilege); admin-wildcard unchanged;
 *   - the fence: a RESTRICTED repo denies a read-wildcard; exact-repo grants
 *     stay level-blind (read level is enough to read THAT repo);
 *   - the resolver: superadmin=false in the payload while every serving graph
 *     still resolves (unrestricted read — open AND closed mode);
 *   - the controller: a read-wildcard is NOT a steward (a draft repo's tree
 *     404s; the management list filters through a Set, never null) while an
 *     admin wildcard keeps every steward/privilege behavior it had.
 *
 * No shipped tooling mints read-wildcards (the Access panel mints per-repo
 * grants; the realm mints only okf:*:*:admin), so nothing migrates.
 */

jest.mock('../shared-lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../shared-lib/metrics', () => ({
  getMeter: () => ({
    counter: () => ({ add: () => {} }),
    createCounter: () => ({ add: () => {} })
  })
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() }))
}));
jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../services/audit-service', () => ({
  writeAudit: jest.fn().mockResolvedValue(null),
  listRepoLogs: jest.fn().mockResolvedValue([])
}));
jest.mock('../services/repository-service', () => ({
  getById: jest.fn().mockResolvedValue(null),
  list: jest.fn().mockResolvedValue({ items: [], next_cursor: null }),
  catalogueVersion: jest.fn().mockResolvedValue({ catalogue_version: 'cv-1' }),
  RepoError: class RepoError extends Error {
    constructor(code, message, status) {
      super(message);
      this.code = code;
      this.status = status;
    }
  }
}));
jest.mock('../services/concept-meta-service', () => {
  const base = {
    getConceptMeta: jest.fn().mockResolvedValue({ concept_id: 'c1', body: '# hi' }),
    listConceptTree: jest.fn().mockResolvedValue({ total: 0, offset: 0, limit: 200, concepts: [] })
  };
  return { __esModule: true, default: base, ...base };
});
// #1827: getConcept stamps origin availability through the doc-repo client.
jest.mock('../services/doc-repo-client', () => ({
  fetchDocMeta: jest.fn().mockResolvedValue({}),
  fetchDocMetaStatus: jest.fn().mockResolvedValue('present'),
  docRepoFileFields: jest.fn((f) => f)
}));

const mockDb = require('../shared-lib/db-connection-service').__mockDb;
const retrievalConfigService = require('../services/retrieval-config-service');
const { deriveScopeAuthz, resolveGraphSet } = require('../services/authz-resolver-service');
const { callerMayTraverseRepo } = require('../services/access-control-service');
const controller = require('../controllers/repository-controller');
const repoService = require('../services/repository-service');

function servingRow(overrides) {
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

function fakeReq(over = {}) {
  return {
    params: { repo_id: 'r1', concept_id: 'c1', ...(over.params || {}) },
    body: over.body || {},
    query: over.query || {},
    headers: over.headers || {},
    okfScopes: over.okfScopes || [],
    okfIsSuperAdmin: over.okfIsSuperAdmin !== undefined ? over.okfIsSuperAdmin : false,
    user: { sub: 'u1' }
  };
}

function fakeRes() {
  const res = { statusCode: 0, body: undefined, headers: {} };
  res.status = jest.fn((c) => {
    res.statusCode = c;
    return res;
  });
  res.json = jest.fn((b) => {
    res.body = b;
    return res;
  });
  res.setHeader = jest.fn((k, v) => {
    res.headers[k.toLowerCase()] = v;
  });
  res.set = jest.fn((k, v) => {
    res.headers[k.toLowerCase()] = v;
    return res;
  });
  res.send = jest.fn((b) => {
    res.body = b;
    return res;
  });
  return res;
}

async function drive(handler, over = {}) {
  const req = fakeReq(over);
  const res = fakeRes();
  const next = jest.fn();
  await handler(req, res, next);
  return { req, res, next };
}

const READ_WILDCARD = ['okf:itu:*:read'];
const ADMIN_WILDCARD = ['okf:itu:*:admin'];
const RESTRICTED_REPO = { repo_id: 'r1', name: 'R', acl: { restricted: true, required_scopes: ['okf:t:dom:admin'] } };

describe('#2124 the authority — deriveScopeAuthz is level-aware on the wildcard', () => {
  test('a READ-level wildcard is unrestricted but NOT superadmin', () => {
    expect(deriveScopeAuthz(READ_WILDCARD, false)).toEqual({ isSuperAdmin: false, authorizedRepoIds: null });
  });

  test('an ADMIN-level wildcard stays superadmin (unchanged)', () => {
    expect(deriveScopeAuthz(ADMIN_WILDCARD, false)).toEqual({ isSuperAdmin: true, authorizedRepoIds: null });
  });

  test('exact grants accumulated alongside a read-wildcard do not promote it', () => {
    const out = deriveScopeAuthz([...READ_WILDCARD, 'okf:itu:repoA:admin'], false);
    expect(out.isSuperAdmin).toBe(false);
    expect(out.authorizedRepoIds).toBeNull();
  });

  test('exact grants accumulated alongside an admin-wildcard stay superadmin', () => {
    expect(deriveScopeAuthz([...ADMIN_WILDCARD, 'okf:itu:repoA:read'], false).isSuperAdmin).toBe(true);
  });

  test('the tools-admin role flag still short-circuits to superadmin', () => {
    expect(deriveScopeAuthz([], true)).toEqual({ isSuperAdmin: true, authorizedRepoIds: null });
  });
});

describe('#2124 the fence — callerMayTraverseRepo', () => {
  test('a RESTRICTED repo denies a read-wildcard caller', () => {
    expect(callerMayTraverseRepo(RESTRICTED_REPO, READ_WILDCARD, false)).toBe(false);
  });

  test('a RESTRICTED repo admits an admin-wildcard caller (unchanged)', () => {
    expect(callerMayTraverseRepo(RESTRICTED_REPO, ADMIN_WILDCARD, false)).toBe(true);
  });

  test('an exact per-repo read grant still admits (level-blind at the repo level, unchanged)', () => {
    expect(callerMayTraverseRepo(RESTRICTED_REPO, ['okf:itu:r1:read'], false)).toBe(true);
  });

  test('a never-restricted repo admits a read-wildcard caller (the read is unrestricted)', () => {
    expect(callerMayTraverseRepo({ repo_id: 'r1' }, READ_WILDCARD, false)).toBe(true);
  });
});

describe('#2124 the resolver — resolveGraphSet', () => {
  beforeEach(() => {
    mockDb._reset();
    retrievalConfigService._resetServingCache();
  });

  test('a read-wildcard resolves every serving graph but reports superadmin=false', async () => {
    seedServing([servingRow(), servingRow({ repo_id: 'r-health', name: 'Health', domain: 'health', version: 1 })]);
    const out = await resolveGraphSet({ okfScopes: READ_WILDCARD, isSuperAdmin: false });
    expect(out.superadmin).toBe(false);
    expect(out.graph_names.sort()).toEqual(['OKF_health_v1', 'OKF_kenya-gov_v3']);
  });

  test('closed mode: a read-wildcard still resolves every UNRESTRICTED serving graph (unrestricted read)', async () => {
    process.env.OKF_SCOPE_MODE = 'closed';
    try {
      seedServing([servingRow()]);
      const out = await resolveGraphSet({ okfScopes: READ_WILDCARD, isSuperAdmin: false });
      expect(out.superadmin).toBe(false);
      expect(out.graph_names).toEqual(['OKF_kenya-gov_v3']);
    } finally {
      delete process.env.OKF_SCOPE_MODE;
    }
  });

  test('closed mode: a read-wildcard does NOT traverse a restricted repo (fence applies)', async () => {
    process.env.OKF_SCOPE_MODE = 'closed';
    try {
      seedServing([
        servingRow({ repo_id: 'r-fenced', name: 'Fenced', domain: 'd', version: 1, acl: { restricted: true } })
      ]);
      const out = await resolveGraphSet({ okfScopes: READ_WILDCARD, isSuperAdmin: false });
      expect(out.graph_names).toEqual([]);
    } finally {
      delete process.env.OKF_SCOPE_MODE;
    }
  });

  test('an admin-wildcard keeps superadmin=true and everything serving (unchanged)', async () => {
    seedServing([servingRow()]);
    const out = await resolveGraphSet({ okfScopes: ADMIN_WILDCARD, isSuperAdmin: false });
    expect(out.superadmin).toBe(true);
    expect(out.graph_names).toEqual(['OKF_kenya-gov_v3']);
  });
});

describe('#2124 the controller — steward class and management filter', () => {
  const conceptMetaService = require('../services/concept-meta-service');

  beforeEach(() => {
    jest.clearAllMocks();
    repoService.getById.mockResolvedValue(null);
    repoService.list.mockResolvedValue({ items: [], next_cursor: null });
    conceptMetaService.getConceptMeta.mockResolvedValue({ concept_id: 'c1', body: '# hi' });
    conceptMetaService.listConceptTree.mockResolvedValue({ total: 0, offset: 0, limit: 200, concepts: [] });
  });

  test('a read-wildcard is NOT a steward: a draft repo concept read 404s (publication gate)', async () => {
    repoService.getById.mockResolvedValueOnce({
      repo_id: 'r1',
      name: 'R',
      lifecycle_state: 'draft',
      ingested_at: null
    });
    const { res, next } = await drive(controller.getConcept, { okfScopes: READ_WILDCARD });
    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].status).toBe(404);
    expect(res.statusCode).toBe(0);
  });

  test('an admin-wildcard IS a steward: the same draft repo read serves (unchanged)', async () => {
    repoService.getById.mockResolvedValueOnce({
      repo_id: 'r1',
      name: 'R',
      lifecycle_state: 'draft',
      ingested_at: null
    });
    const { res } = await drive(controller.getConcept, { okfScopes: ADMIN_WILDCARD });
    expect(res.statusCode).toBe(200);
  });

  test('a read-wildcard is NOT a steward: a draft repo concept tree 404s', async () => {
    repoService.getById.mockResolvedValueOnce({
      repo_id: 'r1',
      name: 'R',
      lifecycle_state: 'draft',
      ingested_at: null
    });
    const { next } = await drive(controller.getConceptTree, { okfScopes: READ_WILDCARD });
    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].status).toBe(404);
  });

  test('a read-wildcard does not see a RESTRICTED repo through the concept read fence', async () => {
    repoService.getById.mockResolvedValueOnce(RESTRICTED_REPO);
    const { next } = await drive(controller.getConcept, { okfScopes: READ_WILDCARD });
    expect(next).toHaveBeenCalled();
    expect(next.mock.calls[0][0].status).toBe(404);
  });

  test('an admin-wildcard traverses the same RESTRICTED repo (unchanged)', async () => {
    repoService.getById.mockResolvedValueOnce(RESTRICTED_REPO);
    const { res } = await drive(controller.getConcept, { okfScopes: ADMIN_WILDCARD });
    expect(res.statusCode).toBe(200);
  });

  test('the management list filter: a read-wildcard filters through a Set, never null', async () => {
    await drive(controller.listRepos, { okfScopes: READ_WILDCARD });
    expect(repoService.list).toHaveBeenCalled();
    const arg = repoService.list.mock.calls[0][0];
    expect(arg.authz).toBeInstanceOf(Set);
  });

  test('the management list filter: an admin-wildcard stays null = unrestricted (unchanged)', async () => {
    await drive(controller.listRepos, { okfScopes: ADMIN_WILDCARD });
    expect(repoService.list).toHaveBeenCalled();
    expect(repoService.list.mock.calls[0][0].authz).toBeNull();
  });
});
