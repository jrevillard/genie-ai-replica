// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Story 1.7 (ADR-okf-039 D1-D3) — retrieval mode governance pins:
// env-defaults → DB overlay, engagement gate (D2), serving-graph resolution
// through the workingGraphName authority, PUT validation + revision bump +
// before→after audit.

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
  createAuditService: () => ({
    writeAudit: jest.fn().mockResolvedValue(null),
    listAuditLogsByAction: jest.fn().mockResolvedValue([])
  })
}));

const mockDb = require('../shared-lib/db-connection-service').__mockDb;
const auditService = require('../src/host/composition').auditService;
const svc = require('../src/host/composition').retrievalConfigService;
const validator = require('../src/host/http/validators/retrieval-config-validator');

function repoRow(overrides) {
  return Object.assign(
    {
      repo_id: 'r-kenya',
      name: 'Kenya Gov',
      domain: 'government',
      version: 3,
      lifecycle_state: 'publish',
      ingested_at: '2026-09-20T00:00:00Z',
      deleted_at: null
    },
    overrides || {}
  );
}

function seedServing(rows) {
  mockDb.query.mockResolvedValueOnce({ all: async () => rows });
}

describe('retrieval-config-service (Story 1.7, ADR-okf-039)', () => {
  beforeEach(() => {
    mockDb._reset();
    svc._resetServingCache(); // the serving-set memo is shared with the authz resolver
    auditService.writeAudit.mockClear();
  });

  describe('getEffectiveConfig', () => {
    test('no governed row → sanitized env defaults, source env-defaults', async () => {
      const { config, source } = await svc.getEffectiveConfig();
      expect(source).toBe('env-defaults');
      expect(config.mode).toBe('legacy'); // the safe boot default
      expect(config.revision).toBe(0);
      expect(config.max_fanout_graphs).toBeGreaterThanOrEqual(1);
    });

    test('stored doc overrides field-by-field; missing fields fall back to env', async () => {
      mockDb.collection('okf_system_config').save({ _key: 'retrieval', mode: 'hybrid' });
      const { config, source } = await svc.getEffectiveConfig();
      expect(source).toBe('database');
      expect(config.mode).toBe('hybrid');
      // every other field still resolved (env default), never undefined
      expect(config.max_fanout_graphs).toBeDefined();
      expect(config.candidate_cap_global).toBeDefined();
    });

    test('sanitizeConfigShape: garbage from ANY source degrades to safe defaults', () => {
      // read-path sanitizer (code-review fix): a hand-edited doc or garbled
      // env var can never produce an out-of-band config value.
      const out = validator.sanitizeConfigShape({
        mode: 'turbo', // invalid → 'legacy'
        max_fanout_graphs: 9999, // out of range → default 5
        spine_max_hops: 'x', // non-integer → default 2
        extracted_hop_cap: NaN, // → default 1
        candidate_cap_per_graph: 0, // below min → default 50
        candidate_cap_global: 200 // valid → preserved
      });
      expect(out).toEqual({
        mode: 'legacy',
        max_fanout_graphs: 5,
        spine_max_hops: 2,
        extracted_hop_cap: 1,
        candidate_cap_per_graph: 50,
        candidate_cap_global: 200
      });
    });

    test('sanitizeConfigShape: null/undefined raw → pure defaults; unknown fields dropped', () => {
      expect(validator.sanitizeConfigShape(null)).toEqual(validator.DEFAULTS);
      const out = validator.sanitizeConfigShape({ mode: 'okf_only', hacker_field: true });
      expect(out.mode).toBe('okf_only');
      expect(out.hacker_field).toBeUndefined();
    });

    test('storage failure (non-404) surfaces — no silent env fallback', async () => {
      mockDb.collection('okf_system_config').document.mockRejectedValueOnce(new Error('cluster down'));
      await expect(svc.getEffectiveConfig()).rejects.toThrow('cluster down');
    });
  });

  describe('servingRepos + engagement gate', () => {
    test('only publish+ingested+not-deleted repos, graph names via workingGraphName', async () => {
      seedServing([
        repoRow(),
        repoRow({ repo_id: 'r-health', name: 'Health Services', domain: 'health', version: 1, ingested_version: 1 })
      ]);
      const serving = await svc.servingRepos({ fresh: true });
      expect(serving.map((s) => s.graph_name)).toEqual([
        'OKF_kenya-gov_v3', // serving = the ingested version, NOT v4
        'OKF_health-services_v1'
      ]);
    });

    test('engaged=false in legacy mode even with serving graphs; okf_only+zero serving warns', async () => {
      seedServing([repoRow()]);
      const legacy = await svc.getRetrievalConfig({ okfScopes: [], isSuperAdmin: true });
      expect(legacy.config.mode).toBe('legacy');
      expect(legacy.engaged).toBe(false); // D2: legacy NEVER engages the fan-out
      expect(legacy.serving_graph_count).toBe(1);
      expect(legacy.warnings).toHaveLength(0);

      // flip to okf_only with an EMPTY serving set (fresh read — the memo
      // would otherwise serve the cached 1-row set from the legacy check)
      mockDb._reset();
      svc._resetServingCache();
      mockDb.collection('okf_system_config').save({ _key: 'retrieval', mode: 'okf_only' });
      seedServing([]);
      const okfOnlyEmpty = await svc.getRetrievalConfig({ okfScopes: [], isSuperAdmin: true });
      expect(okfOnlyEmpty.engaged).toBe(false);
      expect(okfOnlyEmpty.warnings).toHaveLength(1); // structured warning, never silent fallback
    });

    test('INVALID mode value never engages (whitelist, not negation)', async () => {
      // a hand-edited/corrupt stored doc with an unknown mode must NOT switch
      // the fan-out on — the read-path sanitizer degrades it to 'legacy'
      mockDb.collection('okf_system_config').save({ _key: 'retrieval', mode: 'turbo' });
      seedServing([repoRow()]);
      const out = await svc.getRetrievalConfig({ okfScopes: [], isSuperAdmin: true });
      expect(out.config.mode).toBe('legacy'); // sanitized
      expect(out.engaged).toBe(false);
    });

    test('a PADDED mode is garbled too: it degrades to the safe default, never to a silent engagement', async () => {
      // ' okf_only ' is not a member of the vocabulary — the read-path
      // sanitizer treats it as any other garbled value (safe default), it
      // does NOT trim it into an engaged fan-out. The vocabulary is owned
      // HERE (the server publishes it next to the read-model, so a consumer
      // can check membership without a second copy of the enum).
      mockDb.collection('okf_system_config').save({ _key: 'retrieval', mode: ' okf_only ' });
      seedServing([repoRow()]);
      const out = await svc.getRetrievalConfig({ okfScopes: [], isSuperAdmin: true });
      expect(out.config.mode).toBe('legacy');
      expect(out.engaged).toBe(false);
      expect(out.modes).toEqual(['legacy', 'okf_only', 'hybrid']); // the declared vocabulary
    });

    test('engaged=true only when mode≠legacy AND ≥1 serving graph', async () => {
      mockDb.collection('okf_system_config').save({ _key: 'retrieval', mode: 'okf_only' });
      seedServing([repoRow()]);
      const out = await svc.getRetrievalConfig({ okfScopes: [], isSuperAdmin: true });
      expect(out.engaged).toBe(true);
      expect(out.serving_graphs[0]).toMatchObject({ repo_id: 'r-kenya', graph_name: 'OKF_kenya-gov_v3' });
    });

    test('CLOSED mode: serving view is per-caller — scoped caller sees only their intersection', async () => {
      // The exact list is CLOSED-mode semantics; in open mode grants sit ON
      // TOP of the public set (David 2026-10-16) and never remove access.
      process.env.OKF_SCOPE_MODE = 'closed';
      try {
        mockDb.collection('okf_system_config').save({ _key: 'retrieval', mode: 'hybrid' });
        seedServing([repoRow(), repoRow({ repo_id: 'r-health', name: 'Health Services', version: 1 })]);
        const scoped = await svc.getRetrievalConfig({ okfScopes: ['okf:itu:r-health:read'], isSuperAdmin: false });
        expect(scoped.config.mode).toBe('hybrid'); // global posture
        expect(scoped.serving_repo_ids).toEqual(['r-health']); // per-caller exact list
      } finally {
        delete process.env.OKF_SCOPE_MODE;
      }
    });

    // DEFAULT-OPEN (product decision 2026-10-16, read side only): the public
    // repos are the base for EVERY caller in open mode; grants (and the
    // per-repo restriction gate) decide the rest. Mirrors the resolveGraphSet
    // contract exactly — the carrier and the engaged gate must never disagree.
    describe('DEFAULT-OPEN serving view (OKF_SCOPE_MODE)', () => {
      afterEach(() => {
        delete process.env.OKF_SCOPE_MODE;
      });

      test('open (default): scopeless caller sees ALL serving repos and engages', async () => {
        mockDb.collection('okf_system_config').save({ _key: 'retrieval', mode: 'hybrid' });
        seedServing([repoRow(), repoRow({ repo_id: 'r-health', name: 'Health Services', version: 1 })]);
        const out = await svc.getRetrievalConfig({ okfScopes: [], isSuperAdmin: false });
        expect(out.scope_mode).toBe('open');
        expect(out.serving_graph_count).toBe(2);
        expect(out.engaged).toBe(true);
      });

      test('open: a non-granting scope changes NOTHING — the public set stays (grants never remove access)', async () => {
        mockDb.collection('okf_system_config').save({ _key: 'retrieval', mode: 'hybrid' });
        seedServing([repoRow(), repoRow({ repo_id: 'r-health', name: 'Health Services', version: 1 })]);
        const out = await svc.getRetrievalConfig({ okfScopes: ['okf:itu:r-other:read'], isSuperAdmin: false });
        expect(out.serving_graph_count).toBe(2); // the public set, intact
        expect(out.engaged).toBe(true);
      });

      test('open: a MALFORMED-only claim keeps the PUBLIC repos but reaches no restricted one (the mirror of the resolver rule)', async () => {
        // The raw-claim-list rule gates RESTRICTED repos only; public access
        // is never revoked. Pins the getRetrievalConfig half of the "must
        // mirror resolveGraphSet" contract (2026-10-16 review: this branch
        // was only tested at the resolver and gate level, so the mirror
        // could drift unnoticed).
        mockDb.collection('okf_system_config').save({ _key: 'retrieval', mode: 'hybrid' });
        seedServing([repoRow({ acl: { restricted: true } }), repoRow({ repo_id: 'r-open', name: 'Open', version: 1 })]);
        const out = await svc.getRetrievalConfig({
          okfScopes: ['okf:only-three', 'okf:t1:r-kenya:write'],
          isSuperAdmin: false
        });
        expect(out.scope_mode).toBe('open');
        expect(out.serving_repo_ids).toEqual(['r-open']); // restricted gated, public intact
      });

      test('closed restores the historical default-deny (nothing granted = nothing authorized)', async () => {
        process.env.OKF_SCOPE_MODE = 'closed';
        mockDb.collection('okf_system_config').save({ _key: 'retrieval', mode: 'hybrid' });
        seedServing([repoRow(), repoRow({ repo_id: 'r-health', name: 'Health Services', version: 1 })]);
        const out = await svc.getRetrievalConfig({ okfScopes: [], isSuperAdmin: false });
        expect(out.scope_mode).toBe('closed');
        expect(out.serving_graph_count).toBe(0);
        expect(out.engaged).toBe(false);
      });

      test('updated_by (the governing admin sub) is stripped for non-superadmin callers', async () => {
        // DEFAULT-OPEN exposure control: the GET is reachable by scopeless
        // callers; Keycloak identity metadata is superadmin-only.
        mockDb.collection('okf_system_config').save({
          _key: 'retrieval',
          mode: 'hybrid',
          revision: 3,
          updated_at: '2026-10-16T00:00:00Z',
          updated_by: 'steward-9'
        });
        seedServing([repoRow()]);
        const plain = await svc.getRetrievalConfig({ okfScopes: [], isSuperAdmin: false });
        expect(plain.config.updated_by).toBeNull();
        const admin = await svc.getRetrievalConfig({ okfScopes: [], isSuperAdmin: true });
        expect(admin.config.updated_by).toBe('steward-9');
      });

      test('updated_by stays stripped for a WILDCARD-scope caller without the tools-admin role (raw-flag rule, pinned)', async () => {
        // The strip deliberately checks the RAW caller flag (the tools-admin
        // super-role), NOT deriveScopeAuthz's wildcard-equivalent: a wildcard
        // steward token is reach-equivalent to an admin (unrestricted serving
        // view, /authz/graphs reports superadmin:true) but is not the admin
        // identity. This cell pins that distinction so the two notions of
        // "superadmin" cannot be silently conflated later.
        mockDb.collection('okf_system_config').save({
          _key: 'retrieval',
          mode: 'hybrid',
          revision: 3,
          updated_at: '2026-10-16T00:00:00Z',
          updated_by: 'steward-9'
        });
        seedServing([repoRow()]);
        const wildcard = await svc.getRetrievalConfig({ okfScopes: ['okf:*:*:read'], isSuperAdmin: false });
        expect(wildcard.serving_graph_count).toBe(1); // unrestricted reach (wildcard)
        expect(wildcard.config.updated_by).toBeNull(); // identity metadata: role-only
      });
    });

    test('serving-set memo: repeat calls reuse the cache; TTL EXPIRY re-queries', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-09-20T12:00:00Z'));
      try {
        seedServing([repoRow()]);
        const first = await svc.servingRepos({ fresh: true });
        // within the TTL: served from the memo even though the programmed reply changed
        seedServing([repoRow({ repo_id: 'r-new', name: 'New Repo', version: 1 })]);
        const second = await svc.servingRepos();
        expect(second.map((r) => r.graph_name)).toEqual(first.map((r) => r.graph_name));
        expect(mockDb.query).toHaveBeenCalledTimes(1);
        // advance past the ≤30s bound: the memo is stale → re-query
        jest.setSystemTime(new Date('2026-09-20T12:00:31Z'));
        const third = await svc.servingRepos();
        expect(third.map((r) => r.graph_name)).toEqual(['OKF_new-repo_v1']);
        expect(mockDb.query).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('putRetrievalConfig', () => {
    test('valid PUT persists, bumps revision, audits before→after', async () => {
      const actor = { sub: 'steward-1', name: 'Steward' };
      const next = await svc.putRetrievalConfig({ mode: 'hybrid', max_fanout_graphs: 8 }, actor, '10.0.0.9');
      expect(next.mode).toBe('hybrid');
      expect(next.max_fanout_graphs).toBe(8);
      expect(next.revision).toBe(1);
      expect(next.updated_by).toBe('steward-1');
      const stored = await mockDb.collection('okf_system_config').document('retrieval');
      expect(stored.mode).toBe('hybrid');
      expect(auditService.writeAudit).toHaveBeenCalledTimes(1);
      const audit = auditService.writeAudit.mock.calls[0][0];
      expect(audit).toMatchObject({
        description: expect.stringContaining(' (revision 1)'), // the space before the revision survives (LOW-1)
        action: 'system.retrieval_config.update',
        repo_id: '_system',
        actor: 'steward-1',
        source_ip: '10.0.0.9'
      });
      expect(audit.details.after.mode).toBe('hybrid');
      expect(audit.details.before.mode).toBe('legacy');
      // audit fidelity (code-review fix): the raw prior STORED row + its
      // source ride alongside the effective before→after
      expect(audit.details.before_source).toBe('env-defaults');
      expect(audit.details.before_stored).toBeNull();
      expect(audit.description).toContain('mode: "legacy" → "hybrid"');
    });

    test('second PUT bumps revision to 2 (read-modify-write over governed row)', async () => {
      const actor = { sub: 'steward-1' };
      await svc.putRetrievalConfig({ mode: 'okf_only' }, actor);
      const next = await svc.putRetrievalConfig({ spine_max_hops: 3 }, actor);
      expect(next.revision).toBe(2);
      expect(next.mode).toBe('okf_only'); // unchanged field persists
      expect(next.spine_max_hops).toBe(3);
    });

    test('CONCURRENT FIRST-EVER PUT: the SAVE path retries on a conflict too (HIGH-1, MR4e review)', async () => {
      const col = mockDb.collection('okf_system_config');
      const actor = { sub: 'steward-1' };
      auditService.writeAudit.mockClear();
      // Two concurrent first-ever governance PUTs: the losing save hits the
      // duplicate-key conflict (errorNum 1210 riding HTTP 409). The legacy
      // try/catch wrapped BOTH write branches, so the loser retried,
      // re-read, and still landed its row. The adapter must classify the
      // save path too — a raw driver error here would surface as a 500.
      const conflict = Object.assign(new Error('duplicate key'), { errorNum: 1210, code: 409 });
      col.save.mockImplementationOnce(async () => {
        throw conflict;
      });
      const next = await svc.putRetrievalConfig({ mode: 'hybrid' }, actor);
      expect(next.revision).toBe(1); // the retry re-read (still no doc) → save wins
      expect(auditService.writeAudit).toHaveBeenCalledTimes(1);
    });
    test('CONCURRENT PUT conflict: retry-once re-reads and wins (no lost write)', async () => {
      const col = mockDb.collection('okf_system_config');
      const actor = { sub: 'steward-1' };
      await svc.putRetrievalConfig({ mode: 'okf_only' }, actor); // revision 1 exists
      auditService.writeAudit.mockClear();
      // simulate a concurrent steward write between our read and update:
      // first update rejects with the arango conflict shape, second succeeds
      const conflict = Object.assign(new Error('conflict'), { errorNum: 1200 });
      col.update.mockImplementationOnce(async () => {
        throw conflict;
      });
      const next = await svc.putRetrievalConfig({ max_fanout_graphs: 7 }, actor);
      expect(next.revision).toBe(2); // re-read after conflict → correct revision
      expect(next.max_fanout_graphs).toBe(7);
      expect(auditService.writeAudit).toHaveBeenCalledTimes(1);
    });

    test.each([
      [{ mode: 'turbo' }, /mode" must be one of/],
      [{ max_fanout_graphs: 0 }, /greater than or equal to 1/],
      [{ max_fanout_graphs: 21 }, /less than or equal to 20/],
      [{ spine_max_hops: 1.5 }, /must be an integer/],
      [{ repo_id: 'hack' }, /is not allowed/],
      [{}, /at least 1 key/],
      [null, /must be of type object/]
    ])('invalid payload %j → VALIDATION_ERROR (joi, house error shape)', (payload, re) => {
      // joi validation lives in the validator (called at the top of the async
      // service PUT and in the controller) — test it directly. Direct
      // try/catch (toThrow(objectContaining) compares message by equality in
      // this jest version and does not recurse into matchers).
      try {
        validator.validateRetrievalConfigPatch(payload);
        throw new Error('expected validateRetrievalConfigPatch to throw');
      } catch (err) {
        expect(err.code).toBe('VALIDATION_ERROR');
        expect(err.status).toBe(400);
        expect(Array.isArray(err.details)).toBe(true); // real Error + details
        expect(err.message + ' ' + err.details.join(' ')).toMatch(re);
      }
    });

    test('validation throws REAL Errors (stack preserved)', () => {
      try {
        validator.validateRetrievalConfigPatch({ mode: 'nope' });
        throw new Error('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(Error);
        expect(err.stack).toBeTruthy();
      }
    });
  });

  // Story 10.7 (#995) — the read-model the Studio card consumes, plus the
  // governance trail it reads back.
  describe('the Studio read-model (Story 10.7)', () => {
    test('the read-model carries the VALIDATION bounds and the mode enum (the card never keeps its own copy)', async () => {
      seedServing([repoRow()]);
      const out = await svc.getRetrievalConfig({ okfScopes: [], isSuperAdmin: true });
      expect(out.modes).toEqual(['legacy', 'okf_only', 'hybrid']);
      expect(out.limits).toEqual(validator.LIMITS);
      // the bounds ARE the validator's — one source, not a copy
      expect(out.limits.max_fanout_graphs).toEqual({ min: 1, max: 20 });
      expect(out.limits.candidate_cap_global).toEqual({ min: 1, max: 1000 });
    });

    test("listConfigAudit reads the trail by the config's OWN action constant", async () => {
      auditService.listAuditLogsByAction.mockResolvedValueOnce([
        { ts: '2026-11-05T09:00:00Z', actor: 'steward-1', description: 'Retrieval config updated' }
      ]);
      const rows = await svc.listConfigAudit({ limit: 25 });
      expect(rows).toHaveLength(1);
      expect(auditService.listAuditLogsByAction).toHaveBeenCalledWith('system.retrieval_config.update', { limit: 25 });
    });

    test('the WRITE stamps the SAME action the trail reads by (one constant, two sides)', async () => {
      await svc.putRetrievalConfig({ mode: 'hybrid' }, { sub: 'steward-1', name: 'Steward' });
      const written = auditService.writeAudit.mock.calls[0][0];
      expect(written.action).toBe('system.retrieval_config.update');
      // and the trail's filter is exactly that action
      auditService.listAuditLogsByAction.mockClear();
      await svc.listConfigAudit({});
      expect(auditService.listAuditLogsByAction.mock.calls[0][0]).toBe(written.action);
    });
  });
});
