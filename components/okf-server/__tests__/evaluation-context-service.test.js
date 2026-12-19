// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2061 phase 2 — E-1, the Evaluation Context object.
//
// An Evaluation Context is a NAMED, VERSIONED, SNAPSHOT-RESOLVED authorization
// principal: the union of the scopes its referenced Keycloak groups carry,
// resolved through the ONE authority (resolveGraphSet) and frozen into the
// context doc. The tests below pin the three things the epic names:
//
//   1. the resolution is byte-identical to resolveGraphSet for the same scope
//      list (no second authority);
//   2. the union of several group memberships is the union — the same
//      reduction a multi-group token gets;
//   3. the OPEN context is first-class: empty scopes + empty principal refs
//      resolve as the deployment's default posture, and CLOSED mode is an
//      empty carrier WITH a loud warning, never a silent one.
//
// And the one thing the epic forbids: a context can never carry a hand-listed
// graph set. The only inputs are scopes and group refs.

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
jest.mock('../src/domain/audit/service', () => ({
  createAuditService: () => ({ writeAudit: jest.fn().mockResolvedValue(null) })
}));

// The Keycloak side is the only external dependency of a resolution: the
// realm roles each referenced group carries. The mock answers per group id.
jest.mock('../src/domain/keycloak-access/service', () => ({
  createKeycloakAccess: () => ({
    isConfigured: jest.fn(() => true),
    // The real service resolves a principal reference by NAME first (the
    // reference may also be a uuid-shaped group id).
    findGroupByName: jest.fn(async (name) => {
      const known = {
        'g-a': 'g-a',
        'g-b': 'g-b',
        'g-fence-a': 'g-fence-a',
        'g-fence-b': 'g-fence-b',
        'g-wild': 'g-wild',
        'g-admin': 'g-admin',
        'g-none': 'g-none',
        'g-broken': 'g-broken'
      };
      return known[name] ? { id: known[name], name } : null;
    }),
    groupRealmRoles: jest.fn(async (groupId) => {
      // A Keycloak that cannot answer for a group it knows.
      if (groupId === 'g-broken') throw new Error('keycloak unreachable');
      const groups = {
        'g-a': [{ id: 'r1', name: 'okf:t:r-a:read' }],
        'g-b': [{ id: 'r2', name: 'okf:t:r-b:read' }],
        'g-fence-a': [{ id: 'r5', name: 'okf:t:r-fence-a:read' }],
        'g-fence-b': [{ id: 'r6', name: 'okf:t:r-fence-b:read' }],
        'g-wild': [{ id: 'r3', name: 'okf:*:*:admin' }],
        'g-admin': [{ id: 'r4', name: 'tools-admin' }],
        'g-none': []
      };
      return groups[groupId] || [];
    })
  })
}));

const mockDb = require('../shared-lib/db-connection-service').__mockDb;
const retrievalConfigService = require('../src/host/composition').retrievalConfigService;
const { resolveGraphSet } = require('../services/authz-resolver-service');
const keycloakAccess = require('../src/host/composition').keycloakAccess;
const { writeAudit } = require('../src/host/composition').auditService;
const evalCtx = require('../src/host/composition').evaluationContextService;

/** A serving row, in the shape retrieval-config-service.servingRepos reads.
 *  The graph name is minted from the row's NAME and version
 *  (workingGraphName), so the name follows the repo_id unless overridden. */
function servingRow(overrides = {}) {
  const row = Object.assign(
    {
      repo_id: 'r-open',
      name: null,
      domain: 'general',
      version: 1,
      lifecycle_state: 'publish',
      ingested_at: '2026-11-01T00:00:00Z',
      acl: null
    },
    overrides
  );
  if (!row.name) row.name = row.repo_id.replace(/^r-/, '');
  return row;
}

function seedServing(rows) {
  mockDb.query.mockResolvedValueOnce({ all: async () => rows });
  retrievalConfigService._resetServingCache();
}

