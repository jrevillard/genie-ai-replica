'use strict';

// The CACHE and CONCURRENCY contract: cache hits and revalidation, TTL/epoch
// behaviour, erasure racing an in-flight provision, the post-UPSERT re-check,
// and the Keycloak reactivation gate. The base UPSERT/claims-mapping contract
// lives in the sibling suite __tests__/user-provisioning-service.test.js (a
// different, lighter harness). Add a case to the suite whose harness can
// express it; do not replay it in both.

require('../setup-env');

jest.mock('dotenv', () => ({ config: jest.fn() }));

jest.mock(
  '../../shared-lib',
  () => ({
    logger: {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn()
    },
    dbService: { getConnection: jest.fn() },
    erasureTombstoneKey: require('../../../shared/lib/erasure-tombstone').erasureTombstoneKey
  }),
  { virtual: true }
);

jest.mock('arangojs', () => ({
  aql: (strings, ...values) => ({ _aql: true, strings, values })
}));

// #1438: the reactivation gate consults Keycloak through this helper
const mockCheckUserStatusInKeycloak = jest.fn();
jest.mock('../../../shared/lib/keycloak-auth-service', () => ({
  checkUserStatusInKeycloak: (...args) => mockCheckUserStatusInKeycloak(...args)
}));

// #1443: cross-replica invalidation rides the existing Redis instance
jest.mock('ioredis', () => require('../mocks/ioredis'));

const AUTH = { token: 'test-token', issuer: 'https://keycloak' };

let userProvisioningService;
let mockDb;

function createMockCursor(results) {
  return {
    // Driver-faithful: arangojs resolves an exhausted cursor's next() with
    // undefined, not null
    next: jest.fn().mockResolvedValue(results.length > 0 ? results[0] : undefined),
    all: jest.fn().mockResolvedValue(results)
  };
}

beforeEach(() => {
  jest.clearAllMocks();

  const MockRedis = require('ioredis');
  MockRedis.instances.length = 0;

  mockDb = {
    query: jest.fn(),
    collection: jest.fn().mockReturnValue({ ensureIndex: jest.fn().mockResolvedValue({}) })
  };
  const { dbService } = require('../../shared-lib');
  // clearAllMocks leaves queued mockResolvedValueOnce entries in place — drop
  // them so a test that does not consume its queue cannot poison the next one.
  dbService.getConnection.mockReset();
  dbService.getConnection.mockResolvedValue(mockDb);

  jest.isolateModules(() => {
    userProvisioningService = require('../../src/host/identity/user-provisioning-service');
    // The composition root injects the connector factories in production;
    // the suite injects the real adapters here.
    userProvisioningService.setAdapterFactories({
      createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
      createUserDeletionStore: require('../../src/adapters/arangodb/user-deletion-store').createUserDeletionStore,
      createUserProvisioningStore: require('../../src/adapters/arangodb/user-provisioning-store')
        .createUserProvisioningStore
    });
  });
  userProvisioningService._reset();
});

afterEach(() => {
  userProvisioningService._reset();
});

