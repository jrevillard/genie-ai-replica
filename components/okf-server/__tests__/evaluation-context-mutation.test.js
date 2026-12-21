// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2061 phase 4 amendment (David, 2026-11-25): evaluation contexts are
// MANAGEABLE — an operator can rename one, add/remove its groups, and
// delete one. Deletion is REFUSED while any test suite is bound to the
// context (the suite's frozen snapshot must never outlive its principal's
// catalogue entry silently).
//
//   1. updateContext: name + principal_refs changes re-resolve, bump the
//      version, and audit; an unreadable membership refuses (the refresh
//      rule — never silently widen to the public corpus).
//   2. deleteContext: refused with the in-use suites NAMED while any suite
//      (head or RAGAS) carries payload.context.id; otherwise removed+audited.
//   3. both routes are superadmin-gated and the pairing is pinned.

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/keycloak-auth-service', () => ({ verifyToken: jest.fn() }));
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

jest.mock('../src/domain/keycloak-access/service', () => ({
  createKeycloakAccess: () => ({
    isConfigured: jest.fn(() => true),
    searchGroups: jest.fn(async () => [
      { id: 'g-a', name: 'group-a' },
      { id: 'g-b', name: 'group-b' },
      { id: 'g-c', name: 'group-c' }
    ]),
    findGroupByName: jest.fn(async (name) => {
      const known = { 'group-a': 'g-a', 'group-b': 'g-b', 'group-c': 'g-c', 'group-ghost': 'g-ghost' };
      return known[name] ? { id: known[name], name } : null;
    }),
    groupRealmRoles: jest.fn(async (groupId) => {
      const roles = {
        'g-a': [{ name: 'okf:t:r-a:read' }],
        'g-b': [{ name: 'okf:t:r-b:read' }],
        'g-c': [{ name: 'okf:t:r-c:read' }],
        // The ghost group EXISTS in the realm directory but its roles read
        // fails — the unreadable-membership shape.
        'g-ghost': null
      };
      if (groupId === 'g-ghost') throw new Error('realm read failed');
      return roles[groupId] || [];
    }),
    groupMembers: jest.fn(async () => ({ members: [], truncated: false }))
  })
}));

const { __mockDb } = require('../shared-lib/db-connection-service');
const retrievalConfigService = require('../src/host/composition').retrievalConfigService;
const { writeAudit } = require('../src/host/composition').auditService;
const keycloakAccess = require('../src/host/composition').keycloakAccess;
const evalCtx = require('../src/host/composition').evaluationContextService;

function servingRow(repo_id) {
  return {
    repo_id,
    name: repo_id.replace(/^r-/, ''),
    domain: 'general',
    version: 1,
    lifecycle_state: 'publish',
    ingested_at: '2026-11-01T00:00:00Z',
    // FENCED, not public: a public row (acl null) sits in EVERY principal's
    // set, which would make the scoping assertions meaningless.
    acl: { restricted: true }
  };
}

function seedServing(rows) {
  __mockDb.query.mockResolvedValueOnce({ all: async () => rows });
  retrievalConfigService._resetServingCache();
}