describe('#2061 E-1: the Evaluation Context resolves through the ONE authority', () => {
  beforeEach(() => {
    mockDb._reset();
    retrievalConfigService._resetServingCache();
    keycloakAccess.groupRealmRoles.mockClear();
    writeAudit.mockClear();
    delete process.env.OKF_SCOPE_MODE;
  });

  test('the resolution is BYTE-IDENTICAL to resolveGraphSet for the same scope list', async () => {
    // The epic's acceptance criterion: "Resolution output byte-identical to
    // resolveGraphSet for the same scope list". The context must not
    // recompose the rule — it must CALL it.
    seedServing([servingRow({ repo_id: 'r-a' }), servingRow({ repo_id: 'r-b' })]);
    const scopes = ['okf:t:r-a:read', 'okf:t:r-b:read'];

    const resolved = await evalCtx.resolveContext({ scopes, principal_refs: [] });
    const direct = await resolveGraphSet({ okfScopes: scopes, isSuperAdmin: false });

    expect(resolved.graph_names).toEqual(direct.graph_names);
    expect(resolved.repos).toEqual(direct.repos);
    expect(resolved.scope_mode).toBe(direct.scope_mode);
  });

  test('the union of TWO groups is the union of their scopes (a multi-group token)', async () => {
    // The deployment's PUBLIC set (unrestricted) is in every carrier — the
    // product rule: in open mode a grant is ADDITIVE over the public set.
    // The difference between two principals is the FENCED repositories they
    // are granted, and the union is exactly the two of them.
    seedServing([
      servingRow({ repo_id: 'r-public' }),
      servingRow({ repo_id: 'r-fence-a', acl: { restricted: true } }),
      servingRow({ repo_id: 'r-fence-b', acl: { restricted: true } })
    ]);
    const onlyA = await evalCtx.resolveContext({ scopes: [], principal_refs: ['g-fence-a'] });
    const onlyB = await evalCtx.resolveContext({ scopes: [], principal_refs: ['g-fence-b'] });
    const both = await evalCtx.resolveContext({ scopes: [], principal_refs: ['g-fence-a', 'g-fence-b'] });

    expect(onlyA.scopes).toEqual(['okf:t:r-fence-a:read']);
    expect(onlyA.graph_names.sort()).toEqual(['OKF_fence-a_v1', 'OKF_public_v1']);
    expect(onlyB.graph_names.sort()).toEqual(['OKF_fence-b_v1', 'OKF_public_v1']);
    // THE union: both fenced repositories, and the public one.
    expect(both.scopes.sort()).toEqual(['okf:t:r-fence-a:read', 'okf:t:r-fence-b:read']);
    expect(both.graph_names.sort()).toEqual(['OKF_fence-a_v1', 'OKF_fence-b_v1', 'OKF_public_v1']);
  });

  test('a group holding a WILDCARD scope is privileged (wildcard-in-any-group)', async () => {
    seedServing([servingRow({ repo_id: 'r-a' }), servingRow({ repo_id: 'r-b' })]);
    const resolved = await evalCtx.resolveContext({ scopes: [], principal_refs: ['g-wild'] });
    expect(resolved.scopes).toEqual(['okf:*:*:admin']);
    expect(resolved.graph_names).toHaveLength(2);
  });

  test('a group holding the tools-admin realm role is privileged (the token reduction)', async () => {
    // A multi-group token carries `tools-admin` in realm_access.roles, and the
    // middleware reads it from there. The context must reduce the same way.
    seedServing([servingRow({ repo_id: 'r-a' })]);
    const resolved = await evalCtx.resolveContext({ scopes: [], principal_refs: ['g-admin'] });
    expect(resolved.graph_names).toHaveLength(1);
  });

  test('a group with NO scope role grants nothing', async () => {
    seedServing([servingRow({ repo_id: 'r-a' })]);
    const resolved = await evalCtx.resolveContext({ scopes: [], principal_refs: ['g-none'] });
    expect(resolved.scopes).toEqual([]);
  });

  test("the explicit scopes and the groups' scopes are UNIONED (never intersected)", async () => {
    seedServing([servingRow({ repo_id: 'r-a' }), servingRow({ repo_id: 'r-b' })]);
    const resolved = await evalCtx.resolveContext({
      scopes: ['okf:t:r-a:read'],
      principal_refs: ['g-b']
    });
    expect(resolved.scopes.sort()).toEqual(['okf:t:r-a:read', 'okf:t:r-b:read']);
  });
});

describe('#2061 E-1: the OPEN context is first-class', () => {
  beforeEach(() => {
    mockDb._reset();
    retrievalConfigService._resetServingCache();
    delete process.env.OKF_SCOPE_MODE;
  });

  test('OPEN context in OPEN mode = every UNRESTRICTED serving repo (restricted still fenced)', async () => {
    seedServing([servingRow({ repo_id: 'r-open' }), servingRow({ repo_id: 'r-fenced', acl: { restricted: true } })]);
    const resolved = await evalCtx.resolveContext({ scopes: [], principal_refs: [] });
    expect(resolved.graph_names).toEqual(['OKF_open_v1']);
    expect(resolved.warnings).toEqual([]);
  });

  test('OPEN context in CLOSED mode = an EMPTY carrier WITH a loud warning', async () => {
    process.env.OKF_SCOPE_MODE = 'closed';
    seedServing([servingRow({ repo_id: 'r-open' })]);
    const resolved = await evalCtx.resolveContext({ scopes: [], principal_refs: [] });
    expect(resolved.graph_names).toEqual([]);
    expect(resolved.warnings.length).toBeGreaterThan(0);
    expect(String(resolved.warnings[0]).toLowerCase()).toContain('closed');
  });
});

