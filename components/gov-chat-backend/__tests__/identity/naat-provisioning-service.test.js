// The NAAT profile reconciliation service (GL#1238): full-diff reconcile
// (adds AND removals) over injected fake ports — idempotency, the 409 gate,
// the degraded queue, and the protected-group guarantees.
const service = require('../../src/host/identity/naat-provisioning-service');
const spec = require('../../config/naat-profile-dimensions.json');

function fakePorts({ realmGroups = [], existingApplied = null } = {}) {
  const calls = { added: [], removed: [], saved: [], lookupFailures: [] };
  const groupsById = new Map(realmGroups.map((g) => [g.name, g.id]));
  const current = new Set(realmGroups.map((g) => g.name));

  const groups = {
    async listUserGroups() {
      return [...current].map((name) => ({ id: groupsById.get(name) || `id-${name}`, name }));
    },
    async addToGroup(sub, groupId) {
      const name = [...groupsById.entries()].find(([, id]) => id === groupId)?.[0] || groupId.replace(/^id-/, '');
      calls.added.push(name);
      current.add(name);
      if (!groupsById.has(name)) groupsById.set(name, `id-${name}`);
    },
    async removeFromGroup(sub, groupId) {
      const name = [...groupsById.entries()].find(([, id]) => id === groupId)?.[0] || groupId.replace(/^id-/, '');
      calls.removed.push(name);
      current.delete(name);
    },
    async findGroupByName(name) {
      if (calls.lookupFailures.includes(name)) return null;
      return groupsById.has(name) ? { id: groupsById.get(name), name } : { id: `id-${name}`, name };
    }
  };

  let applied = existingApplied;
  const store = {
    async getApplied() {
      return applied;
    },
    async saveApplied(sub, state) {
      calls.saved.push(state);
      applied = state;
    }
  };

  return {
    calls,
    deps: {
      dimensionsSpec: spec,
      getDb: async () => ({}),
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
    },
    setPorts() {
      service.setAdapterFactories({ createGroups: () => groups, createStore: () => store });
    },
    applyState() {
      return applied;
    }
  };
}

const payload = (over = {}) => ({
  genieSub: 'user-123',
  iss: 'https://kc.example/realms/genie',
  profile: { sect: 'sunni' },
  profileVersion: 1,
  replicationId: 'rep-1',
  ...over
});

beforeEach(() => {
  service._retryQueue.splice(0, service._retryQueue.length);
});

afterEach(() => {
  service.setAdapterFactories({ createGroups: jest.fn(), createStore: jest.fn() });
});