describe('#2061 phase-4 amendment: managing an evaluation context', () => {
  beforeEach(() => {
    __mockDb._reset();
    retrievalConfigService._resetServingCache();
    writeAudit.mockClear();
  });

  async function makeContext() {
    seedServing([servingRow('r-a'), servingRow('r-b')]);
    const doc = await evalCtx.createContext(
      { name: 'readers', principal_refs: ['group-a'] },
      { actor: { user_id: 'u-admin' } }
    );
    return doc;
  }

  test('a context can be RENAMED without touching its memberships', async () => {
    const doc = await makeContext();
    const updated = await evalCtx.updateContext(doc._key, { name: 'readers-v2' }, { actor: { user_id: 'u-admin' } });
    expect(updated.name).toBe('readers-v2');
    expect(updated.principal_refs).toEqual(['group-a']);
    expect(updated.version).toBe(doc.version + 1);
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'eval_context.update', actor: 'u-admin' })
    );
  });

  test('memberships can be added and removed — the resolution follows, version bumps', async () => {
    const doc = await makeContext();
    seedServing([servingRow('r-a'), servingRow('r-b'), servingRow('r-c')]);
    const updated = await evalCtx.updateContext(
      doc._key,
      { principal_refs: ['group-b', 'group-c'] },
      { actor: { user_id: 'u-admin' } }
    );
    expect(updated.principal_refs).toEqual(['group-b', 'group-c']);
    // The union re-resolved through the one authority: r-b and r-c, not r-a.
    expect(updated.resolved.repos.map((r) => r.repo_id).sort()).toEqual(['r-b', 'r-c']);
    expect(updated.version).toBe(doc.version + 1);
  });

  test('an update naming an unreadable membership is REFUSED — the stored snapshot stands', async () => {
    const doc = await makeContext();
    await expect(
      evalCtx.updateContext(doc._key, { principal_refs: ['group-ghost'] }, { actor: { user_id: 'u-admin' } })
    ).rejects.toMatchObject({ code: 'PRINCIPAL_UNREADABLE', status: 422 });
    const still = await evalCtx.getContext(doc._key);
    expect(still.principal_refs).toEqual(['group-a']);
    expect(still.version).toBe(doc.version);
  });

  test('a delete is REFUSED while any suite is bound to the context — and NAMES the suites', async () => {
    const doc = await makeContext();
    // The in-use guard's query answers with the bound suites.
    __mockDb.query.mockResolvedValueOnce({
      all: async () => [
        // The REAL kinds the production writers emit: head suites are kind
        // 'suite' (head-suite-service), RAGAS benchmarks 'ragas_suite'.
        { _key: 'rs-1', kind: 'suite', suite_key: 'rs-1', name: 'Head suite A' },
        { _key: 'rx-1', kind: 'ragas_suite', suite_key: 'rx-1', name: 'Benchmark B' }
      ]
    });
    const err = await evalCtx.deleteContext(doc._key, { actor: { user_id: 'u-admin' } }).catch((e) => e);
    expect(err.code).toBe('CONTEXT_IN_USE');
    expect(err.status).toBe(409);
    // The refusal NAMES what holds the context in place.
    expect(err.message).toContain('Head suite A');
    expect(err.message).toContain('Benchmark B');
    const still = await evalCtx.getContext(doc._key);
    expect(still).toBeTruthy();
  });

  test('a delete with no bound suites removes the context and audits it', async () => {
    const doc = await makeContext();
    __mockDb.query.mockResolvedValueOnce({ all: async () => [] });
    await evalCtx.deleteContext(doc._key, { actor: { user_id: 'u-admin' } });
    await expect(evalCtx.getContext(doc._key)).rejects.toMatchObject({ code: 'CONTEXT_NOT_FOUND', status: 404 });
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'eval_context.delete', actor: 'u-admin' })
    );
  });

  test('a rename to a blank name is refused — ONE rule and ONE code with the create', async () => {
    const doc = await makeContext();
    await expect(
      evalCtx.updateContext(doc._key, { name: '   ' }, { actor: { user_id: 'u-admin' } })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });
    // A non-string name is the same refusal (the type arm, not the blank arm).
    await expect(
      evalCtx.updateContext(doc._key, { name: 42 }, { actor: { user_id: 'u-admin' } })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });
    // The create enforces an 80-character cap; a rename must not be the
    // loophole past it (the review round's consistency note).
    await expect(
      evalCtx.updateContext(doc._key, { name: 'x'.repeat(81) }, { actor: { user_id: 'u-admin' } })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });
    const still = await evalCtx.getContext(doc._key);
    expect(still.name).toBe('readers');
    expect(still.version).toBe(doc.version);
  });

  test('a malformed membership list is refused as INVALID_REFS — nothing is written', async () => {
    const doc = await makeContext();
    await expect(
      evalCtx.updateContext(doc._key, { principal_refs: 'group-a' }, { actor: { user_id: 'u-admin' } })
    ).rejects.toMatchObject({ code: 'INVALID_REFS', status: 400 });
    // A non-string ELEMENT is the same refusal (the element arm).
    await expect(
      evalCtx.updateContext(doc._key, { principal_refs: ['group-a', 7] }, { actor: { user_id: 'u-admin' } })
    ).rejects.toMatchObject({ code: 'INVALID_REFS', status: 400 });
    const still = await evalCtx.getContext(doc._key);
    expect(still.principal_refs).toEqual(['group-a']);
  });

  test('updating or deleting a context that does not exist says CONTEXT_NOT_FOUND', async () => {
    await expect(
      evalCtx.updateContext('ghost', { name: 'x' }, { actor: { user_id: 'u-admin' } })
    ).rejects.toMatchObject({ code: 'CONTEXT_NOT_FOUND', status: 404 });
    await expect(evalCtx.deleteContext('ghost', { actor: { user_id: 'u-admin' } })).rejects.toMatchObject({
      code: 'CONTEXT_NOT_FOUND',
      status: 404
    });
  });

  // The two new endpoints' HTTP ADAPTER contract: the status code on the
  // happy path and the error handoff to the shared handler on the refusal
  // path (what a supertest against the app would pin — this component's
  // tests reach the controller directly).
  describe('the manage endpoints answer through the controller', () => {
    const controller = require('../src/host/composition').createEvaluationContextController();
    const res = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });

    test('a successful update answers 200 with the updated doc', async () => {
      const doc = await makeContext();
      const r = res();
      await controller.updateContext({ params: { id: doc._key }, body: { name: 'readers-v2' } }, r, jest.fn());
      expect(r.status).toHaveBeenCalledWith(200);
      expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ name: 'readers-v2' }));
      // A request with NO body is a valid no-op update, not a crash — the
      // empty payload bumps the version and changes nothing else.
      const r2 = res();
      await controller.updateContext({ params: { id: doc._key } }, r2, jest.fn());
      expect(r2.status).toHaveBeenCalledWith(200);
      expect(r2.json).toHaveBeenCalledWith(expect.objectContaining({ name: 'readers-v2' }));
    });

    test('a refused update hands the error to the shared handler, not a 200', async () => {
      const doc = await makeContext();
      const r = res();
      const next = jest.fn();
      await controller.updateContext({ params: { id: doc._key }, body: { name: '   ' } }, r, next);
      expect(r.status).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 'VALIDATION_ERROR', status: 400 }));
    });

    test('a delete with no bound suites answers 200; the refusal path hands off too', async () => {
      const doc = await makeContext();
      __mockDb.query.mockResolvedValueOnce({ all: async () => [] });
      const r = res();
      await controller.deleteContext({ params: { id: doc._key } }, r, jest.fn());
      expect(r.status).toHaveBeenCalledWith(200);

      const doc2 = await makeContext();
      __mockDb.query.mockResolvedValueOnce({
        all: async () => [{ _key: 'rs-9', kind: 'suite', suite_key: 'rs-9', name: 'Holder suite' }]
      });
      const r2 = res();
      const next2 = jest.fn();
      await controller.deleteContext({ params: { id: doc2._key } }, r2, next2);
      expect(r2.status).not.toHaveBeenCalled();
      expect(next2).toHaveBeenCalledWith(expect.objectContaining({ code: 'CONTEXT_IN_USE', status: 409 }));
    });
  });

  test('an update that changes nothing still bumps the version — audited, unattributed to system', async () => {
    const doc = await makeContext();
    // No name, no memberships, no actor: the version still moves and the
    // audit row falls back to 'system'.
    const updated = await evalCtx.updateContext(doc._key, {}, {});
    expect(updated.version).toBe(doc.version + 1);
    expect(updated.name).toBe('readers');
    expect(updated.resolved.repos.map((r) => r.repo_id).sort()).toEqual(['r-a']);
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'eval_context.update', actor: 'system' })
    );
  });

  // The review round's finding: `col.replace(id, next)` does NOT enforce the
  // carried `_rev` (arangojs ignores revisions unless `ignoreRevs: false` is
  // passed), so two concurrent updates silently clobber — the loser's audit
  // row claims the same version while measuring a different set.
  test('concurrent updates REFUSE the loser (409 CONTEXT_MODIFIED) — never a silent clobber', async () => {
    const doc = await makeContext();
    seedServing([servingRow('r-a'), servingRow('r-b'), servingRow('r-c')]);
    const [a, b] = await Promise.allSettled([
      evalCtx.updateContext(doc._key, { principal_refs: ['group-b'] }, { actor: { user_id: 'u-a' } }),
      evalCtx.updateContext(doc._key, { principal_refs: ['group-c'] }, { actor: { user_id: 'u-b' } })
    ]);
    const outcomes = [a.status, b.status].sort();
    expect(outcomes).toEqual(['fulfilled', 'rejected']);
    const refused = a.status === 'rejected' ? a.reason : b.reason;
    expect(refused.code).toBe('CONTEXT_MODIFIED');
    expect(refused.status).toBe(409);
    // The stored row is the WINNER's write — exactly one version bump, one
    // membership set, never a blend of both.
    const winner = a.status === 'fulfilled' ? a.value : b.value;
    const still = await evalCtx.getContext(doc._key);
    expect(still.principal_refs).toEqual(winner.principal_refs);
    expect(still.version).toBe(doc.version + 1);
  });

  test('concurrent refreshes refuse the loser the same way', async () => {
    const doc = await makeContext();
    const [a, b] = await Promise.allSettled([
      evalCtx.refreshContext(doc._key, { actor: { user_id: 'u-a' } }),
      evalCtx.refreshContext(doc._key, { actor: { user_id: 'u-b' } })
    ]);
    const outcomes = [a.status, b.status].sort();
    expect(outcomes).toEqual(['fulfilled', 'rejected']);
    const refused = a.status === 'rejected' ? a.reason : b.reason;
    expect(refused.code).toBe('CONTEXT_MODIFIED');
    expect(refused.status).toBe(409);
    const still = await evalCtx.getContext(doc._key);
    expect(still.version).toBe(doc.version + 1);
  });

  // Live 2026-11-25 (David's generate refusal): the context was created
  // BEFORE its group was granted the repo (empty snapshot frozen), the
  // grant landed, the preview showed the repo — and then a save with an
  // UNCHANGED membership list skipped the re-resolution, so the stale
  // empty snapshot survived while the edit banner promised a re-resolve.
  test("an update with UNCHANGED memberships STILL re-resolves — the banner's promise", async () => {
    const doc = await makeContext(); // group-a -> r-a, v1
    // The group's grants GREW after the create (the live case: the repo
    // grant landed ten seconds later): the same refs must now resolve the
    // union the CURRENT grants produce, not the create-time snapshot.
    keycloakAccess.groupRealmRoles.mockResolvedValueOnce([{ name: 'okf:t:r-a:read' }, { name: 'okf:t:r-b:read' }]);
    seedServing([servingRow('r-a'), servingRow('r-b')]);
    const updated = await evalCtx.updateContext(
      doc._key,
      { principal_refs: ['group-a'] }, // UNCHANGED
      { actor: { user_id: 'u-admin' } }
    );
    expect(updated.version).toBe(doc.version + 1);
    expect(updated.resolved.repos.map((r) => r.repo_id).sort()).toEqual(['r-a', 'r-b']);
  });

  test('a FENCED context resolving to zero repos carries a LOUD warning, not silence', async () => {
    // group-c's grant names r-c, but r-c is not serving: the resolution is
    // empty and NOT open — a run minted for it would be refused, and the
    // operator must learn that at COMPOSE time, not at generate time.
    seedServing([servingRow('r-a')]);
    const doc = await evalCtx.createContext(
      { name: 'empty carrier', principal_refs: ['group-c'] },
      { actor: { user_id: 'u-admin' } }
    );
    expect(doc.resolved.repos).toEqual([]);
    expect(doc.resolved.open_context).toBe(false);
    expect((doc.warnings || []).some((w) => /no repository/i.test(w))).toBe(true);
    // The OPEN context is exempt — it is the deployment's default posture.
    const open = await evalCtx.createContext(
      { name: 'open one', principal_refs: [] },
      { actor: { user_id: 'u-admin' } }
    );
    expect(open.resolved.open_context).toBe(true);
    expect((open.warnings || []).some((w) => /no repository/i.test(w))).toBe(false);
  });

  describe('#2342 — ONE superadmin-gate factory (the four authority-rule copies collapse)', () => {
    const controller = require('../src/host/composition').createEvaluationContextController();
    const superReq = { okfIsSuperAdmin: true, okfScopes: [] };
    const wildcardReq = { okfIsSuperAdmin: false, okfScopes: ['okf:*:*:admin'] };
    const scopedReq = { okfIsSuperAdmin: false, okfScopes: ['okf:t:r:admin'] };
    function mockRes() {
      return {
        statusCode: 0,
        body: null,
        status(c) {
          this.statusCode = c;
          return this;
        },
        json(b) {
          this.body = b;
          return this;
        }
      };
    }

    test('the middleware shape: both superadmin populations pass; a repo-scoped admin gets 403 with the per-surface message', () => {
      const gate = controller.requireSuperadminGate('requireSuperadmin', 'surface refusal text');
      const next = jest.fn();
      gate(superReq, mockRes(), next);
      gate(wildcardReq, mockRes(), next);
      expect(next).toHaveBeenCalledTimes(2);
      const res = mockRes();
      const n2 = jest.fn();
      gate(scopedReq, res, n2);
      expect(res.statusCode).toBe(403);
      expect(res.body).toEqual({ error: 'FORBIDDEN_SCOPE', message: 'surface refusal text' });
      expect(n2).not.toHaveBeenCalled();
    });

    test('the throw shape: the inline legs get the same rule with their own message', () => {
      expect(() => controller.requireSuperadminGate.throw(superReq, 'leg refusal')).not.toThrow();
      expect(() => controller.requireSuperadminGate.throw(wildcardReq, 'leg refusal')).not.toThrow();
      let caught = null;
      try {
        controller.requireSuperadminGate.throw(scopedReq, 'leg refusal text');
      } catch (e) {
        caught = e;
      }
      expect(caught).toMatchObject({ code: 'FORBIDDEN_SCOPE', status: 403, message: 'leg refusal text' });
    });

    test('the middleware keeps its route-stack name (the handler-name pins read it)', () => {
      expect(controller.requireSuperadminGate('requireSuperadmin', 'x').name).toBe('requireSuperadmin');
      expect(controller.requireSuperadminGate('requireSuperadminLedger', 'x').name).toBe('requireSuperadminLedger');
    });

    test('the four authority-rule sites are factory calls (no second copy of the rule)', () => {
      const fs2 = require('fs');
      const path2 = require('path');
      const evalSrc = fs2.readFileSync(
        path2.join(__dirname, '../src/host/http/controllers/evaluation-context-controller.js'),
        'utf8'
      );
      const repoSrc = fs2.readFileSync(
        path2.join(__dirname, '../src/host/http/controllers/repository-controller.js'),
        'utf8'
      );
      // the two middlewares are factory calls with per-surface messages
      // (whitespace-normalized: the calls are prettier-formatted multiline)
      const flat = (x) => x.replace(/\s+/g, ' ');
      expect(flat(evalSrc)).toContain("requireSuperadminGate( 'requireSuperadmin'");
      expect(flat(repoSrc)).toContain("requireSuperadminGate( 'requireSuperadminLedger'");
      // the two inline legs delegate the throw
      expect((repoSrc.match(/requireSuperadminGate\.throw\(/g) || []).length).toBe(2);
      // the rule itself lives ONCE — repository-controller no longer
      // references the predicate or declares a gate function
      expect((repoSrc.match(/isSuperadminCaller/g) || []).length).toBe(0);
      expect(repoSrc).not.toContain('function requireSuperadminLedger(req');
      expect(evalSrc).not.toContain('function requireSuperadmin(req');
    });
  });

  test('the manage routes carry the superadmin gate', () => {
    const router = require('../src/host/http/routers/okf-routes');
    const layers = router.stack
      .filter((l) => l.route)
      .map((l) => ({ path: l.route.path, methods: l.route.methods, handlers: l.route.stack.map((h) => h.name) }));
    const update = layers.find((l) => l.path === '/eval-contexts/:id/update');
    const remove = layers.find((l) => l.path === '/eval-contexts/:id' && l.methods.delete);
    expect(update).toBeTruthy();
    expect(remove).toBeTruthy();
    expect(update.handlers).toContain('requireSuperadmin');
    expect(remove.handlers).toContain('requireSuperadmin');
  });
});