describe('#2061 E-1: the context is a named, versioned, immutable object', () => {
  beforeEach(() => {
    mockDb._reset();
    retrievalConfigService._resetServingCache();
    keycloakAccess.groupRealmRoles.mockClear();
    writeAudit.mockClear();
    delete process.env.OKF_SCOPE_MODE;
  });

  test('create resolves, stores the SNAPSHOT, and audits', async () => {
    seedServing([servingRow({ repo_id: 'r-a' })]);
    const ctx = await evalCtx.createContext(
      { name: 'analysts', scopes: ['okf:t:r-a:read'], principal_refs: [] },
      { actor: { user_id: 'admin-1', name: 'Admin' } }
    );
    expect(ctx.name).toBe('analysts');
    expect(ctx.version).toBe(1);
    expect(ctx.resolved.graph_names).toEqual(['OKF_a_v1']);
    expect(ctx.resolved.hash).toEqual(expect.any(String));
    expect(ctx.created_by).toBe('admin-1');
    expect(writeAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'eval_context.create' }));
  });

  test('the doc carries NO hand-listed graph set — only scopes and group refs', async () => {
    seedServing([servingRow({ repo_id: 'r-a' })]);
    const ctx = await evalCtx.createContext(
      { name: 'analysts', scopes: ['okf:t:r-a:read'], principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    // The resolved snapshot IS a graph list — but it is a SNAPSHOT, not an
    // input: nothing the caller passed can inject a graph name.
    expect(ctx.resolved.graph_names).toEqual(['OKF_a_v1']);
    expect(ctx.graph_names).toBeUndefined();
    expect(ctx.scopes).toEqual(['okf:t:r-a:read']);
  });

  test('refresh re-resolves and BUMPS the version (the snapshot is never stale-silent)', async () => {
    seedServing([servingRow({ repo_id: 'r-a' })]);
    const created = await evalCtx.createContext(
      { name: 'analysts', scopes: ['okf:t:r-a:read'], principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    seedServing([servingRow({ repo_id: 'r-a' }), servingRow({ repo_id: 'r-b' })]);
    const refreshed = await evalCtx.refreshContext(created._key, { actor: { user_id: 'admin-1' } });
    expect(refreshed.version).toBe(2);
    expect(refreshed.resolved.graph_names).toHaveLength(2);
    expect(writeAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'eval_context.refresh' }));
  });

  test('the snapshot PERSISTS whether this context is the open one', async () => {
    // The rebind gate asks "is this the OPEN context?". If that answer only
    // exists in memory, the gate can never be satisfied by a STORED document
    // — and the rebind, with its audit trail, is unreachable for every
    // context that was ever created. The persisted snapshot must carry it.
    seedServing([servingRow({ repo_id: 'r-a' })]);
    const open = await evalCtx.createContext(
      { name: 'open', scopes: [], principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    expect(open.resolved.open_context).toBe(true);
    const restricted = await evalCtx.createContext(
      { name: 'analysts', scopes: ['okf:t:r-a:read'], principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    expect(restricted.resolved.open_context).toBe(false);
    // A refresh keeps the answer, and carries it with the version bump.
    const refreshed = await evalCtx.refreshContext(open._key, { actor: { user_id: 'admin-1' } });
    expect(refreshed.resolved.open_context).toBe(true);
  });

  test('a context with no name is REFUSED (an unnamed principal is not a context)', async () => {
    seedServing([servingRow({ repo_id: 'r-a' })]);
    await expect(evalCtx.createContext({ scopes: [] }, { actor: { user_id: 'admin-1' } })).rejects.toThrow(/name/i);
  });

  test('an unknown context id is REFUSED (never a silently empty carrier)', async () => {
    await expect(evalCtx.getContext('no-such-context')).rejects.toThrow(/not found/i);
  });

  test('the LIST issues a query ArangoDB can resolve (the engine refuses a wrong bind key)', async () => {
    // Measured live on 2026-11-22: the list endpoint answered HTTP 500 —
    // "no value specified for declared bind parameter '@collection'". A
    // `@@collection` placeholder is a COLLECTION-NAME bind parameter and
    // the engine reads its value under the key `@collection`; the key
    // `collection` leaves the placeholder empty and the engine refuses the
    // whole query. The mock refuses it the same way, so the defect cannot
    // be green in the unit suite and red in production.
    seedServing([servingRow({ repo_id: 'r-a' })]);
    await evalCtx.createContext(
      { name: 'analysts', scopes: ['okf:t:r-a:read'], principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    const items = await evalCtx.listContexts();
    expect(items.map((c) => c.name)).toEqual(['analysts']);
    const [text, bindVars] = mockDb.query.mock.calls[mockDb.query.mock.calls.length - 1];
    expect(text).toContain('@@collection');
    expect(Object.keys(bindVars)).toEqual(['@collection']);
  });

  // #2201 — the CATALOGUE must carry the carrier's repository IDS, not only
  // the COUNT the reach facts expose. The RAGAS picker derives its default
  // selection from the carrier and says "this repository is not in this
  // context's carrier" — both need the ids, and a catalogue that carried
  // only a count would leave the panel to guess (or to show nothing).
  test("the CATALOGUE carries the carrier's repository ids (not only the count)", async () => {
    seedServing([servingRow({ repo_id: 'r-a' }), servingRow({ repo_id: 'r-b' })]);
    await evalCtx.createContext(
      { name: 'analysts', scopes: ['okf:t:r-a:read', 'okf:t:r-b:read'], principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    const items = await evalCtx.listContexts();
    expect(items[0].resolved.repo_ids).toEqual(['r-a', 'r-b']);
    // The rows themselves are untouched — the ids are an ADDITION.
    expect(items[0].resolved.repos.map((r) => r.repo_id)).toEqual(['r-a', 'r-b']);
  });

  test('a context document with NO resolution still lists (its id list is empty, never undefined)', async () => {
    // An OLD document (or a hand-made one) has no `resolved` at all: the
    // catalogue must still answer the question the picker asks of every
    // context it renders — with an empty list, never undefined, which the
    // picker would read as "unknown".
    await mockDb.collection('okf_evaluation_contexts').save({
      _key: 'ec-old',
      name: 'old',
      version: 1,
      created_at: '2026-01-01T00:00:00.000Z'
    });
    const items = await evalCtx.listContexts();
    const old = items.find((c) => c._key === 'ec-old');
    expect(old.resolved.repo_ids).toEqual([]);
  });

  test('the snapshot records the EFFECTIVE scopes it resolved from (not only the inputs)', async () => {
    // The input scopes are what the operator typed; the EFFECTIVE scopes are
    // what the groups contributed — the union that was actually resolved.
    // A context that names only groups and stores an empty scope list
    // under-reports its own principal, and the audit row counts zero.
    seedServing([servingRow({ repo_id: 'r-fence-a', acl: { restricted: true } })]);
    const ctx = await evalCtx.createContext(
      { name: 'analysts', scopes: [], principal_refs: ['g-fence-a'] },
      { actor: { user_id: 'admin-1' } }
    );
    expect(ctx.scopes).toEqual([]); // the INPUT is empty — that is the input
    expect(ctx.resolved.scopes).toEqual(['okf:t:r-fence-a:read']); // the EFFECTIVE set
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ details: expect.objectContaining({ scopes: 1 }) })
    );
  });
});

describe('#2061 E-1: a principal that CANNOT be read is refused, never widened', () => {
  beforeEach(() => {
    mockDb._reset();
    retrievalConfigService._resetServingCache();
    keycloakAccess.groupRealmRoles.mockClear();
    keycloakAccess.findGroupByName.mockClear();
    writeAudit.mockClear();
    delete process.env.OKF_SCOPE_MODE;
  });

  test('a group Keycloak cannot answer for REFUSES the context (422)', async () => {
    // The failure mode this closes: an unreadable principal resolved to an
    // EMPTY scope list, which in the default OPEN mode resolves to the WHOLE
    // public corpus — so a context that could not be measured the group
    // measured the deployment, silently, and the run was scored as if it had
    // measured the group.
    seedServing([servingRow({ repo_id: 'r-public' })]);
    await expect(
      evalCtx.createContext({ name: 'analysts', principal_refs: ['g-broken'] }, { actor: { user_id: 'admin-1' } })
    ).rejects.toThrow(/could not be read/i);
    expect(writeAudit).not.toHaveBeenCalled();
  });

  test('a group that does not exist REFUSES the context (never the open corpus)', async () => {
    seedServing([servingRow({ repo_id: 'r-public' })]);
    await expect(
      evalCtx.createContext({ name: 'analysts', principal_refs: ['g-nope'] }, { actor: { user_id: 'admin-1' } })
    ).rejects.toThrow(/could not be read/i);
  });

  test('a refresh whose principal became unreadable FAILS and the snapshot stands', async () => {
    seedServing([servingRow({ repo_id: 'r-fence-a', acl: { restricted: true } })]);
    const created = await evalCtx.createContext(
      { name: 'analysts', principal_refs: ['g-fence-a'] },
      { actor: { user_id: 'admin-1' } }
    );
    keycloakAccess.groupRealmRoles.mockImplementationOnce(async () => {
      throw new Error('keycloak unreachable');
    });
    await expect(evalCtx.refreshContext(created._key, { actor: { user_id: 'admin-1' } })).rejects.toThrow(
      /could not be read/i
    );
    // The stored context still says what it resolved, at its own version.
    const stored = await evalCtx.getContext(created._key);
    expect(stored.version).toBe(1);
    expect(stored.resolved.graph_names).toEqual(['OKF_fence-a_v1']);
  });

  test('a group that resolves but carries NO scope says so out loud', async () => {
    // The truth here is the PUBLIC set (in open mode), which is a real
    // answer — but not the one an operator naming a "restricted" group
    // expects, so it is stated on the wire.
    seedServing([servingRow({ repo_id: 'r-public' })]);
    const ctx = await evalCtx.createContext(
      { name: 'analysts', principal_refs: ['g-none'] },
      { actor: { user_id: 'admin-1' } }
    );
    expect(ctx.warnings.join(' ')).toMatch(/no okf scope/i);
  });

  test('a scope string that is not a scope is REPORTED (the authority still ignores it)', async () => {
    seedServing([servingRow({ repo_id: 'r-a' })]);
    const ctx = await evalCtx.createContext(
      { name: 'analysts', scopes: ['okf:t:r-a:read', 'not-a-scope'] },
      { actor: { user_id: 'admin-1' } }
    );
    // The resolution is the authority's answer for the same list: the typo
    // grants nothing.
    expect(ctx.resolved.scopes).toEqual(['okf:t:r-a:read']);
    expect(ctx.warnings.join(' ')).toMatch(/not valid okf scope/i);
  });

  test('a filter the resolution does not apply is reported ON THE WIRE', async () => {
    seedServing([servingRow({ repo_id: 'r-a' })]);
    const ctx = await evalCtx.createContext(
      { name: 'analysts', scopes: ['okf:t:r-a:read'], filters: [{ field: 'domain', equals: 'x' }] },
      { actor: { user_id: 'admin-1' } }
    );
    expect(ctx.warnings.join(' ')).toMatch(/filter/i);
  });
});

describe('#2061 E-1/E-2: the carrier is narrowed to what the CALLER may traverse', () => {
  beforeEach(() => {
    mockDb._reset();
    retrievalConfigService._resetServingCache();
    writeAudit.mockClear();
    delete process.env.OKF_SCOPE_MODE;
  });

  test('a caller may not measure a repository it may not traverse', async () => {
    // The catalogue is superadmin-gated, but the CARRIER is read on the run
    // routes, which are repo-scoped-admin. Without this, naming a context
    // id was a way to have a restricted repository measured and persisted
    // into a record the caller can read.
    seedServing([servingRow({ repo_id: 'r-public' }), servingRow({ repo_id: 'r-fence-a', acl: { restricted: true } })]);
    const ctx = await evalCtx.createContext(
      { name: 'analysts', principal_refs: ['g-fence-a'] },
      { actor: { user_id: 'admin-1' } }
    );
    // A superadmin's carrier stands.
    const asAdmin = await evalCtx.carrierFor(ctx._key, { okfScopes: [], isSuperAdmin: true });
    expect(asAdmin.repo_ids).toEqual(expect.arrayContaining(['r-fence-a']));
    // A caller with no scope traverses the public set only — the fenced
    // repository is NOT in its carrier.
    const asReader = await evalCtx.carrierFor(ctx._key, { okfScopes: [], isSuperAdmin: false });
    expect(asReader.repo_ids).not.toContain('r-fence-a');
    expect(asReader.repo_ids).toContain('r-public');
  });

  test('a caller that may traverse nothing the context names is REFUSED (403)', async () => {
    seedServing([servingRow({ repo_id: 'r-fence-a', acl: { restricted: true } })]);
    const ctx = await evalCtx.createContext(
      { name: 'analysts', principal_refs: ['g-fence-a'] },
      { actor: { user_id: 'admin-1' } }
    );
    await expect(
      evalCtx.carrierFor(ctx._key, { okfScopes: ['okf:t:r-other:read'], isSuperAdmin: false })
    ).rejects.toThrow(/may traverse/i);
  });

  test('a WILDCARD-scope holder keeps the whole carrier (they are already unrestricted)', async () => {
    // The operator decision names BOTH privileged populations: the
    // `tools-admin` realm role and a wildcard `okf:*:*:admin` scope. A
    // wildcard scope is ALREADY unrestricted in deriveScopeAuthz, so the
    // narrowing is a no-op for them — the feature does not shrink.
    seedServing([
      servingRow({ repo_id: 'r-public', name: 'public' }),
      servingRow({ repo_id: 'r-fence-a', name: 'fencea', acl: { restricted: true } })
    ]);
    const ctx = await evalCtx.createContext(
      { name: 'analysts', principal_refs: ['g-fence-a'] },
      { actor: { user_id: 'admin-1' } }
    );
    const asWildcard = await evalCtx.carrierFor(ctx._key, {
      okfScopes: ['okf:*:*:admin'],
      isSuperAdmin: false
    });
    expect(asWildcard.repo_ids).toEqual(expect.arrayContaining(['r-fence-a']));
  });

  test('the carrier carries the MEASURED set hash beside the context hash', async () => {
    // The context hash is over its FULL frozen set; the measured hash is
    // over the repositories this caller may actually measure. After a
    // narrowing they are different populations, and the record must say
    // which is which.
    seedServing([
      servingRow({ repo_id: 'r-public', name: 'public' }),
      servingRow({ repo_id: 'r-fence-a', name: 'fencea', acl: { restricted: true } })
    ]);
    const ctx = await evalCtx.createContext(
      { name: 'analysts', principal_refs: ['g-fence-a'] },
      { actor: { user_id: 'admin-1' } }
    );
    const asAdmin = await evalCtx.carrierFor(ctx._key, { okfScopes: [], isSuperAdmin: true });
    const asReader = await evalCtx.carrierFor(ctx._key, { okfScopes: [], isSuperAdmin: false });
    expect(asAdmin.measured_hash).toEqual(expect.any(String));
    expect(asReader.measured_hash).toEqual(expect.any(String));
    // The two carriers measured different sets, so their measured hashes differ.
    expect(asAdmin.measured_hash).not.toBe(asReader.measured_hash);
    // The context's own hash is the SAME in both — it identifies the version.
    expect(asAdmin.context.hash).toBe(asReader.context.hash);
  });
});

describe('#2061 E-1/E-2: a STALE carrier is refused (the frozen graph name is gone)', () => {
  beforeEach(() => {
    mockDb._reset();
    retrievalConfigService._resetServingCache();
    writeAudit.mockClear();
    delete process.env.OKF_SCOPE_MODE;
  });

  test('a repository re-published after the freeze REFUSES the carrier (409)', async () => {
    // The snapshot froze the serving graph NAME. A re-publish renames the
    // serving graph (OKF_alpha_v1 -> OKF_alpha_v2), so the frozen name names
    // a corpus that no longer exists — the retriever answers a missing graph
    // with nothing, and a PARTLY stale carrier is the fail-open case.
    seedServing([servingRow({ repo_id: 'r-a', name: 'alpha', version: 1 })]);
    const ctx = await evalCtx.createContext(
      { name: 'analysts', principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    expect(ctx.resolved.graph_names).toEqual(['OKF_alpha_v1']);

    seedServing([servingRow({ repo_id: 'r-a', name: 'alpha', version: 2 })]);
    let error = null;
    try {
      await evalCtx.carrierFor(ctx._key, { okfScopes: [], isSuperAdmin: true });
    } catch (err) {
      error = err;
    }
    expect(error).toBeTruthy();
    expect(error.code).toBe('EVAL_CONTEXT_STALE');
    expect(error.status).toBe(409);
    // The message names BOTH names and the remedy.
    expect(error.message).toContain('OKF_alpha_v1');
    expect(error.message).toContain('OKF_alpha_v2');
    expect(error.message).toMatch(/refresh/i);
  });

  test('a repository that no longer serves at all is stale too (for a repo-scoped caller)', async () => {
    // #2274 re-homed the caller class: a RETRACTED repository is admitted for
    // a superadmin (the declared set is measurable regardless of serving
    // state), but for a repo-scoped caller the retraction still refuses the
    // carrier — their measured set is the serving set, and the corpus it
    // froze is gone.
    seedServing([servingRow({ repo_id: 'r-a', name: 'alpha', version: 1 })]);
    const ctx = await evalCtx.createContext(
      { name: 'analysts', principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    seedServing([]); // the repo was retracted
    await expect(evalCtx.carrierFor(ctx._key, { okfScopes: [], isSuperAdmin: false })).rejects.toThrow(
      /no longer current/i
    );
  });

  test('a carrier whose frozen names are still live is NOT refused', async () => {
    seedServing([servingRow({ repo_id: 'r-a', name: 'alpha', version: 1 })]);
    const ctx = await evalCtx.createContext(
      { name: 'analysts', principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    seedServing([servingRow({ repo_id: 'r-a', name: 'alpha', version: 1 })]);
    const carrier = await evalCtx.carrierFor(ctx._key, { okfScopes: [], isSuperAdmin: true });
    expect(carrier.repo_ids).toEqual(['r-a']);
  });

  test('a stale repository the caller may not traverse is WITHHELD from the refusal', async () => {
    // The check still SEES it — the context's hash covers the full frozen
    // set, so a stale restricted repository must still refuse the carrier —
    // but the refusal must not hand the caller the identity, or the live
    // graph name, of a repository outside their reach.
    seedServing([servingRow({ repo_id: 'r-fence-a', acl: { restricted: true } })]);
    const ctx = await evalCtx.createContext(
      { name: 'analysts', principal_refs: ['g-fence-a'] },
      { actor: { user_id: 'admin-1' } }
    );
    seedServing([servingRow({ repo_id: 'r-fence-a', acl: { restricted: true }, version: 2 })]);

    let scoped = null;
    try {
      await evalCtx.carrierFor(ctx._key, { okfScopes: [], isSuperAdmin: false });
    } catch (e) {
      scoped = e;
    }
    expect(scoped).toBeTruthy();
    expect(scoped.code).toBe('EVAL_CONTEXT_STALE');
    expect(scoped.message).not.toContain('fence-a');
    expect(scoped.message).not.toContain('OKF_fence-a_v2');
    expect(scoped.message).toMatch(/1 further repository/i);

    // A caller who MAY traverse it is told exactly what is stale.
    let admin = null;
    try {
      await evalCtx.carrierFor(ctx._key, { okfScopes: [], isSuperAdmin: true });
    } catch (e) {
      admin = e;
    }
    expect(admin).toBeTruthy();
    expect(admin.message).toContain('OKF_fence-a_v2');
  });
});

// ---------------------------------------------------------------------------
// #2061 phase 3 (E-7) — the BINDING.
//
// A suite is minted for a CONTEXT. The binding is what makes that concrete:
// the MEASURED set (the carrier, with the head versions the head leg races),
// the EXCLUDED set (what the caller may read but the context does NOT name —
// the abstention probes' source), and the TWO comparison keys.
//
// The keys are two because they answer two different questions: the serving
// set can change while the head stays, and the head can change while the
// serving set stays. The context VERSION answers neither (the serving set
// refreshes on the 30s TTL).
// ---------------------------------------------------------------------------

/** Route the db queries by their text: the serving scan, then the head read. */
function routeQueries(routes) {
  mockDb.query.mockImplementation(async (q) => {
    const text = typeof q === 'string' ? q : String((q && q.query) || '');
    for (const [needle, rows] of routes) {
      if (text.includes(needle)) return { all: async () => rows.map((r) => ({ ...r })) };
    }
    return { all: async () => [] };
  });
}

describe('#2061 phase 3 (E-7): the BINDING — the measured set, the excluded set, the keys', () => {
  beforeEach(() => {
    mockDb._reset();
    retrievalConfigService._resetServingCache();
    keycloakAccess.groupRealmRoles.mockClear();
    writeAudit.mockClear();
    delete process.env.OKF_SCOPE_MODE;
  });

  test('the head-version hash is order-independent and moves when a head version moves', () => {
    const rows = [
      { repo_id: 'r-a', head_version: 3 },
      { repo_id: 'r-b', head_version: 1 }
    ];
    const hash = evalCtx.headVersionHash(rows);
    expect(hash).toHaveLength(32);
    expect(evalCtx.headVersionHash([...rows].reverse())).toBe(hash);
    // The head VECTOR is what the head leg races — a re-built head is a
    // different measurement even when the serving graph is unchanged.
    expect(evalCtx.headVersionHash([{ repo_id: 'r-a', head_version: 4 }, rows[1]])).not.toBe(hash);
    // A repository with NO head is a fact, not an absence.
    expect(evalCtx.headVersionHash([{ repo_id: 'r-a', head_version: null }])).not.toBe(hash);
  });

  test('the binding names the MEASURED set with its head versions and BOTH comparison keys', async () => {
    routeQueries([
      [
        'lifecycle_state',
        [servingRow({ repo_id: 'r-public' }), servingRow({ repo_id: 'r-a', acl: { restricted: true } })]
      ],
      [
        'head_version',
        [
          { repo_id: 'r-public', head_version: 2 },
          { repo_id: 'r-a', head_version: 5 }
        ]
      ]
    ]);
    const ctx = await evalCtx.createContext(
      { name: 'group-a', scopes: ['okf:t:r-a:read'], principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    const binding = await evalCtx.bindingFor(ctx._key, { okfScopes: ['okf:t:r-a:read'], isSuperAdmin: false });

    expect(binding.context).toEqual(expect.objectContaining({ id: ctx._key, name: 'group-a', version: 1 }));
    // The measured set is the CARRIER — narrowed to this caller.
    expect(binding.repos.map((r) => r.repo_id).sort()).toEqual(['r-a', 'r-public']);
    // …with the head versions the head leg races.
    expect(binding.repos.find((r) => r.repo_id === 'r-a').head_version).toBe(5);
    // …and both keys, each naming what it is.
    expect(binding.repo_set_hash).toBe(evalCtx.repoSetHash(binding.repos));
    expect(binding.head_version_hash).toBe(evalCtx.headVersionHash(binding.repos));
    expect(binding.repo_set_hash).not.toBe(binding.head_version_hash);
  });

  test('the EXCLUDED set is what the caller may read but the context does NOT name', async () => {
    routeQueries([
      [
        'lifecycle_state',
        [
          servingRow({ repo_id: 'r-public' }),
          servingRow({ repo_id: 'r-a', acl: { restricted: true } }),
          servingRow({ repo_id: 'r-b', acl: { restricted: true } })
        ]
      ],
      [
        'head_version',
        [
          { repo_id: 'r-public', head_version: 2 },
          { repo_id: 'r-a', head_version: 5 },
          { repo_id: 'r-b', head_version: 1 }
        ]
      ]
    ]);
    const ctx = await evalCtx.createContext(
      { name: 'group-a', scopes: ['okf:t:r-a:read'], principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    // The caller is a SUPERADMIN: it may read every serving repository, so
    // the repository the context excludes is a legitimate probe source.
    const binding = await evalCtx.bindingFor(ctx._key, { okfScopes: [], isSuperAdmin: true });
    expect(binding.out_set.map((r) => r.repo_id)).toEqual(['r-b']);
    // The excluded repository is NOT in the measured set — that is the point.
    expect(binding.repos.map((r) => r.repo_id)).not.toContain('r-b');
  });

  test('a repo-scoped admin gets NO excluded set (they may not know what the context hides)', async () => {
    routeQueries([
      [
        'lifecycle_state',
        [
          servingRow({ repo_id: 'r-public' }),
          servingRow({ repo_id: 'r-a', acl: { restricted: true } }),
          servingRow({ repo_id: 'r-b', acl: { restricted: true } })
        ]
      ],
      [
        'head_version',
        [
          { repo_id: 'r-public', head_version: 2 },
          { repo_id: 'r-a', head_version: 5 }
        ]
      ]
    ]);
    const ctx = await evalCtx.createContext(
      { name: 'group-a', scopes: ['okf:t:r-a:read'], principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    const binding = await evalCtx.bindingFor(ctx._key, { okfScopes: ['okf:t:r-a:read'], isSuperAdmin: false });
    // The scoped admin may not traverse r-b, so the abstention probe that
    // would have leaked it is never minted.
    expect(binding.out_set).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// #2274 — the superadmin binds a PRE-INGESTION context. Heads compile from
// frontmatter alone and the routing suite is head arithmetic: neither needs
// an ingested corpus. The pre-launch tuning loop (author head → run suite →
// read verdict → tune → re-run) is the entire point of evaluation contexts,
// and it must work BEFORE any corpus lands. For a superadmin principal the
// carrier equals the context's DECLARED repository set — regardless of
// serving state and ingestion state. A repo-scoped caller's rules are
// unchanged.
// ---------------------------------------------------------------------------

/** Route the db queries: the serving scan FIRST (its AQL carries BOTH
 *  needles), then the declared-set scan ('deleted_at' only), then heads. */
function routeDeclared(routes) {
  mockDb.query.mockImplementation(async (q) => {
    const text = typeof q === 'string' ? q : String((q && q.query) || '');
    for (const [needle, rows] of routes) {
      if (text.includes(needle)) return { all: async () => rows.map((r) => ({ ...r })) };
    }
    return { all: async () => [] };
  });
}

/** A declared-but-not-serving repository row, as the declared-set scan reads
 *  it: in review, never published, zero ingested batches. */
function declaredRow(overrides = {}) {
  const row = Object.assign(
    { repo_id: 'r-a', name: null, domain: 'gov', version: 1, lifecycle_state: 'review', acl: null },
    overrides
  );
  if (!row.name) row.name = row.repo_id.replace(/^r-/, '');
  return row;
}

describe('#2274: the superadmin binds a PRE-INGESTION context — the declared set is measurable', () => {
  beforeEach(() => {
    mockDb._reset();
    retrievalConfigService._resetServingCache();
    keycloakAccess.groupRealmRoles.mockClear();
    writeAudit.mockClear();
    delete process.env.OKF_SCOPE_MODE;
  });

  test('a superadmin binds a context to a repository in review with zero batches — the binding succeeds', async () => {
    // NOTHING serves: a fresh deployment. The repo under test is in review,
    // never published, zero ingested batches — but its head is compiled.
    routeDeclared([
      ['lifecycle_state', []],
      ['deleted_at', [declaredRow()]],
      ['head_version', [{ repo_id: 'r-a', head_version: 2 }]]
    ]);
    const ctx = await evalCtx.createContext(
      { name: 'pre-ingest', scopes: ['okf:t:r-a:read'], principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    // The snapshot DECLARES the repository, frozen unserved.
    const binding = await evalCtx.bindingFor(ctx._key, { okfScopes: ['okf:t:r-a:read'], isSuperAdmin: true });
    expect(binding.carrier.repo_ids).toEqual(['r-a']);
    expect(binding.carrier.repos[0]).toEqual(
      expect.objectContaining({ repo_id: 'r-a', graph_name: null, serving: false })
    );
    // The head leg has its race key even pre-ingestion.
    expect(binding.repos[0].head_version).toBe(2);
    expect(binding.repo_set_hash).toHaveLength(32);
    // Nothing else serves, so the excluded set is empty — abstention probes
    // have no source, and the run simply carries none.
    expect(binding.out_set).toEqual([]);
  });

  test('a NON-superadmin caller still cannot traverse the pre-ingestion repository', async () => {
    routeDeclared([
      ['lifecycle_state', []],
      ['deleted_at', [declaredRow()]],
      ['head_version', []]
    ]);
    const ctx = await evalCtx.createContext(
      { name: 'pre-ingest', scopes: ['okf:t:r-a:read'], principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    await expect(
      evalCtx.bindingFor(ctx._key, { okfScopes: ['okf:t:r-a:read'], isSuperAdmin: false })
    ).rejects.toMatchObject({ name: 'EvalContextError', code: 'CARRIER_NOT_TRAVERSABLE' });
  });

  test('a RENAMED serving graph is still STALE for the superadmin — only the never-served state is admitted', async () => {
    // The context froze OKF_beta_v1; the repository has since been
    // re-published and now serves OKF_beta_v2. The corpus MOVED — the
    // fail-closed staleness gate keeps refusing, superadmin or not.
    routeDeclared([
      ['lifecycle_state', [servingRow({ repo_id: 'r-b', version: 1 })]],
      ['deleted_at', []],
      ['head_version', []]
    ]);
    const ctx = await evalCtx.createContext(
      { name: 'v1-bound', scopes: ['okf:t:r-b:read'], principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    routeDeclared([
      ['lifecycle_state', [servingRow({ repo_id: 'r-b', version: 2 })]],
      ['deleted_at', []],
      ['head_version', []]
    ]);
    retrievalConfigService._resetServingCache(); // the 30s serving memo
    await expect(
      evalCtx.bindingFor(ctx._key, { okfScopes: ['okf:t:r-b:read'], isSuperAdmin: true })
    ).rejects.toMatchObject({ name: 'EvalContextError', code: 'EVAL_CONTEXT_STALE' });
  });

  test('a RETRACTED repository is admitted for the superadmin — the declared set is measurable regardless of serving state', async () => {
    // The context froze the repository while it served; the repository has
    // since been retracted. The HEAD is still compiled and the routing suite
    // is head arithmetic — the tuning loop measures what exists.
    routeDeclared([
      ['lifecycle_state', [servingRow({ repo_id: 'r-a', version: 1 })]],
      ['deleted_at', []],
      ['head_version', [{ repo_id: 'r-a', head_version: 1 }]]
    ]);
    const ctx = await evalCtx.createContext(
      { name: 'then-served', scopes: ['okf:t:r-a:read'], principal_refs: [] },
      { actor: { user_id: 'admin-1' } }
    );
    routeDeclared([
      ['lifecycle_state', []],
      ['deleted_at', []],
      ['head_version', [{ repo_id: 'r-a', head_version: 1 }]]
    ]);
    retrievalConfigService._resetServingCache(); // the 30s serving memo
    const binding = await evalCtx.bindingFor(ctx._key, { okfScopes: ['okf:t:r-a:read'], isSuperAdmin: true });
    expect(binding.carrier.repo_ids).toEqual(['r-a']);
    expect(binding.repos[0].head_version).toBe(1);
  });
});