describe('identity/naat-provisioning-service', () => {
  it('400s on a genieSub whose shape cannot be a document handle', async () => {
    const fx = fakePorts();
    fx.setPorts();
    for (const bad of ['a/b', '/root', 'trailing/', 'x'.repeat(200), '']) {
      await expect(service.reconcile(payload({ genieSub: bad }), fx.deps)).rejects.toMatchObject({
        name: 'ProfileValidationError'
      });
    }
    // The legal shapes still reconcile (UUID-ish, dotted).
    await expect(
      service.reconcile(payload({ genieSub: '8c1f2e60-9d3e-4c1a-b4e6-2f7a1d3c5b90' }), fx.deps)
    ).resolves.toBeTruthy();
    await expect(service.reconcile(payload({ genieSub: 'user.dot-1@example' }), fx.deps)).resolves.toBeTruthy();
  });

  it('serializes concurrent pushes for the SAME user: the sect switch wins, no double shelf', async () => {
    const fx = fakePorts();
    fx.setPorts();
    // v5 (sunni) and v6 (shia-twelver) fire together — the outbox replay
    // racing the degraded-queue drain. Serialized per genieSub, v6 runs
    // AFTER v5 saved, so v6's removals see v5's groups: exactly one sect
    // shelf survives, and the tracking says so too.
    const results = await Promise.all([
      service.reconcile(payload({ profileVersion: 5, profile: { sect: 'sunni' } }), fx.deps),
      service.reconcile(payload({ profileVersion: 6, profile: { sect: 'shia-twelver' } }), fx.deps)
    ]);
    expect(results.every((r) => r.applied)).toBeTruthy();
    const inForce = fx.applyState().appliedGroups;
    const hasSunni = inForce.some((g) => g.startsWith('naat-sect-sunni'));
    const hasTwelver = inForce.some((g) => g.startsWith('naat-sect-shia-twelver'));
    expect(hasSunni && hasTwelver).toBe(false); // never both shelves
  });

  it('a lost version CAS answers 409 with the REAL current version', async () => {
    const storeModule = require('../../src/adapters/arangodb/naat-profile-store');
    const conflictErr = new storeModule.VersionConflictError();
    // Gate read: v1 (the incoming v4 passes); the post-conflict re-read: v9
    // (what the winning writer saved) — the 409 must carry THAT.
    let reads = 0;
    const applied = { profileVersion: 9, appliedGroups: [], removedGroups: [] };
    const groups = {
      async listUserGroups() {
        return [];
      },
      async addToGroup() {},
      async removeFromGroup() {},
      async findGroupByName(name) {
        return { id: `id-${name}`, name };
      }
    };
    let saves = 0;
    service.setAdapterFactories({
      createGroups: () => groups,
      createStore: () => ({
        async getApplied() {
          reads += 1;
          return reads === 1 ? { profileVersion: 1, appliedGroups: [], removedGroups: [] } : applied;
        },
        async saveApplied() {
          saves += 1;
          throw conflictErr; // the concurrent writer always wins
        }
      })
    });
    await expect(
      service.reconcile(payload({ profileVersion: 4 }), { dimensionsSpec: spec, getDb: async () => ({}) })
    ).rejects.toMatchObject({
      name: 'StaleProfileVersionError',
      appliedVersion: 9
    });
    expect(saves).toBe(1);
  });

  it('caps the retry queue and drops the oldest entry when full', () => {
    const warn = jest.fn();
    const fill = service._retryQueue.length;
    for (let i = 0; i < 501 + fill; i++) {
      service.queueForRetry(
        { payload: { genieSub: `u${i}`, profileVersion: 1, profile: {} } },
        { logger: { warn, info: jest.fn(), error: jest.fn() } }
      );
    }
    expect(service._retryQueue.length).toBeLessThanOrEqual(500);
    expect(warn).toHaveBeenCalled();
    service._retryQueue.splice(0, service._retryQueue.length); // clean for other tests
  });

  it('adds the desired groups on a fresh user', async () => {
    const t = fakePorts();
    t.setPorts();
    const r = await service.reconcile(payload(), t.deps);
    expect(r.applied.added).toEqual(['naat-sect-sunni']);
    expect(r.applied.removed).toEqual([]);
    expect(t.calls.saved[0].appliedGroups).toEqual(['naat-sect-sunni']);
  });

  it('replays idempotently: same payload converges to an empty diff', async () => {
    const t = fakePorts();
    t.setPorts();
    await service.reconcile(payload(), t.deps);
    const callsAfterFirst = t.calls.added.length;
    const r = await service.reconcile(payload(), t.deps);
    expect(r.applied).toEqual({ added: [], removed: [] });
    expect(t.calls.added.length).toBe(callsAfterFirst);
  });

  it('FULL reconcile: a sect switch removes the old group and adds the new in one pass', async () => {
    const t = fakePorts();
    t.setPorts();
    await service.reconcile(payload(), t.deps);
    const r = await service.reconcile(
      payload({ profile: { sect: 'shia-twelver' }, profileVersion: 2, replicationId: 'rep-2' }),
      t.deps
    );
    expect(r.applied.added).toEqual(['naat-sect-shia-twelver']);
    expect(r.applied.removed).toEqual(['naat-sect-sunni']);
    expect(t.applyState().appliedGroups).toEqual(['naat-sect-shia-twelver']);
    expect(t.applyState().removedGroups).toEqual(['naat-sect-sunni']);
  });

  it('409 on a stale profileVersion; the caller re-reads and re-pushes', async () => {
    const t = fakePorts();
    t.setPorts();
    await service.reconcile(payload({ profileVersion: 5 }), t.deps);
    await expect(service.reconcile(payload({ profileVersion: 3 }), t.deps)).rejects.toMatchObject({
      status: 409,
      appliedVersion: 5
    });
  });

  it('never touches naat-base or naat-curation, even when the realm has them', async () => {
    const t = fakePorts({
      realmGroups: [
        { id: 'kb', name: 'naat-base' },
        { id: 'kc2', name: 'naat-curation' }
      ]
    });
    t.setPorts();
    const r = await service.reconcile(payload(), t.deps);
    expect(t.calls.added).toEqual(['naat-sect-sunni']);
    expect(t.calls.removed).toEqual([]);
    expect(r.applied.added).toEqual(['naat-sect-sunni']);
    expect(t.applyState().appliedGroups).toEqual(['naat-sect-sunni']);
    // ...and a sect switch never removes them either:
    await service.reconcile(payload({ profile: { sect: 'ibadi' }, profileVersion: 2 }), t.deps);
    expect(t.calls.removed).toEqual(['naat-sect-sunni']);
  });

  it('a missing realm group is skipped with a log, not created', async () => {
    const t = fakePorts();
    t.calls.lookupFailures.push('naat-sect-sunni');
    t.setPorts();
    const r = await service.reconcile(payload(), t.deps);
    expect(r.applied.added).toEqual([]);
    expect(t.deps.logger.warn).toHaveBeenCalledWith(expect.stringContaining('realm group missing'), expect.anything());
  });

  it('an unset profile (base-only user) is a no-op reconcile', async () => {
    const t = fakePorts();
    t.setPorts();
    const r = await service.reconcile(payload({ profile: {} }), t.deps);
    expect(r.applied).toEqual({ added: [], removed: [] });
  });

  it('validation: malformed envelope and bad version are 400s', async () => {
    const t = fakePorts();
    t.setPorts();
    await expect(service.reconcile(payload({ profile: 'sunni' }), t.deps)).rejects.toMatchObject({ status: 400 });
    await expect(service.reconcile(payload({ profileVersion: 0 }), t.deps)).rejects.toMatchObject({ status: 400 });
    await expect(service.reconcile(payload({ genieSub: '' }), t.deps)).rejects.toMatchObject({ status: 400 });
  });

  it('diagnostics: getApplied returns the applied groups + replication info', async () => {
    const t = fakePorts();
    t.setPorts();
    await service.reconcile(payload(), t.deps);
    const diag = await service.getApplied('user-123', t.deps);
    expect(diag.applied.groups).toEqual(['naat-sect-sunni']);
    expect(diag.applied.profileVersion).toBe(1);
    expect(diag.applied.replicationId).toBe('rep-1');
    expect(diag.applied.sectGated).toBe(true);
    // A fresh user (fresh ports — the fake store is per-instance state):
    const t2 = fakePorts();
    t2.setPorts();
    const none = await service.getApplied('nobody', t2.deps);
    expect(none.applied).toBeNull();
  });
});