describe('UserProvisioningService', () => {
  describe('initialize', () => {
    it("creates no schema at boot (the erased_key index is the migrate tier's)", async () => {
      // #2457: with a least-privilege credential, a boot-time ensureIndex is
      // refused at runtime (error 11). initialize() must not attempt DDL.
      const ensureIndex = jest.fn();
      mockDb.collection = jest.fn().mockReturnValue({ ensureIndex });
      await expect(userProvisioningService.initialize()).resolves.not.toThrow();
      expect(ensureIndex).not.toHaveBeenCalled();
    });

    it('should set initialized flag and log completion', async () => {
      await userProvisioningService.initialize();
      const { logger } = require('../../shared-lib');
      expect(logger.info).toHaveBeenCalledWith('[UserProvisioning] Schema initialization complete');
      // Second call returns early (skip re-init)
      await userProvisioningService.initialize();
      expect(logger.info).toHaveBeenCalledTimes(1);
    });
  });

  describe('provisionUser - cache', () => {
    it('should return cached user when cache is valid', async () => {
      const cachedUser = { _key: 'user-1', email: 'test@test.com', name: null, emailVerified: false, roles: [] };

      // Call 1: full provision chain (tombstone → legacy → deleted check → UPSERT).
      // Default: empty cursors — a second call that misses the cache fails
      // loudly instead of reading a garbage truthy lookup.
      mockDb.query
        .mockResolvedValue(createMockCursor([]))
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // legacy — miss
        .mockResolvedValueOnce(createMockCursor([])) // deleted check — miss
        .mockResolvedValueOnce(createMockCursor([{ new: cachedUser, old: null }])) // upsert
        .mockResolvedValueOnce(createMockCursor([])); // revalidation deleted-check → not deleted

      const token = { iss_sub: 'iss/sub-1', iss: 'https://keycloak', sub: 'sub-1', email: 'test@test.com' };
      const result1 = await userProvisioningService.provisionUser(token);
      expect(result1._key).toBe('user-1');

      // Second call revalidates the cached copy (one soft-delete read) and
      // serves it from cache — no UPSERT re-runs
      const callsBefore = mockDb.query.mock.calls.length;
      const result2 = await userProvisioningService.provisionUser(token);
      expect(result2).toBe(result1);
      expect(mockDb.query.mock.calls.length).toBe(callsBefore + 1); // one revalidation read, nothing more
    });
  });

  describe('provisionUser - cache revalidation', () => {
    const baseToken = {
      iss_sub: 'iss/sub-1',
      iss: 'https://keycloak',
      sub: 'sub-1',
      email: 'test@test.com',
      name: 'Old Name'
    };

    // Mock one full provision cycle: tombstone → legacy lookup → deleted check → upsert → re-check
    function mockProvisionCycle(name, roles = []) {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // legacy lookup
        .mockResolvedValueOnce(createMockCursor([])) // deleted check
        .mockResolvedValueOnce(
          createMockCursor([
            { new: { _key: 'user-1', email: 'test@test.com', name, emailVerified: false, roles }, old: null }
          ])
        ) // upsert — fresh INSERT
        .mockResolvedValueOnce(createMockCursor([])); // post-INSERT re-check — miss
    }

    it('should re-provision on a cache hit when Keycloak claims changed', async () => {
      mockProvisionCycle('Old Name');
      const result1 = await userProvisioningService.provisionUser(baseToken);
      expect(result1.name).toBe('Old Name');

      mockProvisionCycle('JIT Test');
      const result2 = await userProvisioningService.provisionUser({ ...baseToken, name: 'JIT Test' });
      expect(result2.name).toBe('JIT Test'); // only a full re-provision can produce the new name
    });

    it('should re-provision on a cache hit when the underlying document is soft-deleted', async () => {
      mockProvisionCycle('Old Name');
      const result1 = await userProvisioningService.provisionUser(baseToken);
      expect(result1.name).toBe('Old Name');

      const reactivated = {
        _key: 'user-1',
        email: 'test@test.com',
        name: 'Old Name',
        emailVerified: false,
        roles: [],
        deleted: false,
        active: true
      };
      let call = 0;
      mockDb.query.mockImplementation(async (query) => {
        call++;
        if (call === 1) {
          // The revalidation read must ignore GDPR-erased documents: they
          // carry deleted:true AND a nulled iss_sub, and re-provisioning one
          // would re-materialize the erasure
          expect(query.strings.join(' ')).toContain('iss_sub != null');
        }
        if (call === 1) {
          // Cache-hit revalidation: answers "deleted" only for a _key-based
          // lookup — an iss_sub-based lookup must miss (GDPR erasure nulls
          // iss_sub, so detection must not depend on it)
          return query.values[0] === 'user-1'
            ? createMockCursor([{ _key: 'user-1', deleted: true }])
            : createMockCursor([]);
        }
        if (call === 2) {
          return createMockCursor([]); // tombstone — miss
        }
        if (call === 3) {
          // The iss_sub read — the reactivation pick (#2679): one read
          // serves the gate AND names the write's target
          return createMockCursor([{ _key: 'user-1', iss_sub: 'iss/sub-1', deleted: true }]);
        }
        if (call === 4) {
          return createMockCursor([{ new: reactivated, old: { _key: 'user-1', deleted: true } }]); // UPDATE by _key
        }
        return createMockCursor([]); // post-write re-check (call 5)
      });
      mockCheckUserStatusInKeycloak.mockResolvedValue({ active: true, disabled: false });

      const result2 = await userProvisioningService.provisionUser(baseToken, AUTH);
      expect(result2.deleted).toBe(false);
      expect(result2.active).toBe(true);
    });

    it('should not re-provision when only the roles order differs', async () => {
      const tokenRoles = { ...baseToken, realm_access: { roles: ['user', 'offline_access'] } };
      mockProvisionCycle('Old Name', ['user', 'offline_access']);
      const result1 = await userProvisioningService.provisionUser(tokenRoles);
      expect(result1.roles).toEqual(['user', 'offline_access']);

      // Keycloak does not guarantee a stable role order between token mints
      const reordered = { ...baseToken, realm_access: { roles: ['offline_access', 'user'] } };
      mockDb.query.mockResolvedValue(createMockCursor([])); // revalidation deleted-check → not deleted
      mockDb.query.mockImplementation((q) => {
        console.error('Q:', (q.strings || ['?']).join(' ').replace(/\s+/g, ' ').slice(0, 70));
        return createMockCursor([]);
      });
      const callsBefore = mockDb.query.mock.calls.length;
      const result2 = await userProvisioningService.provisionUser(reordered);
      expect(result2).toBe(result1);
      expect(mockDb.query.mock.calls.length).toBe(callsBefore + 1);
    });

    it('should re-provision when the roles differ only by duplicated entries', async () => {
      const tokenRoles = { ...baseToken, realm_access: { roles: ['user', 'offline_access'] } };
      mockProvisionCycle('Old Name', ['user', 'offline_access']);
      const result1 = await userProvisioningService.provisionUser(tokenRoles);

      // ['user', 'user'] is not the same role set — a multiset compare would
      // serve the cached copy
      const duplicated = { ...baseToken, realm_access: { roles: ['user', 'user'] } };
      // A real UPSERT writes the token's own profile — the mocked result must
      // carry it, or the wrapper's profile gate would (correctly) re-provision
      mockProvisionCycle('Old Name', ['user', 'user']);
      const result2 = await userProvisioningService.provisionUser(duplicated);
      expect(result2).not.toBe(result1); // full re-provision ran
      expect(result2.roles).toEqual(['user', 'user']);
    });

    it('should serve the cached copy when the revalidation read outlives its deadline', async () => {
      mockProvisionCycle('Old Name');
      const result1 = await userProvisioningService.provisionUser(baseToken);

      // Never-resolving read: the revalidation deadline must fail open
      // instead of hanging the request
      mockDb.query.mockImplementation(() => new Promise(() => {}));
      jest.useFakeTimers();
      try {
        const pending = userProvisioningService.provisionUser(baseToken);
        await jest.advanceTimersByTimeAsync(3000); // REVALIDATION_TIMEOUT_MS
        const result2 = await pending;
        expect(result2).toBe(result1); // fail-open after the deadline, not a hang
      } finally {
        jest.useRealTimers();
      }
    });

    it('should not crash on a read that rejects after the deadline has already failed open', async () => {
      mockProvisionCycle('Old Name');
      const result1 = await userProvisioningService.provisionUser(baseToken);

      // Read stalls past the deadline, then errors: the abandoned chain must
      // be handled, or the process-level rejection handler takes the backend down
      mockDb.query.mockImplementation(
        () =>
          new Promise((resolve, reject) => {
            setTimeout(() => reject(new Error('socket reset')), 3500);
          })
      );
      jest.useFakeTimers();
      const unhandled = jest.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const pending = userProvisioningService.provisionUser(baseToken);
        await jest.advanceTimersByTimeAsync(3000); // deadline wins the race
        const result2 = await pending;
        expect(result2).toBe(result1);
        await jest.advanceTimersByTimeAsync(1000); // the abandoned read rejects here
        await jest.advanceTimersByTimeAsync(0); // drain the queue so the rejection propagates
        expect(unhandled).not.toHaveBeenCalled(); // the chain was handled, not leaked
      } finally {
        process.off('unhandledRejection', unhandled);
        jest.useRealTimers();
      }
    });

    it('should serve the cached copy when the connection acquisition itself hangs', async () => {
      mockProvisionCycle('Old Name');
      const result1 = await userProvisioningService.provisionUser(baseToken);

      const { dbService } = require('../../shared-lib');
      dbService.getConnection.mockImplementation(() => new Promise(() => {}));
      jest.useFakeTimers();
      try {
        const pending = userProvisioningService.provisionUser(baseToken);
        await jest.advanceTimersByTimeAsync(3000);
        const result2 = await pending;
        expect(result2).toBe(result1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should warn about revalidation failures at most once per TTL window', async () => {
      mockProvisionCycle('Old Name');
      await userProvisioningService.provisionUser(baseToken);

      mockDb.query.mockRejectedValue(new Error('arangosh down'));
      await userProvisioningService.provisionUser(baseToken);
      await userProvisioningService.provisionUser(baseToken);
      const { logger } = require('../../shared-lib');
      const revalWarns = logger.warn.mock.calls.filter((c) => String(c[0]).includes('revalidation failed'));
      expect(revalWarns).toHaveLength(1);
      // The once-per-TTL line must identify the affected account
      expect(revalWarns[0][0]).toContain('user document user-1');
    });

    it('should serve a valid cache hit with exactly one revalidation read (no UPSERT)', async () => {
      mockProvisionCycle('Old Name');
      const result1 = await userProvisioningService.provisionUser(baseToken);

      mockDb.query.mockResolvedValue(createMockCursor([])); // revalidation deleted-check → not deleted
      const callsBefore = mockDb.query.mock.calls.length;
      const result2 = await userProvisioningService.provisionUser(baseToken);
      expect(result2).toBe(result1); // same cached object — no re-provision
      expect(mockDb.query.mock.calls.length).toBe(callsBefore + 1); // one revalidation read, nothing more
    });

    it('should not re-provision on a cache hit when only non-profile claims differ', async () => {
      mockProvisionCycle('Old Name');
      const result1 = await userProvisioningService.provisionUser(baseToken);

      mockDb.query.mockResolvedValue(createMockCursor([])); // revalidation deleted-check → not deleted
      const callsBefore = mockDb.query.mock.calls.length;
      // jti changes on every token mint but is not a profile field the UPSERT updates
      const result2 = await userProvisioningService.provisionUser({ ...baseToken, jti: 'mint-2' });
      expect(result2).toBe(result1);
      expect(mockDb.query.mock.calls.length).toBe(callsBefore + 1);
    });

    it('should serve the cached copy when the soft-delete revalidation read fails', async () => {
      mockProvisionCycle('Old Name');
      const result1 = await userProvisioningService.provisionUser(baseToken);

      mockDb.query.mockRejectedValue(new Error('arangosh down'));
      const result2 = await userProvisioningService.provisionUser(baseToken);
      expect(result2).toBe(result1); // fail-open: TTL-bounded stale copy, no 500
    });

    it('should not serve a stale in-flight result to a request whose claims differ', async () => {
      const staleUser = { _key: 'user-1', email: 'test@test.com', name: 'Old Name', emailVerified: false, roles: [] };
      const freshUser = { _key: 'user-1', email: 'test@test.com', name: 'JIT Test', emailVerified: false, roles: [] };
      let resolveFirstLegacy;
      let calls = 0;

      mockDb.query.mockImplementation(async () => {
        calls++;
        if (calls === 2) {
          await new Promise((r) => {
            resolveFirstLegacy = r;
          }); // block A on its legacy lookup
          return createMockCursor([]);
        }
        if (calls === 4) return createMockCursor([{ new: staleUser, old: null }]); // A upsert
        if (calls === 5) return createMockCursor([]); // A post-INSERT re-check
        if (calls === 9) return createMockCursor([{ new: freshUser, old: null }]); // B upsert
        if (calls === 10) return createMockCursor([]); // B post-INSERT re-check
        return createMockCursor([]); // tombstone + legacy lookups + deleted checks
      });

      // Request A provisions with the OLD claims (holds the lock)
      const p1 = userProvisioningService.provisionUser(baseToken);
      await new Promise((r) => setImmediate(r));

      // Request B arrives with NEW claims while A is still in flight
      const p2 = userProvisioningService.provisionUser({ ...baseToken, name: 'JIT Test' });
      await new Promise((r) => setImmediate(r));

      resolveFirstLegacy();
      const r1 = await p1;
      const r2 = await p2;

      expect(r1.name).toBe('Old Name'); // A served its own result
      expect(r2.name).toBe('JIT Test'); // B re-provisioned, not served A's stale result
      expect(calls).toBe(10); // A: 5 queries, B: full re-provision (5 queries)
    });
  });

  describe('provisionUser - cache epoch', () => {
    it('must not cache a provision that spanned a cache eviction', async () => {
      const staleUser = { _key: 'user-stale', email: 'test@test.com', name: null, emailVerified: false, roles: [] };
      const freshUser = { _key: 'user-fresh', email: 'test@test.com', name: null, emailVerified: false, roles: [] };

      // The tombstone lookup's cursor triggers an eviction (as the GDPR erasure
      // would) WHILE the provision is between its queries.
      const tombstoneCursor = {
        next: jest.fn(async () => {
          userProvisioningService.invalidateCache('iss/sub-1');
          return undefined;
        })
      };
      mockDb.query
        .mockResolvedValueOnce(tombstoneCursor) // tombstone lookup — miss, evicts mid-flight
        .mockResolvedValueOnce(createMockCursor([])) // legacy — miss
        .mockResolvedValueOnce(createMockCursor([])) // deleted check — miss
        .mockResolvedValueOnce(createMockCursor([{ new: staleUser, old: null }])) // upsert — fresh INSERT
        .mockResolvedValueOnce(createMockCursor([])) // post-INSERT re-check — miss
        // The caller's re-provision (epoch moved while this provision ran):
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // legacy — miss
        .mockResolvedValueOnce(createMockCursor([])) // deleted check — miss
        .mockResolvedValueOnce(createMockCursor([{ new: freshUser, old: null }])) // upsert — fresh INSERT
        .mockResolvedValueOnce(createMockCursor([])); // post-INSERT re-check — miss

      const token = { iss_sub: 'iss/sub-1', iss: 'https://keycloak', sub: 'sub-1', email: 'test@test.com' };
      const result1 = await userProvisioningService.provisionUser(token);
      // The caller never receives the stale profile: the wrapper re-provisioned
      expect(result1._key).toBe('user-fresh');
      // Full provision ran twice (original + caller re-provision): 10 queries
      expect(mockDb.query).toHaveBeenCalledTimes(10);
    });
  });

  describe('provisionUser - erasure racing an in-flight provision', () => {
    it('must not serve the pre-erasure profile to the provision caller or a lock waiter', async () => {
      const preUser = {
        _key: 'user-pre',
        deleted: false,
        email: 'test@test.com',
        name: null,
        emailVerified: false,
        roles: []
      };
      const preOld = { _key: 'user-pre', deleted: false };
      const erasedDoc = { _key: 'user-erased', deleted: true, iss_sub: null, erased_key: 'digest' };
      const token = { iss_sub: 'iss/sub-1', iss: 'https://keycloak', sub: 'sub-1', email: 'test@test.com' };

      // Provision A blocks on its tombstone lookup while the erasure commits
      // (invalidateCache) right before its UPSERT resolves.
      let releaseA;
      const gate = new Promise((r) => {
        releaseA = r;
      });
      mockDb.query
        .mockResolvedValueOnce({ next: () => gate.then(() => undefined) }) // A: tombstone — blocked, then miss
        .mockResolvedValueOnce(createMockCursor([])) // A: legacy — miss
        .mockResolvedValueOnce(createMockCursor([])) // A: deleted check — miss
        .mockResolvedValueOnce({
          next: async () => {
            // The erasure commits mid-provision: cache evicted (epoch bumped)
            userProvisioningService.invalidateCache('iss/sub-1');
            return { new: preUser, old: preOld };
          }
        }) // A: upsert — returns the pre-erasure profile
        .mockResolvedValueOnce(createMockCursor([erasedDoc])) // A: own-path post-UPSERT re-check — erased
        .mockResolvedValueOnce(createMockCursor([erasedDoc])) // A: wrapper re-provision tombstone — erased
        .mockResolvedValueOnce(createMockCursor([erasedDoc])); // B: wrapper re-provision tombstone — erased

      const p1 = userProvisioningService.provisionUser(token);
      await new Promise((r) => setImmediate(r)); // let A hold the lock
      const p2 = userProvisioningService.provisionUser(token); // B: waits on the lock
      releaseA();

      const [r1, r2] = await Promise.all([p1, p2]);
      // Neither caller may receive the pre-erasure profile: both re-provision
      // against the post-erasure state and get the erased document.
      expect(r1._key).toBe('user-erased');
      expect(r1.deleted).toBe(true);
      expect(r2._key).toBe('user-erased');
      expect(r2.deleted).toBe(true);
    });
  });

  describe('provisionUser - post-UPSERT re-check on the UPDATE path', () => {
    it('must not return a racer-duplicate refreshed after the erasure committed', async () => {
      // Provision B's UPSERT matched a duplicate a racer inserted before the
      // erasure committed (result.old truthy — the UPDATE path). The re-check
      // must still catch the erasure, remove the refreshed duplicate and serve
      // the erased document.
      const dupDoc = { _key: 'user-dup', deleted: false, iss_sub: 'iss/sub-1', email: 'test@test.com' };
      const existingDoc = { _key: 'user-dup', deleted: false };
      const erasedDoc = { _key: 'user-erased', deleted: true, iss_sub: null, erased_key: 'digest' };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss (pre-commit)
        .mockResolvedValueOnce(createMockCursor([])) // legacy — miss
        .mockResolvedValueOnce(createMockCursor([])) // deleted check — miss
        .mockResolvedValueOnce(createMockCursor([{ new: dupDoc, old: existingDoc }])) // upsert — UPDATE
        .mockResolvedValueOnce(createMockCursor([erasedDoc])) // post-UPSERT re-check — erased
        .mockResolvedValueOnce({}); // REMOVE of the refreshed duplicate

      const token = { iss_sub: 'iss/sub-1', iss: 'https://keycloak', sub: 'sub-1', email: 'test@test.com' };
      const result = await userProvisioningService.provisionUser(token);

      expect(result._key).toBe('user-erased');
      expect(result.deleted).toBe(true);
      // The duplicate (not the tombstone document) was removed
      const removeCall = mockDb.query.mock.calls.find((c) => JSON.stringify(c[0].values || []).includes('user-dup'));
      expect(removeCall).toBeDefined();
    });

    it('must still serve the erased document when the duplicate removal loses a race', async () => {
      const dupDoc = { _key: 'user-dup', deleted: false, iss_sub: 'iss/sub-1', email: 'test@test.com' };
      const existingDoc = { _key: 'user-dup', deleted: false };
      const erasedDoc = { _key: 'user-erased', deleted: true, iss_sub: null, erased_key: 'digest' };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // legacy — miss
        .mockResolvedValueOnce(createMockCursor([])) // deleted check — miss
        .mockResolvedValueOnce(createMockCursor([{ new: dupDoc, old: existingDoc }])) // upsert — UPDATE
        .mockResolvedValueOnce(createMockCursor([erasedDoc])) // post-UPSERT re-check — erased
        .mockRejectedValue({ arangoError: true, message: 'document not found (1202)' }); // REMOVE lost the race

      const token = { iss_sub: 'iss/sub-1', iss: 'https://keycloak', sub: 'sub-1', email: 'test@test.com' };
      const result = await userProvisioningService.provisionUser(token);

      // The erasure wins either way — the caller is never 500-ed for it
      expect(result._key).toBe('user-erased');
      expect(result.deleted).toBe(true);
    });
  });

  describe('provisionUser - insert racing the erasure (#1440 mitigation)', () => {
    it('must remove a fresh INSERT whose subject was erased mid-provision', async () => {
      const freshDoc = { _key: 'user-resurrected', deleted: false, email: 'test@test.com' };
      const erasedDoc = { _key: 'user-erased', deleted: true, iss_sub: null, erased_key: 'digest' };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss (erasure not yet committed)
        .mockResolvedValueOnce(createMockCursor([])) // legacy — miss
        .mockResolvedValueOnce(createMockCursor([])) // deleted check — miss
        .mockResolvedValueOnce(createMockCursor([{ new: freshDoc, old: null }])) // upsert — fresh INSERT
        .mockResolvedValueOnce(createMockCursor([erasedDoc])) // post-INSERT tombstone re-check — erased
        .mockResolvedValueOnce({}); // REMOVE of the just-inserted document

      const token = { iss_sub: 'iss/sub-1', iss: 'https://keycloak', sub: 'sub-1', email: 'test@test.com' };
      const result = await userProvisioningService.provisionUser(token);

      // The resurrected document is gone and the erased document is served
      expect(result._key).toBe('user-erased');
      expect(result.deleted).toBe(true);
      const removeCall = mockDb.query.mock.calls.find((c) =>
        JSON.stringify(c[0].values || []).includes('user-resurrected')
      );
      expect(removeCall).toBeDefined();
    });
  });

  describe('provisionUser - in-flight lock', () => {
    it('should deduplicate concurrent provisioning calls', async () => {
      // Provision results always carry the full profile shape (newDoc sets
      // every field) — the in-flight result must satisfy profileMatches to
      // be served to the second caller
      const cachedUser = { _key: 'user-1', email: 'test@test.com', name: null, emailVerified: false, roles: [] };
      const queryCount = { count: 0 };
      let firstCallResolve;

      mockDb.query.mockImplementation(async (aqlObj) => {
        queryCount.count++;
        // Only block the first call (tombstone lookup) to keep the provision in-flight
        if (queryCount.count === 1) {
          await new Promise((r) => {
            firstCallResolve = r;
          });
        }
        // Route by query contract: tombstone miss, lookup misses, INSERT returns the user
        const q = aqlObj.strings.join('');
        if (q.includes('erased_key')) return createMockCursor([]); // tombstone — miss
        if (q.includes('INSERT')) return createMockCursor([{ new: cachedUser, old: null }]);
        return createMockCursor([]); // iss_sub read / legacy lookup — miss
      });

      const token = { iss_sub: 'iss/sub-1', iss: 'https://keycloak', sub: 'sub', email: 'test@test.com' };

      // Start first provision (blocks on first DB call)
      const p1 = userProvisioningService.provisionUser(token);

      // Yield to event loop so p1 starts and sets the lock
      await new Promise((r) => setImmediate(r));

      // Start second provision — should find the in-flight lock
      const p2 = userProvisioningService.provisionUser(token);

      // Release the first DB call
      firstCallResolve();

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1._key).toBe('user-1');
      expect(r2._key).toBe('user-1');
      // First call queries are shared — second call uses in-flight lock
      expect(queryCount.count).toBeLessThanOrEqual(5); // one full provision cycle + INSERT re-check
    }, 10000);
  });

  describe('provisionUser - error paths', () => {
    it('should throw when iss_sub is missing', async () => {
      await expect(userProvisioningService.provisionUser({ email: 'test@test.com' })).rejects.toThrow(
        'Missing iss_sub'
      );
    });

    it('should throw when UPSERT returns no result', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const token = { iss_sub: 'iss/sub-1', iss: 'iss', sub: 'sub', email: 'test@test.com' };
      await expect(userProvisioningService.provisionUser(token)).rejects.toThrow(
        'User provisioning returned no result'
      );
    });
  });

  describe('_doProvision - legacy user migration', () => {
    it('should migrate legacy user when email matches without iss_sub', async () => {
      const legacyUser = { _key: 'user-legacy', email: 'old@test.com', iss_sub: null, name: 'Legacy Name' };
      const newUser = {
        _key: 'user-new',
        email: 'old@test.com',
        iss_sub: 'iss/sub-1',
        name: 'New Name',
        emailVerified: false,
        roles: []
      };

      // Queries: tombstone lookup → iss_sub read → legacy lookup → migration UPDATE (RETURN NEW) → keyed UPDATE → re-check
      const migratedDoc = { ...legacyUser, iss_sub: 'iss/sub-1' };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone lookup
        .mockResolvedValueOnce(createMockCursor([])) // iss_sub read — miss (#2679)
        .mockResolvedValueOnce(createMockCursor([legacyUser])) // legacy email lookup
        .mockResolvedValueOnce(createMockCursor([migratedDoc])) // migration UPDATE … RETURN NEW
        .mockResolvedValueOnce(createMockCursor([{ new: newUser, old: legacyUser }])) // UPDATE by the migrated _key
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check — miss

      const token = {
        iss_sub: 'iss/sub-1',
        iss: 'https://keycloak',
        sub: 'sub-1',
        email: 'old@test.com',
        name: 'New Name'
      };
      const result = await userProvisioningService.provisionUser(token);
      expect(result._key).toBe('user-new');
      expect(mockDb.query).toHaveBeenCalledTimes(6); // tombstone + iss read + legacy + migration + keyed UPDATE + re-check
      // No bind in the migration UPDATE may be undefined — an undefined bind
      // is dropped by arangojs's aql tag and produces malformed AQL
      const migrationBinds = mockDb.query.mock.calls[3][0].values.flat();
      expect(migrationBinds.length).toBeGreaterThan(0);
      for (const bind of migrationBinds) {
        expect(bind).not.toBeUndefined();
      }
    });

    it('should not bind undefined in the migration UPDATE when neither the token nor the legacy document carries a name', async () => {
      // profile.name is null (no name, no preferred_username) and the legacy
      // document has no name field — the UPDATE must still bind null, because
      // an undefined bind is dropped by arangojs's aql tag and corrupts the AQL
      const legacyUser = { _key: 'user-legacy', email: 'old@test.com', iss_sub: null };
      const newUser = {
        _key: 'user-new',
        email: 'old@test.com',
        iss_sub: 'iss/sub-1',
        name: null,
        emailVerified: false,
        roles: []
      };

      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // iss_sub read — miss (#2679)
        .mockResolvedValueOnce(createMockCursor([legacyUser])) // legacy email lookup
        .mockResolvedValueOnce(createMockCursor([{ ...legacyUser, iss_sub: 'iss/sub-1' }])) // migration UPDATE … RETURN NEW
        .mockResolvedValueOnce(createMockCursor([{ new: newUser, old: legacyUser }])) // UPDATE by the migrated _key
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check — miss

      const token = { iss_sub: 'iss/sub-1', iss: 'https://keycloak', sub: 'sub-1', email: 'old@test.com' };
      await userProvisioningService.provisionUser(token);
      const migrationBinds = mockDb.query.mock.calls[2][0].values.flat();
      for (const bind of migrationBinds) {
        expect(bind).not.toBeUndefined();
      }
    });

    it('should skip legacy migration when no email', async () => {
      const newUser = { _key: 'user-1', email: null, name: null, emailVerified: false, roles: [] };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone lookup
        .mockResolvedValueOnce(createMockCursor([])) // deleted check
        .mockResolvedValueOnce(createMockCursor([{ new: newUser, old: null }])) // upsert — fresh INSERT
        .mockResolvedValueOnce(createMockCursor([])); // post-INSERT re-check — miss

      const token = {
        iss_sub: 'iss/sub-1',
        iss: 'https://keycloak',
        sub: 'sub-1'
      };
      const result = await userProvisioningService.provisionUser(token);
      expect(result._key).toBe('user-1');
      expect(mockDb.query).toHaveBeenCalledTimes(4); // tombstone + deleted check + upsert + INSERT re-check
    });

    it('should handle no legacy user found', async () => {
      const newUser = { _key: 'user-1', email: 'test@test.com', name: null, emailVerified: false, roles: [] };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone lookup
        .mockResolvedValueOnce(createMockCursor([])) // legacy lookup (no match)
        .mockResolvedValueOnce(createMockCursor([])) // deleted check
        .mockResolvedValueOnce(createMockCursor([{ new: newUser, old: null }])) // upsert — fresh INSERT
        .mockResolvedValueOnce(createMockCursor([])); // post-INSERT re-check — miss

      const token = {
        iss_sub: 'iss/sub-1',
        iss: 'https://keycloak',
        sub: 'sub-1',
        email: 'test@test.com'
      };
      const result = await userProvisioningService.provisionUser(token);
      expect(result._key).toBe('user-1');
    });
  });

  describe('_doProvision - erasure tombstone', () => {
    // The GDPR erasure (keycloak-proxy-service.deleteUser) nulls iss_sub, email,
    // name, sub and iss on the user document and writes erased_key = SHA256(iss_sub)
    // as a tombstone. Provisioning must recognize the erased subject through the
    // tombstone and never INSERT a fresh document from the still-valid token claims.
    const erasedDoc = {
      _key: 'user-erased',
      deleted: true,
      erasedAt: '2026-11-04T00:00:00.000Z',
      email: null,
      iss_sub: null,
      erased_key: 'hash-of-iss-sub'
    };

    const token = {
      iss_sub: 'iss/sub-1',
      iss: 'https://keycloak',
      sub: 'sub-1',
      email: 'test@test.com'
    };

    it('should not resurrect an erased user — return the erased document and skip the UPSERT', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([erasedDoc])); // tombstone lookup — match

      const result = await userProvisioningService.provisionUser(token);

      expect(result._key).toBe('user-erased');
      expect(result.deleted).toBe(true);
      // Tombstone lookup contract: match on erased_key bound to the SHA-256
      // digest of the token's iss_sub, on a document whose iss_sub was nulled.
      const tombstoneQuery = mockDb.query.mock.calls[0][0];
      expect(tombstoneQuery.strings.join('')).toContain('u.erased_key ==');
      expect(tombstoneQuery.strings.join('')).toContain('u.iss_sub == null');
      const expectedDigest = require('crypto').createHash('sha256').update('iss/sub-1').digest('hex');
      expect(tombstoneQuery.values[0]).toBe(expectedDigest);
      // Only the tombstone lookup ran — no legacy migration, no soft-delete check, no UPSERT
      expect(mockDb.query).toHaveBeenCalledTimes(1);
      const { logger } = require('../../shared-lib');
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('erased user'));
    });

    it('should serve the erased document from cache on the next request', async () => {
      mockDb.query.mockResolvedValueOnce(createMockCursor([erasedDoc])); // tombstone lookup — match

      await userProvisioningService.provisionUser(token);
      const callsBefore = mockDb.query.mock.calls.length;
      const result = await userProvisioningService.provisionUser(token);

      expect(result._key).toBe('user-erased');
      expect(result.deleted).toBe(true);
      expect(mockDb.query.mock.calls.length).toBe(callsBefore);
    });

    it('should provision normally when the tombstone lookup does not match', async () => {
      const newUser = {
        _key: 'user-1',
        email: 'test@test.com',
        deleted: false,
        name: null,
        emailVerified: false,
        roles: []
      };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone lookup — miss
        .mockResolvedValueOnce(createMockCursor([])) // legacy lookup
        .mockResolvedValueOnce(createMockCursor([])) // deleted check
        .mockResolvedValueOnce(createMockCursor([{ new: newUser, old: null }])) // upsert — fresh INSERT
        .mockResolvedValueOnce(createMockCursor([])); // post-INSERT re-check — miss

      const result = await userProvisioningService.provisionUser(token);

      expect(result._key).toBe('user-1');
      expect(result.deleted).toBe(false);
    });
  });

  describe('_doProvision - soft-deleted user reactivation', () => {
    it('should reactivate soft-deleted user', async () => {
      const deletedUser = { _key: 'user-del', deleted: true, deletedAt: '2026-01-01' };
      const reactivatedUser = {
        _key: 'user-del',
        deleted: false,
        deletedAt: null,
        name: null,
        emailVerified: false,
        roles: [],
        email: 'test@test.com'
      };

      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone lookup
        .mockResolvedValueOnce(createMockCursor([deletedUser])) // iss_sub read → reactivation pick (#2679)
        .mockResolvedValueOnce(createMockCursor([{ new: reactivatedUser, old: deletedUser }])) // UPDATE by _key
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check — miss
      mockCheckUserStatusInKeycloak.mockResolvedValue({ active: true, disabled: false });

      const token = {
        iss_sub: 'iss/sub-1',
        iss: 'https://keycloak',
        sub: 'sub-1',
        email: 'test@test.com'
      };
      const result = await userProvisioningService.provisionUser(token, AUTH);
      expect(result.deleted).toBe(false);
      // The one reactivation line rides the committed write (the
      // end-of-run classification), never the gate.
      const { logger } = require('../../shared-lib');
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('User re-activated'));
    });

    it('does not log the reactivation when the write fails after the gate', async () => {
      // The gate-time log over-claimed: a write that fails below the gate
      // (any non-1210/1202 error) fails the sign-in while the audit trail
      // already said the user was re-activated. The line must appear only
      // when the write's result stands.
      const deletedUser = { _key: 'user-del', deleted: true, deletedAt: '2026-01-01' };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone lookup
        .mockResolvedValueOnce(createMockCursor([deletedUser])) // iss_sub read → reactivation pick
        .mockRejectedValueOnce(new Error('connection refused')); // the UPDATE fails — not 1210/1202
      mockCheckUserStatusInKeycloak.mockResolvedValue({ active: true, disabled: false });

      const token = {
        iss_sub: 'iss/sub-1',
        iss: 'https://keycloak',
        sub: 'sub-1',
        email: 'test@test.com'
      };
      const { logger } = require('../../shared-lib');
      await expect(userProvisioningService.provisionUser(token, AUTH)).rejects.toThrow('connection refused');
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('User re-activated'));
    });

    it('logs "User provisioned", not "re-activated", when the recovery INSERTs a fresh document', async () => {
      // The first read named a soft-deleted document, but the write raced a
      // removal (1202) and the recovery re-read found nothing: the retry
      // INSERTs a document that was never restored — a created identity, not
      // a reactivation. The audit line must say what the write did.
      const deletedUser = { _key: 'user-del', deleted: true, deletedAt: '2026-01-01' };
      const freshUser = { _key: 'user-new', deleted: false, email: 'test@test.com' };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone lookup
        .mockResolvedValueOnce(createMockCursor([deletedUser])) // iss_sub read → reactivation pick
        .mockRejectedValueOnce(Object.assign(new Error('document not found'), { errorNum: 1202 })) // UPDATE races a removal
        .mockResolvedValueOnce(createMockCursor([])) // recovery re-read — the document is gone
        .mockResolvedValueOnce(createMockCursor([{ new: freshUser, old: null }])) // the retry INSERTs fresh
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check — miss
      mockCheckUserStatusInKeycloak.mockResolvedValue({ active: true, disabled: false });

      const token = {
        iss_sub: 'iss/sub-1',
        iss: 'https://keycloak',
        sub: 'sub-1',
        email: 'test@test.com'
      };
      const { logger } = require('../../shared-lib');
      const result = await userProvisioningService.provisionUser(token, AUTH);
      expect(result._key).toBe('user-new');
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('User provisioned'));
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('User re-activated'));
    });
  });

  describe('_doProvision - logging branches', () => {
    it('should log "User provisioned" for new user (no old doc)', async () => {
      const newUser = { _key: 'user-1', email: 'test@test.com', name: null, emailVerified: false, roles: [] };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone lookup
        .mockResolvedValueOnce(createMockCursor([])) // legacy lookup
        .mockResolvedValueOnce(createMockCursor([])) // deleted check
        .mockResolvedValueOnce(createMockCursor([{ new: newUser, old: null }])) // upsert — fresh INSERT
        .mockResolvedValueOnce(createMockCursor([])); // post-INSERT re-check — miss

      const token = {
        iss_sub: 'iss/sub-1',
        iss: 'https://keycloak',
        sub: 'sub-1',
        email: 'test@test.com'
      };
      await userProvisioningService.provisionUser(token);
      const { logger } = require('../../shared-lib');
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('User provisioned'));
    });

    it('should log "User profile updated" for existing user', async () => {
      const oldUser = { _key: 'user-1', email: 'test@test.com', name: null, emailVerified: false, roles: [] };
      const updatedUser = { _key: 'user-1', email: 'test@test.com', name: null, emailVerified: false, roles: [] };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone lookup
        .mockResolvedValueOnce(createMockCursor([])) // legacy lookup
        .mockResolvedValueOnce(createMockCursor([])) // deleted check
        .mockResolvedValueOnce(createMockCursor([{ new: updatedUser, old: oldUser }])) // upsert — UPDATE
        .mockResolvedValueOnce(createMockCursor([])); // post-UPSERT re-check — miss

      const token = {
        iss_sub: 'iss/sub-1',
        iss: 'https://keycloak',
        sub: 'sub-1',
        email: 'test@test.com'
      };
      await userProvisioningService.provisionUser(token);
      const { logger } = require('../../shared-lib');
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('User profile updated'));
    });
  });

  describe('markUserAsDeleted', () => {
    it('must broadcast the invalidation only after the UPDATE committed', async () => {
      // A broadcast sent before the UPDATE commits lets another replica
      // evict, re-provision (its deleted-check still misses) and re-cache
      // the still-active profile — so at the instant the UPDATE result is
      // handed back, no publish may have run yet
      let publishedAtCommit = false;
      const MockRedis = require('ioredis');
      mockDb.query.mockImplementation(async () => ({
        next: jest.fn(async () => {
          MockRedis.instances.forEach((i) => {
            if (i.publish.mock.calls.length > 0) publishedAtCommit = true;
          });
          return { _key: 'user-1', deleted: true };
        })
      }));

      await userProvisioningService.markUserAsDeleted('iss/sub-1');

      expect(publishedAtCommit).toBe(false);
      // The broadcast itself still happens — after the commit
      const publisher = MockRedis.instances.find((i) => i.publish.mock.calls.length > 0);
      expect(publisher).toBeDefined();
      expect(publisher.publish).toHaveBeenCalledWith('user-provisioning:invalidate', expect.any(String));
    });

    it('should mark user as deleted and log', async () => {
      const deletedUser = { _key: 'user-1', deleted: true };
      mockDb.query.mockResolvedValue(createMockCursor([deletedUser]));
      await userProvisioningService.markUserAsDeleted('iss/sub-1');
      const { logger } = require('../../shared-lib');
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('marked as deleted'));
    });

    it('should warn when user not found for deletion', async () => {
      mockDb.query.mockResolvedValue(createMockCursor([]));
      await userProvisioningService.markUserAsDeleted('iss/sub-unknown');
      const { logger } = require('../../shared-lib');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('not found for deletion'));
    });
  });

  describe('provisionUser - Keycloak-gated reactivation (#1438)', () => {
    const deletedUser = { _key: 'user-del', deleted: true, deletedAt: '2026-01-01' };
    const reactivatedUser = {
      _key: 'user-del',
      deleted: false,
      deletedAt: null,
      name: null,
      emailVerified: false,
      roles: [],
      email: 'test@test.com'
    };
    const token = {
      iss_sub: 'iss/sub-1',
      iss: 'https://keycloak',
      sub: 'sub-1',
      email: 'test@test.com'
    };

    // The iss_sub read answers "reactivation"; the remaining queries are misses
    function mockReactivationQueries() {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone lookup
        .mockResolvedValueOnce(createMockCursor([deletedUser])) // iss_sub read → reactivation pick (#2679)
        .mockResolvedValueOnce(createMockCursor([{ new: reactivatedUser, old: deletedUser }])) // UPDATE by _key
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check — miss
    }

    it('should reactivate when Keycloak reports the account enabled', async () => {
      mockReactivationQueries();
      mockCheckUserStatusInKeycloak.mockResolvedValue({ active: true, disabled: false });

      const result = await userProvisioningService.provisionUser(token, AUTH);
      expect(result.deleted).toBe(false);
      expect(mockCheckUserStatusInKeycloak).toHaveBeenCalledWith(AUTH.token, AUTH.issuer);
    });

    it('should refuse reactivation when Keycloak reports the account disabled', async () => {
      mockReactivationQueries();
      mockCheckUserStatusInKeycloak.mockResolvedValue({ active: false, disabled: true });

      const queriesBefore = mockDb.query.mock.calls.length;
      const result = await userProvisioningService.provisionUser(token, AUTH);

      // The UPDATE must NOT run — the disable is not silently undone
      expect(mockDb.query.mock.calls.length).toBe(queriesBefore + 2); // tombstone + iss_sub read only
      expect(result.deleted).toBe(true);

      // The refusal is cached like the tombstone's: within the TTL the next
      // request is refused without re-consulting Keycloak or the database
      const cached = await userProvisioningService.provisionUser(token, AUTH);
      expect(cached.deleted).toBe(true);
      expect(mockCheckUserStatusInKeycloak).toHaveBeenCalledTimes(1);
    });

    it('should refuse reactivation when the Keycloak status check fails (fail-closed)', async () => {
      mockReactivationQueries();
      mockCheckUserStatusInKeycloak.mockResolvedValue(null);

      const result = await userProvisioningService.provisionUser(token, AUTH);
      expect(result.deleted).toBe(true);
    });

    it('must not cache the refusal of an inconclusive Keycloak check (re-ask next request)', async () => {
      // A transient Keycloak failure must not poison the cache for the TTL:
      // once Keycloak recovers the account IS reactivated on the next
      // request, without waiting out the 60 s
      mockReactivationQueries();
      mockCheckUserStatusInKeycloak.mockResolvedValueOnce(null);

      await userProvisioningService.provisionUser(token, AUTH);

      // Next request: Keycloak answers — the reactivation must run the full
      // chain (the refusal was NOT cached) and the UPSERT proceeds.
      // mockReset between the phases: a Once queue survives clearAllMocks,
      // so a leftover answer would leak into the next test's gate.
      mockDb.query.mockReset();
      mockReactivationQueries();
      mockCheckUserStatusInKeycloak.mockReset();
      mockCheckUserStatusInKeycloak.mockResolvedValue({ active: true, disabled: false });
      const result = await userProvisioningService.provisionUser(token, AUTH);
      expect(result.deleted).toBe(false);
      expect(mockCheckUserStatusInKeycloak).toHaveBeenCalledTimes(1);
    });

    it('should refuse reactivation when no auth context is supplied (fail-closed)', async () => {
      mockReactivationQueries();

      const result = await userProvisioningService.provisionUser(token);
      expect(result.deleted).toBe(true);
      expect(mockCheckUserStatusInKeycloak).not.toHaveBeenCalled();
    });

    it('must gate the legacy-migration path too (a soft-deleted legacy doc is a reactivation)', async () => {
      // A pre-iss_sub document that was soft-deleted out-of-band must not be
      // migrated (reactivated) without Keycloak's confirmation either
      const legacyDeleted = { _key: 'legacy-del', iss_sub: null, deleted: true, email: 'test@test.com' };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([legacyDeleted])); // legacy lookup — matches
      mockCheckUserStatusInKeycloak.mockResolvedValue({ active: false, disabled: true });

      const result = await userProvisioningService.provisionUser(token, AUTH);
      expect(result.deleted).toBe(true);
      // No migration UPDATE, no deleted-check, no UPSERT
      expect(mockDb.query.mock.calls.length).toBe(2);
    });

    it('should migrate a soft-deleted legacy user when Keycloak confirms enabled', async () => {
      const legacyDeleted = { _key: 'legacy-del', iss_sub: null, deleted: true, email: 'test@test.com' };
      const migrated = {
        _key: 'legacy-del',
        iss_sub: 'iss/sub-1',
        deleted: false,
        deletedAt: null,
        name: null,
        emailVerified: false,
        roles: [],
        email: 'test@test.com'
      };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // iss_sub read — miss (#2679)
        .mockResolvedValueOnce(createMockCursor([legacyDeleted])) // legacy lookup — matches
        .mockResolvedValueOnce(createMockCursor([migrated])) // migration UPDATE … RETURN NEW
        .mockResolvedValueOnce(createMockCursor([{ new: migrated, old: legacyDeleted }])) // UPDATE by the migrated _key
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check
      mockCheckUserStatusInKeycloak.mockResolvedValue({ active: true, disabled: false });

      const result = await userProvisioningService.provisionUser(token, AUTH);
      expect(result.deleted).toBe(false);
      expect(mockCheckUserStatusInKeycloak).toHaveBeenCalledWith(AUTH.token, AUTH.issuer);
    });

    it('should not consult Keycloak on the non-reactivation path', async () => {
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone lookup
        .mockResolvedValueOnce(createMockCursor([])) // legacy lookup
        .mockResolvedValueOnce(createMockCursor([])) // deleted check — miss (no reactivation)
        .mockResolvedValueOnce(
          createMockCursor([
            {
              new: { _key: 'u', deleted: false, name: null, emailVerified: false, roles: [], email: 'test@test.com' },
              old: null
            }
          ])
        ) // upsert
        .mockResolvedValueOnce(createMockCursor([])); // post-UPSERT re-check

      await userProvisioningService.provisionUser(token, AUTH);
      expect(mockCheckUserStatusInKeycloak).not.toHaveBeenCalled();
    });
  });

  describe('cross-replica cache invalidation (#1443)', () => {
    const MockRedis = require('ioredis');
    const token = {
      iss_sub: 'iss/sub-1',
      iss: 'https://keycloak',
      sub: 'sub-1',
      email: 'test@test.com'
    };

    it('should broadcast an invalidation to the Redis channel', async () => {
      userProvisioningService.invalidateCache('iss/sub-1');
      const publisher = MockRedis.instances.find((i) => i.publish.mock.calls.length > 0);
      expect(publisher).toBeDefined();
      const [channel, payload] = publisher.publish.mock.calls[0];
      expect(channel).toBe('user-provisioning:invalidate');
      // The envelope carries the origin so the publisher's own subscriber
      // can drop the loopback delivery (its local eviction already ran)
      const envelope = JSON.parse(payload);
      expect(envelope.issSub).toBe('iss/sub-1');
      expect(typeof envelope.origin).toBe('string');
    });

    it('should not throw when the publish fails', async () => {
      userProvisioningService.invalidateCache('iss/sub-1'); // creates the publisher
      const publisher = MockRedis.instances.find((i) => i.publish.mock.calls.length > 0);
      publisher.publish.mockRejectedValue(new Error('redis down'));

      expect(() => userProvisioningService.invalidateCache('iss/sub-2')).not.toThrow();
      // Drain the microtask queue so the fire-and-forget rejection lands
      await new Promise((r) => setImmediate(r));
      const { logger } = require('../../shared-lib');
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Invalidation publish failed'),
        expect.any(Object)
      );
    });

    it('should subscribe to the invalidation channel at initialization', async () => {
      await userProvisioningService.initialize();
      const subscriber = MockRedis.instances.find((i) => i.subscribe.mock.calls.length > 0);
      expect(subscriber).toBeDefined();
      expect(subscriber.subscribe).toHaveBeenCalledWith('user-provisioning:invalidate');
    });

    it('should evict the local cache when a remote invalidation arrives', async () => {
      await userProvisioningService.initialize();
      const subscriber = MockRedis.instances.find((i) => i.subscribe.mock.calls.length > 0);
      const handler = subscriber.on.mock.calls.find((c) => c[0] === 'message')[1];

      // Warm the cache with one full provision
      const cachedUser = { _key: 'user-1', email: 'test@test.com', name: null, emailVerified: false, roles: [] };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone
        .mockResolvedValueOnce(createMockCursor([])) // legacy
        .mockResolvedValueOnce(createMockCursor([])) // deleted check
        .mockResolvedValueOnce(createMockCursor([{ new: cachedUser, old: null }])) // upsert
        .mockResolvedValueOnce(createMockCursor([])); // post-INSERT re-check
      await userProvisioningService.provisionUser(token);

      // Remote replica erased/marked the user: it broadcasts, we receive
      handler('user-provisioning:invalidate', JSON.stringify({ origin: 'other-replica', issSub: 'iss/sub-1' }));

      // The next provision must NOT be served from the cache — it re-runs
      // the full chain (5 queries again)
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([]))
        .mockResolvedValueOnce(createMockCursor([]))
        .mockResolvedValueOnce(createMockCursor([]))
        .mockResolvedValueOnce(createMockCursor([{ new: { ...cachedUser, deleted: true }, old: null }]))
        .mockResolvedValueOnce(createMockCursor([]));
      const result = await userProvisioningService.provisionUser(token);
      expect(result.deleted).toBe(true); // fresh provision, not the warm cached copy
    });

    it('must not re-broadcast a received invalidation', async () => {
      await userProvisioningService.initialize();
      const subscriber = MockRedis.instances.find((i) => i.subscribe.mock.calls.length > 0);
      const handler = subscriber.on.mock.calls.find((c) => c[0] === 'message')[1];

      handler('user-provisioning:invalidate', JSON.stringify({ origin: 'other-replica', issSub: 'iss/sub-1' }));
      const publisher = MockRedis.instances.find((i) => i.publish.mock.calls.length > 0);
      expect(publisher).toBeUndefined();
    });

    it('must ignore its own loopback delivery (no double eviction)', async () => {
      await userProvisioningService.initialize();
      const subscriber = MockRedis.instances.find((i) => i.subscribe.mock.calls.length > 0);
      const handler = subscriber.on.mock.calls.find((c) => c[0] === 'message')[1];
      userProvisioningService.invalidateCache('iss/warm-1'); // creates the publisher
      const publisher = MockRedis.instances.find((i) => i.publish.mock.calls.length > 0);
      const ownOrigin = JSON.parse(publisher.publish.mock.calls[0][1]).origin;

      // Warm the cache with one full provision
      const cachedUser = { _key: 'user-1', email: 'test@test.com', name: null, emailVerified: false, roles: [] };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone
        .mockResolvedValueOnce(createMockCursor([])) // legacy
        .mockResolvedValueOnce(createMockCursor([])) // deleted check
        .mockResolvedValueOnce(createMockCursor([{ new: cachedUser, old: null }])) // upsert
        .mockResolvedValueOnce(createMockCursor([])); // post-INSERT re-check
      const token = { iss_sub: 'iss/sub-1', iss: 'https://keycloak', sub: 'sub-1', email: 'test@test.com' };
      await userProvisioningService.provisionUser(token);

      // The publisher's own subscriber receives the same message — it must
      // be dropped, or the local eviction runs twice (extra epoch bump)
      handler('user-provisioning:invalidate', JSON.stringify({ origin: ownOrigin, issSub: 'iss/sub-1' }));

      // The cache is still warm: the next provision costs one revalidation read only
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const before = mockDb.query.mock.calls.length;
      await userProvisioningService.provisionUser(token);
      expect(mockDb.query.mock.calls.length).toBe(before + 1);
    });

    it('must ignore a malformed payload without crashing or evicting', async () => {
      await userProvisioningService.initialize();
      const subscriber = MockRedis.instances.find((i) => i.subscribe.mock.calls.length > 0);
      const handler = subscriber.on.mock.calls.find((c) => c[0] === 'message')[1];

      expect(() => handler('user-provisioning:invalidate', 'not-json')).not.toThrow();

      // Warm the cache with one full provision
      const cachedUser = { _key: 'user-1', email: 'test@test.com', name: null, emailVerified: false, roles: [] };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone
        .mockResolvedValueOnce(createMockCursor([])) // legacy
        .mockResolvedValueOnce(createMockCursor([])) // deleted check
        .mockResolvedValueOnce(createMockCursor([{ new: cachedUser, old: null }])) // upsert
        .mockResolvedValueOnce(createMockCursor([])); // post-INSERT re-check
      const token = { iss_sub: 'iss/sub-1', iss: 'https://keycloak', sub: 'sub-1', email: 'test@test.com' };
      await userProvisioningService.provisionUser(token);

      // A truthy NON-STRING issSub is malformed too: evicting nothing while
      // still bumping the global cache epoch would discard unrelated
      // in-flight provisions — it must be dropped untouched
      expect(() => handler('user-provisioning:invalidate', JSON.stringify({ origin: 'x', issSub: 123 }))).not.toThrow();

      // The cache is still warm: the next provision costs one revalidation read
      mockDb.query.mockResolvedValue(createMockCursor([]));
      const before = mockDb.query.mock.calls.length;
      await userProvisioningService.provisionUser(token);
      expect(mockDb.query.mock.calls.length).toBe(before + 1);
    });

    it('must not discard in-flight provisions on a malformed message', async () => {
      // A malformed envelope (truthy non-string issSub) must not bump the
      // epoch: a provision in flight when it arrives would be discarded and
      // re-run its whole query chain for nothing
      await userProvisioningService.initialize();
      const subscriber = MockRedis.instances.find((i) => i.subscribe.mock.calls.length > 0);
      const handler = subscriber.on.mock.calls.find((c) => c[0] === 'message')[1];

      const user = { _key: 'user-ok', email: 'test@test.com', name: null, emailVerified: false, roles: [] };
      const tombstoneCursor = {
        next: jest.fn(async () => {
          handler('user-provisioning:invalidate', JSON.stringify({ origin: 'x', issSub: 123 }));
          return undefined;
        })
      };
      mockDb.query
        .mockResolvedValueOnce(tombstoneCursor) // tombstone — malformed message mid-flight
        .mockResolvedValueOnce(createMockCursor([])) // legacy
        .mockResolvedValueOnce(createMockCursor([])) // deleted check
        .mockResolvedValueOnce(createMockCursor([{ new: user, old: null }])) // upsert
        .mockResolvedValueOnce(createMockCursor([])); // post-INSERT re-check

      const token = { iss_sub: 'iss/sub-1', iss: 'https://keycloak', sub: 'sub-1', email: 'test@test.com' };
      const result = await userProvisioningService.provisionUser(token);
      // The provision's own result is served — it was NOT discarded as stale
      expect(result._key).toBe('user-ok');
    });

    it('must not cache a provision that spanned a remote invalidation', async () => {
      await userProvisioningService.initialize();
      const subscriber = MockRedis.instances.find((i) => i.subscribe.mock.calls.length > 0);
      const handler = subscriber.on.mock.calls.find((c) => c[0] === 'message')[1];

      const staleUser = { _key: 'user-stale', email: 'test@test.com', name: null, emailVerified: false, roles: [] };
      const freshUser = { _key: 'user-fresh', email: 'test@test.com', name: null, emailVerified: false, roles: [] };

      // The tombstone lookup's cursor triggers a REMOTE invalidation (as an
      // erasure committing on another replica would) while the provision is
      // between its queries — the epoch bump must discard this provision's
      // own result, or the pre-erasure profile gets cached for the TTL.
      const tombstoneCursor = {
        next: jest.fn(async () => {
          handler('user-provisioning:invalidate', JSON.stringify({ origin: 'other-replica', issSub: 'iss/sub-1' }));
          return undefined;
        })
      };
      mockDb.query
        .mockResolvedValueOnce(tombstoneCursor) // tombstone lookup — miss, remote eviction mid-flight
        .mockResolvedValueOnce(createMockCursor([])) // legacy — miss
        .mockResolvedValueOnce(createMockCursor([])) // deleted check — miss
        .mockResolvedValueOnce(createMockCursor([{ new: staleUser, old: null }])) // upsert — fresh INSERT
        .mockResolvedValueOnce(createMockCursor([])) // post-INSERT re-check — miss
        // The caller's re-provision (epoch moved while this provision ran):
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // legacy — miss
        .mockResolvedValueOnce(createMockCursor([])) // deleted check — miss
        .mockResolvedValueOnce(createMockCursor([{ new: freshUser, old: null }])) // upsert — fresh INSERT
        .mockResolvedValueOnce(createMockCursor([])); // post-INSERT re-check — miss

      const token = { iss_sub: 'iss/sub-1', iss: 'https://keycloak', sub: 'sub-1', email: 'test@test.com' };
      const result = await userProvisioningService.provisionUser(token);
      // The post-remote-eviction re-provision's result is served — the
      // discarded provision must not win
      expect(result._key).toBe('user-fresh');
    });

    it('should not crash initialization when the subscriber cannot be created', async () => {
      jest.isolateModules(() => {
        userProvisioningService = require('../../src/host/identity/user-provisioning-service');
        userProvisioningService.setAdapterFactories({
          createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
          createUserDeletionStore: require('../../src/adapters/arangodb/user-deletion-store').createUserDeletionStore,
          createUserProvisioningStore: require('../../src/adapters/arangodb/user-provisioning-store')
            .createUserProvisioningStore
        });
      });
      userProvisioningService._reset();
      const MockRedisBroken = require('ioredis');
      MockRedisBroken.mockImplementationOnce(() => {
        throw new Error('redis connection refused');
      });
      await expect(userProvisioningService.initialize()).resolves.not.toThrow();
    });
  });

  describe('provisionUser - the write names its target (#2659, #2679)', () => {
    const token = { iss_sub: 'iss/sub-1', iss: 'https://keycloak', sub: 'sub-1', email: 'test@test.com' };
    const provisionedUser = { _key: 'user-1', iss_sub: 'iss/sub-1', email: 'test@test.com', deleted: false };

    function stringsOf(callIndex) {
      return mockDb.query.mock.calls[callIndex][0].strings.join(' ');
    }

    it('updates the provisioned document by _key — no UPSERT expression, no legacy lookup (#2679, #2659)', async () => {
      // The write's target is the provisioned document the read chose, not
      // the legacy document that may share the email: the legacy document
      // stays a legacy document (#2659 — no lookup runs to find it).
      const updatedUser = { ...provisionedUser, name: 'Refreshed' };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([provisionedUser])) // iss_sub read — the deterministic pick
        .mockResolvedValueOnce(createMockCursor([{ new: updatedUser, old: provisionedUser }])) // UPDATE by the read's _key
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check — miss

      const result = await userProvisioningService.provisionUser(token);
      expect(result._key).toBe('user-1');

      // Four queries: tombstone, iss_sub read, the keyed UPDATE, the re-check.
      // The legacy lookup never runs — the identity is already provisioned,
      // so migrating a legacy document onto this iss_sub could only lose the
      // unique index (#2659).
      expect(mockDb.query.mock.calls.length).toBe(4);
      const writeCall = 2;
      expect(stringsOf(writeCall)).toContain('UPDATE');
      expect(stringsOf(writeCall)).toContain('_key');
      expect(stringsOf(writeCall)).not.toContain('UPSERT');
      expect(mockDb.query.mock.calls[writeCall][0].values).toContain('user-1');
      for (let i = 0; i < mockDb.query.mock.calls.length; i++) {
        expect(stringsOf(i)).not.toContain('UPSERT');
      }
    });

    it('inserts only when the iss_sub read matched nothing (#2679)', async () => {
      const freshUser = { _key: 'user-new', iss_sub: 'iss/sub-1', email: 'test@test.com' };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // iss_sub read — miss
        .mockResolvedValueOnce(createMockCursor([])) // legacy lookup — miss
        .mockResolvedValueOnce(createMockCursor([{ new: freshUser, old: null }])) // INSERT
        .mockResolvedValueOnce(createMockCursor([])); // post-INSERT re-check — miss

      const result = await userProvisioningService.provisionUser(token);
      expect(result._key).toBe('user-new');

      const insertCall = 3;
      expect(stringsOf(insertCall)).toContain('INSERT');
      expect(stringsOf(insertCall)).not.toContain('UPSERT');
    });

    it('re-targets the write when the migration write loses the unique-index race (#2659)', async () => {
      const migratedTarget = { _key: 'user-1', iss_sub: 'iss/sub-1', email: 'test@test.com', deleted: false };
      const legacyDoc = { _key: 'legacy-1', email: 'test@test.com', iss_sub: null };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // iss_sub read — none yet
        .mockResolvedValueOnce(createMockCursor([legacyDoc])) // legacy lookup — a legacy document shares the email
        // The migration write is refused by the unique index: a concurrent
        // provision claimed the iss_sub between the read and this write
        .mockRejectedValueOnce(Object.assign(new Error('unique constraint violated'), { errorNum: 1210, code: 409 }))
        .mockResolvedValueOnce(createMockCursor([migratedTarget])) // the re-read names the provisioned document
        .mockResolvedValueOnce(createMockCursor([{ new: migratedTarget, old: migratedTarget }])) // UPDATE by the provisioned document's _key
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check — miss

      const result = await userProvisioningService.provisionUser(token);
      expect(result._key).toBe('user-1');

      const writeCall = 5;
      expect(stringsOf(writeCall)).toContain('UPDATE');
      expect(mockDb.query.mock.calls[writeCall][0].values).toContain('user-1');
    });

    it('targets the migrated document after a successful migration write (#2659)', async () => {
      const legacyDoc = { _key: 'legacy-1', email: 'test@test.com', iss_sub: null, name: 'Legacy' };
      const migratedDoc = { ...legacyDoc, iss_sub: 'iss/sub-1' };
      const refreshedDoc = { ...migratedDoc, name: 'Refreshed' };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // iss_sub read — none yet
        .mockResolvedValueOnce(createMockCursor([legacyDoc])) // legacy lookup — hit
        .mockResolvedValueOnce(createMockCursor([migratedDoc])) // migration UPDATE … RETURN NEW
        .mockResolvedValueOnce(createMockCursor([{ new: refreshedDoc, old: migratedDoc }])) // the write updates the MIGRATED document by its _key
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check — miss

      const result = await userProvisioningService.provisionUser(token);
      expect(result._key).toBe('legacy-1');

      const writeCall = 4;
      expect(stringsOf(writeCall)).toContain('UPDATE');
      expect(mockDb.query.mock.calls[writeCall][0].values).toContain('legacy-1');
    });

    it('re-targets the write when the INSERT loses the unique-index race (errorNum 1210)', async () => {
      // Two replicas provision the same NEW identity concurrently (the
      // in-flight lock is per-process): both reads miss, the loser's INSERT
      // is refused by the unique index. The provisioned document wins the
      // race; the write re-reads it and updates it instead of failing the
      // sign-in.
      const raceWinner = { _key: 'user-1', iss_sub: 'iss/sub-1', email: 'test@test.com', deleted: false };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // iss_sub read — miss
        .mockResolvedValueOnce(createMockCursor([])) // legacy lookup — miss
        // INSERT refused by the unique index: the other replica inserted first
        .mockRejectedValueOnce(Object.assign(new Error('unique constraint violated'), { errorNum: 1210, code: 409 }))
        .mockResolvedValueOnce(createMockCursor([raceWinner])) // the re-read names the winner
        .mockResolvedValueOnce(createMockCursor([{ new: raceWinner, old: raceWinner }])) // UPDATE by the winner's _key
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check — miss

      const result = await userProvisioningService.provisionUser(token);
      expect(result._key).toBe('user-1');

      const writeCall = 5;
      expect(stringsOf(writeCall)).toContain('UPDATE');
      expect(mockDb.query.mock.calls[writeCall][0].values).toContain('user-1');
    });

    it('falls through to INSERT when the UPDATE target was removed mid-provision (errorNum 1202)', async () => {
      // The keyed UPDATE names a document a concurrent erasure cleanup has
      // REMOVE'd (the #1440 duplicate cleanup): the keyed write is refused
      // with DOCUMENT_NOT_FOUND. A re-read misses (the document is gone), so
      // the write falls through to the INSERT — what the old UPSERT did —
      // and the post-write tombstone re-check still guards the erasure.
      const freshDoc = { _key: 'user-new', iss_sub: 'iss/sub-1', email: 'test@test.com', deleted: false };
      const removedTarget = { _key: 'user-gone', iss_sub: 'iss/sub-1', email: 'test@test.com', deleted: false };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([removedTarget])) // iss_sub read — names the soon-removed document
        // UPDATE refused: the document was removed between the read and the write
        .mockRejectedValueOnce(Object.assign(new Error('document not found'), { errorNum: 1202, code: 404 }))
        .mockResolvedValueOnce(createMockCursor([])) // the re-read misses — the document is gone
        .mockResolvedValueOnce(createMockCursor([{ new: freshDoc, old: null }])) // the INSERT
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check — miss

      const result = await userProvisioningService.provisionUser(token);
      expect(result._key).toBe('user-new');

      const insertCall = 4;
      expect(stringsOf(insertCall)).toContain('INSERT');
      expect(stringsOf(insertCall)).not.toContain('UPDATE');
    });

    it('propagates a SECOND write refusal — one recovery, no loop', async () => {
      // The recovery re-targets once: if the re-targeted write is refused
      // too (the world moved twice under one sign-in), the error propagates
      // instead of the recovery looping on a racing target.
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // iss_sub read — miss
        .mockResolvedValueOnce(createMockCursor([])) // legacy lookup — miss
        .mockRejectedValueOnce(Object.assign(new Error('unique constraint violated'), { errorNum: 1210, code: 409 })) // first INSERT refused
        .mockResolvedValueOnce(createMockCursor([])) // the re-read misses
        .mockRejectedValueOnce(Object.assign(new Error('unique constraint violated'), { errorNum: 1210, code: 409 })); // second INSERT refused too

      await expect(userProvisioningService.provisionUser(token)).rejects.toThrow('unique constraint violated');
      expect(mockDb.query.mock.calls.length).toBe(6); // tomb + read + legacy + INSERT + re-read + INSERT
    });

    it('gates the recovery re-read when it names a soft-deleted document (#2889)', async () => {
      // The INSERT loses the unique-index race and the winner is
      // soft-deleted by the time the recovery re-read runs: the updateDoc
      // was built from the FIRST read (isReactivation false), so the
      // re-targeted write would refresh a deleted document without the
      // reactivation gate (#1438's shape). The gate runs on the re-read's
      // target; on a pass the write carries the reactivation fields and the
      // sign-in stays one request.
      const deletedWinner = {
        _key: 'user-1',
        iss_sub: 'iss/sub-1',
        email: 'test@test.com',
        deleted: true,
        deletedAt: '2026-01-01T00:00:00.000Z'
      };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // iss_sub read — miss
        .mockResolvedValueOnce(createMockCursor([])) // legacy lookup — miss
        // INSERT refused by the unique index: the other replica inserted first
        .mockRejectedValueOnce(Object.assign(new Error('unique constraint violated'), { errorNum: 1210, code: 409 }))
        .mockResolvedValueOnce(createMockCursor([deletedWinner])) // the re-read names the (now deleted) winner
        .mockResolvedValueOnce(
          createMockCursor([
            { new: { ...deletedWinner, deleted: false, deletedAt: null, active: true }, old: deletedWinner }
          ])
        ) // UPDATE by the winner's _key
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check — miss
      mockCheckUserStatusInKeycloak.mockResolvedValue({ active: true, disabled: false });

      const result = await userProvisioningService.provisionUser(token, AUTH);
      expect(result.deleted).toBe(false);
      expect(mockCheckUserStatusInKeycloak).toHaveBeenCalledWith(AUTH.token, AUTH.issuer);

      const writeCall = 5;
      expect(stringsOf(writeCall)).toContain('UPDATE');
      const updateDoc = mockDb.query.mock.calls[writeCall][0].values[1];
      expect(updateDoc).toMatchObject({ deleted: false, deletedAt: null, active: true });
      // The pass path also logs the reactivation — the first-read gate's
      // own 'User re-activated' line never fired (the first read saw
      // nothing), so the #1438 audit trail rides this line.
      const { logger } = require('../../shared-lib');
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('User re-activated'));
    });

    it('answers the gate refusal when the recovery re-read names a soft-deleted document (#2889)', async () => {
      // Keycloak does not confirm the account enabled: the recovery refuses
      // like the first-read gate — the blocked document is served and no
      // re-targeted write runs.
      const deletedWinner = { _key: 'user-1', iss_sub: 'iss/sub-1', email: 'test@test.com', deleted: true };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // iss_sub read — miss
        .mockResolvedValueOnce(createMockCursor([])) // legacy lookup — miss
        .mockRejectedValueOnce(Object.assign(new Error('unique constraint violated'), { errorNum: 1210, code: 409 })) // INSERT refused
        .mockResolvedValueOnce(createMockCursor([deletedWinner])); // the re-read names the deleted winner
      mockCheckUserStatusInKeycloak.mockResolvedValue({ active: false, disabled: true });

      const result = await userProvisioningService.provisionUser(token, AUTH);
      expect(result.deleted).toBe(true);
      // tomb + read + legacy + INSERT + re-read — the UPDATE never runs
      expect(mockDb.query.mock.calls.length).toBe(5);
    });

    it('gates the migration recovery when the re-read names a soft-deleted provisioned document (#2889)', async () => {
      // The migration arm's 1210 recovery re-targets at the provisioned
      // document the concurrent replica inserted; when that document is
      // soft-deleted inside the window, the same gate applies before the
      // re-targeted write.
      const legacyDoc = { _key: 'legacy-1', email: 'test@test.com', iss_sub: null };
      const deletedWinner = { _key: 'user-1', iss_sub: 'iss/sub-1', email: 'test@test.com', deleted: true };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // iss_sub read — none yet
        .mockResolvedValueOnce(createMockCursor([legacyDoc])) // legacy lookup — a legacy document shares the email
        // The migration write is refused by the unique index
        .mockRejectedValueOnce(Object.assign(new Error('unique constraint violated'), { errorNum: 1210, code: 409 }))
        .mockResolvedValueOnce(createMockCursor([deletedWinner])) // the re-read names the provisioned (deleted) document
        .mockResolvedValueOnce(
          createMockCursor([
            { new: { ...deletedWinner, deleted: false, deletedAt: null, active: true }, old: deletedWinner }
          ])
        ) // UPDATE by the provisioned document's _key
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check — miss
      mockCheckUserStatusInKeycloak.mockResolvedValue({ active: true, disabled: false });

      const result = await userProvisioningService.provisionUser(token, AUTH);
      expect(result.deleted).toBe(false);
      expect(mockCheckUserStatusInKeycloak).toHaveBeenCalledWith(AUTH.token, AUTH.issuer);

      const writeCall = 5;
      expect(stringsOf(writeCall)).toContain('UPDATE');
      const updateDoc = mockDb.query.mock.calls[writeCall][0].values[1];
      expect(updateDoc).toMatchObject({ deleted: false, deletedAt: null, active: true });
    });

    it('does not log a reactivation when a SECOND race re-read names an active document', async () => {
      // The stacked second race: the migration arm's 1210 recovery found a
      // soft-deleted provisioned document, its gate PASSED, and the
      // reactivation flag was set — then the re-targeted write was refused
      // 1202 and the second recovery's re-read names an ACTIVE document.
      // The final write reactivates nothing, so the end-of-run audit log
      // must not claim 'User re-activated' off the stale flag.
      const legacyDoc = { _key: 'legacy-1', email: 'test@test.com', iss_sub: null };
      const deletedWinner = { _key: 'user-1', iss_sub: 'iss/sub-1', email: 'test@test.com', deleted: true };
      const activeWinner = { _key: 'user-1', iss_sub: 'iss/sub-1', email: 'test@test.com', deleted: false };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // iss_sub read — none yet
        .mockResolvedValueOnce(createMockCursor([legacyDoc])) // legacy lookup — a legacy document shares the email
        .mockRejectedValueOnce(Object.assign(new Error('unique constraint violated'), { errorNum: 1210, code: 409 })) // the migration write is refused
        .mockResolvedValueOnce(createMockCursor([deletedWinner])) // the migration re-read names the (deleted) provisioned document — gate passes, flag set
        .mockRejectedValueOnce(Object.assign(new Error('document not found'), { errorNum: 1202, code: 404 })) // the re-targeted write is refused: the racer refreshed the document
        .mockResolvedValueOnce(createMockCursor([activeWinner])) // the second recovery's re-read names it ACTIVE
        .mockResolvedValueOnce(createMockCursor([{ new: activeWinner, old: activeWinner }])) // the UPDATE on the active document lands
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check — miss
      mockCheckUserStatusInKeycloak.mockResolvedValue({ active: true, disabled: false });

      const result = await userProvisioningService.provisionUser(token, AUTH);
      expect(result.deleted).toBe(false);

      const { logger } = require('../../shared-lib');
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('User re-activated'));
    });

    it('does not log a reactivation when a SECOND race re-read misses (INSERT fall-through)', async () => {
      // Same stacked shape, different second recovery: the re-targeted
      // write is refused 1202 because the document was REMOVED mid-provision
      // — the re-read names nothing and the write falls through to INSERT.
      // The fresh document is not a reactivation; the stale flag from the
      // migration arm must not say otherwise.
      const legacyDoc = { _key: 'legacy-1', email: 'test@test.com', iss_sub: null };
      const deletedWinner = { _key: 'user-1', iss_sub: 'iss/sub-1', email: 'test@test.com', deleted: true };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([])) // iss_sub read — none yet
        .mockResolvedValueOnce(createMockCursor([legacyDoc])) // legacy lookup — a legacy document shares the email
        .mockRejectedValueOnce(Object.assign(new Error('unique constraint violated'), { errorNum: 1210, code: 409 })) // the migration write is refused
        .mockResolvedValueOnce(createMockCursor([deletedWinner])) // the migration re-read names the (deleted) provisioned document — gate passes, flag set
        .mockRejectedValueOnce(Object.assign(new Error('document not found'), { errorNum: 1202, code: 404 })) // the re-targeted write is refused: the document was removed
        .mockResolvedValueOnce(createMockCursor([])) // the second recovery's re-read misses
        .mockResolvedValueOnce(createMockCursor([{ new: { ...deletedWinner, deleted: false }, old: null }])) // the INSERT
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check — miss
      mockCheckUserStatusInKeycloak.mockResolvedValue({ active: true, disabled: false });

      const result = await userProvisioningService.provisionUser(token, AUTH);
      expect(result._key).toBe('user-1');

      const { logger } = require('../../shared-lib');
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('User re-activated'));
    });

    it('does not log a reactivation when the FIRST-read gate passes but the stacked race lands active', async () => {
      // The first-read sibling of the stale-flag shape: the first read names
      // a soft-deleted document, the reactivation gate PASSES — and the
      // write then races a concurrent duplicate INSERT (1210); the second
      // recovery's re-read names the ACTIVE duplicate and the re-targeted
      // write reactivates nothing. The audit claim must wait for the write
      // outcome: no 'User re-activated' line at gate time, and none at the
      // end of the run either.
      const deletedTarget = { _key: 'user-1', iss_sub: 'iss/sub-1', email: 'test@test.com', deleted: true };
      const activeWinner = { _key: 'user-1', iss_sub: 'iss/sub-1', email: 'test@test.com', deleted: false };
      mockDb.query
        .mockResolvedValueOnce(createMockCursor([])) // tombstone — miss
        .mockResolvedValueOnce(createMockCursor([deletedTarget])) // the identity read names the soft-deleted document — gate passes
        .mockRejectedValueOnce(Object.assign(new Error('unique constraint violated'), { errorNum: 1210, code: 409 })) // the reactivation write is refused
        .mockResolvedValueOnce(createMockCursor([activeWinner])) // the second recovery's re-read names it ACTIVE
        .mockResolvedValueOnce(createMockCursor([{ new: activeWinner, old: activeWinner }])) // the UPDATE on the active document lands
        .mockResolvedValueOnce(createMockCursor([])); // post-write re-check — miss
      mockCheckUserStatusInKeycloak.mockResolvedValue({ active: true, disabled: false });

      const result = await userProvisioningService.provisionUser(token, AUTH);
      expect(result.deleted).toBe(false);

      const { logger } = require('../../shared-lib');
      // Fails on the pre-fix code: the gate-time line claimed the
      // reactivation before any write landed.
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('User re-activated'));
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('User profile updated'));
    });
  });
});