describe('identity/naat-provisioning-service — degraded Keycloak', () => {
  const { KeycloakDegradedError } = require('../../src/adapters/keycloak/groups');

  it('propagates the typed degraded error (the router turns it into 202 + queue)', async () => {
    const groups = {
      listUserGroups: jest.fn().mockRejectedValue(new KeycloakDegradedError('kc down')),
      addToGroup: jest.fn(),
      removeFromGroup: jest.fn(),
      findGroupByName: jest.fn()
    };
    const store = { getApplied: jest.fn().mockResolvedValue(null), saveApplied: jest.fn() };
    service.setAdapterFactories({ createGroups: () => groups, createStore: () => store });
    await expect(service.reconcile(payload(), { dimensionsSpec: spec, getDb: async () => ({}) })).rejects.toMatchObject(
      { degraded: true }
    );
    expect(store.saveApplied).not.toHaveBeenCalled();
  });

  it('the retry queue converges a degraded replication on a later drain', async () => {
    const service2 = require('../../src/host/identity/naat-provisioning-service');
    let failing = true;
    const groups = {
      listUserGroups: jest.fn().mockImplementation(async () => {
        if (failing) throw new KeycloakDegradedError('kc down');
        return [];
      }),
      addToGroup: jest.fn(),
      removeFromGroup: jest.fn(),
      findGroupByName: jest.fn().mockResolvedValue({ id: 'id-x', name: 'naat-sect-sunni' })
    };
    const store = { getApplied: jest.fn().mockResolvedValue(null), saveApplied: jest.fn() };
    service2.setAdapterFactories({ createGroups: () => groups, createStore: () => store });
    service2.queueForRetry(
      { payload: payload() },
      { dimensionsSpec: spec, getDb: async () => ({}), logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }
    );
    failing = false;
    await service2.drainRetryQueue({ dimensionsSpec: spec, getDb: async () => ({}) });
    expect(groups.addToGroup).toHaveBeenCalled();
    expect(store.saveApplied).toHaveBeenCalled();
    expect(service2._retryQueue).toHaveLength(0);
  });
});
