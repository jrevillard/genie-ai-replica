'use strict';

// Set env vars BEFORE any module that reads them is loaded
process.env.KEYCLOAK_URL = 'https://localhost/auth';
process.env.KEYCLOAK_REALM = 'genie';
process.env.KEYCLOAK_PROXY_CLIENT_ID = 'genie-proxy-client';
process.env.KEYCLOAK_PROXY_CLIENT_SECRET = 'test-secret';

// Mock arangojs with aql helper that returns proper object structure
const mockAql = jest.fn((strings, ...values) => {
  // Simplified mock that returns an object with query property
  let query = strings.raw[0];
  for (let i = 0; i < values.length; i++) {
    // Replace placeholders with actual values for test inspection
    query += JSON.stringify(values[i]) + strings.raw[i + 1];
  }
  return { query, bindVars: {} };
});

jest.mock(
  'arangojs',
  () => ({
    aql: mockAql
  }),
  { virtual: true }
);

// Mock shared-lib
jest.mock(
  '../shared-lib',
  () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    dbService: {
      getConnection: jest.fn()
    },
    erasureTombstoneKey: require('../../shared/lib/erasure-tombstone').erasureTombstoneKey,
    parsePositiveInt: require('../../shared/lib/validation-utils').parsePositiveInt,
    // The REAL minter factory (#1168): pure, no deps — this suite exercises
    // the actual minting core through it.
    createClientCredentialsMinter: require('../../shared/lib/client-credentials').createClientCredentialsMinter
  }),
  { virtual: true }
);

// The provisioner now requires keycloak-auth-service (the #1438 reactivation
// gate), which loads the ESM-only `jose` package — mock it so this suite
// (which transitively loads the provisioner) never parses it as CommonJS
jest.mock('jose', () => require('./mocks/jose'));

// The erasure path evicts the provisioning cache, which now broadcasts over
// Redis (#1443) — mock the client so no test opens a real connection handle
jest.mock('ioredis', () => require('./mocks/ioredis'));

// Mock the uploads cleaner the erasure calls (#1441; surfaced through the
// filesDeletionFailed flag by #1460) — fs-touching singleton,
// its behavior is covered by user-profile-service.test.js
jest.mock('../src/host/identity/user-profile-service', () => ({
  deleteUserFiles: jest.fn().mockResolvedValue(undefined)
}));

const keycloakProxyService = require('../src/host/identity/keycloak-proxy-service');
// The composition root injects the connector factories in production; the
// suite injects the real adapters here, over the mock db.
keycloakProxyService.setStoreFactories({
  createUserDirectory: require('../src/adapters/arangodb/user-directory').createUserDirectory,
  createUserDeletionStore: require('../src/adapters/arangodb/user-deletion-store').createUserDeletionStore
});
const { dbService } = require('../shared-lib');

// The composition root injects the connector factories in production; the
// suite injects the real adapters here (the provisioning cache is exercised).
require('../src/host/identity/user-provisioning-service').setAdapterFactories({
  createRedisCacheClient: require('../src/adapters/redis/cache-client').createRedisCacheClient,
  createUserDeletionStore: require('../src/adapters/arangodb/user-deletion-store').createUserDeletionStore,
  createUserProvisioningStore: require('../src/adapters/arangodb/user-provisioning-store').createUserProvisioningStore
});

function mockCursor(result) {
  return { next: jest.fn().mockResolvedValue(result) };
}

// A cursor-shaped answer for queries whose rows the code only counts or
// skips: the duplicate-removal query answers no rows the code consumes, the
// reads consume `next()`.
function mockEmptyCursor() {
  return mockCursor(undefined);
}

// The EXPECTED tombstone digest, computed here rather than through
// erasureTombstoneKey: this suite must remain an INDEPENDENT oracle of the
// digest scheme (a change to the shared function must turn these tests red,
// not pass both sides), while the AQL-site coupling it guards is pinned by
// the adapter test.
const sha256hex = (s) => require('crypto').createHash('sha256').update(s).digest('hex');

// The invalidation broadcasts every Redis client created during the test
// published — one entry per publish call.
function publishedInvalidations() {
  return require('ioredis').instances.flatMap((i) => i.publish.mock.calls);
}

// The five queries provisionUser runs when nothing blocks it (tombstone,
// legacy-migration, deleted-check, UPSERT, post-INSERT re-check): all miss,
// the UPSERT inserts the given key. Shared by the erasure-ordering tests —
// the pipeline order lives here and only here.
function mockProvisionChain(key) {
  return jest
    .fn()
    .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // tombstone — miss
    .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // legacy — miss
    .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }) // deleted check — miss
    .mockResolvedValueOnce({
      next: jest.fn().mockResolvedValue({
        new: { _key: key, email: 'test@test.com', name: null, emailVerified: false, roles: [] },
        old: null
      })
    })
    .mockResolvedValueOnce({ next: jest.fn().mockResolvedValue(undefined) }); // post-INSERT re-check — miss
}

function setupDbForResolve(result = { sub: 'uuid-12345', issSub: 'https://kc.example#sub-1' }) {
  // deleteUser makes THREE queries (UUID resolve + erasure + duplicate-removal)
  // on TWO getConnection calls — queue the RESOLVE query explicitly (the only
  // one whose rows the code consumes) and let the cursor-shaped fallback serve
  // the rest, so no queued value leaks in from another test.
  const db = { query: jest.fn().mockResolvedValueOnce(mockCursor(result)).mockResolvedValue(mockEmptyCursor()) };
  dbService.getConnection.mockResolvedValueOnce(Promise.resolve(db)).mockResolvedValueOnce(Promise.resolve(db));
  return db;
}

function mockTokenResponse() {
  return {
    ok: true,
    json: async () => ({ access_token: 'test-token-123' })
  };
}

function mockOkResponse(status = 204) {
  const resp = { ok: true, status };
  if (status !== 204) resp.json = async () => ({});
  return resp;
}

describe('keycloak-proxy-service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // clearAllMocks keeps queued mockResolvedValueOnce entries — drop them so
    // a failed test cannot leak its queued connections into the next one.
    dbService.getConnection.mockReset();
    // Per the shared ioredis mock's contract: drop clients a previous test created
    require('ioredis').instances.length = 0;
  });

  afterEach(() => {
    // The eviction/race tests seed the real provisioning cache — clear it
    // even when an assertion fails mid-test, so nothing leaks to the next test.
    require('../src/host/identity/user-provisioning-service')._reset();
  });

  afterAll(() => {
    delete process.env.KEYCLOAK_PROXY_CLIENT_ID;
    delete process.env.KEYCLOAK_PROXY_CLIENT_SECRET;
  });

  describe('_resolveKeycloakUserId', () => {
    it('should throw a typed NotFoundError if user not found', async () => {
      const db = { query: jest.fn().mockResolvedValue({ next: jest.fn().mockResolvedValue(undefined) }) };
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      // #1459: the missing record must be a typed 404 (the route maps it),
      // not a generic Error that lands in the 500 catch-all.
      const { NotFoundError } = require('../src/domain/errors');
      const rejection = keycloakProxyService._resolveKeycloakUserId('missing-key');
      await expect(rejection).rejects.toBeInstanceOf(NotFoundError);
      await expect(rejection).rejects.toMatchObject({ statusCode: 404, message: expect.stringContaining('not found') });
    });

    it('should resolve Keycloak UUID and provisioning identifier', async () => {
      const db = {
        query: jest.fn().mockResolvedValueOnce({
          next: jest.fn().mockResolvedValue({ sub: 'uuid-12345', issSub: 'https://kc.example#sub-1' })
        })
      };
      dbService.getConnection.mockResolvedValueOnce(Promise.resolve(db));

      const resolved = await keycloakProxyService._resolveKeycloakUserId('user-key-1');
      expect(resolved.sub).toBe('uuid-12345');
      expect(resolved.issSub).toBe('https://kc.example#sub-1');
    });

    it('should return null fields when the record has no sub/iss_sub (already erased)', async () => {
      const db = {
        query: jest.fn().mockResolvedValueOnce({
          next: jest.fn().mockResolvedValue({ sub: null, issSub: null })
        })
      };
      dbService.getConnection.mockResolvedValueOnce(Promise.resolve(db));

      const resolved = await keycloakProxyService._resolveKeycloakUserId('user-key-1');
      expect(resolved.sub).toBeNull();
      expect(resolved.issSub).toBeNull();
    });
  });

  describe('deleteUser on a vanished record (#1484)', () => {
    it('still cleans up the orphaned uploads before answering the typed 404', async () => {
      // Record hard-deleted mid-session: the typed 404 used to short-circuit
      // the whole erasure, leaving Uploads/<userKey>/ behind with no path
      // that would ever remove it. The 404 survives — the route maps it —
      // but the orphaned uploads get one best-effort cleanup first.
      const { NotFoundError } = require('../src/domain/errors');
      const db = { query: jest.fn().mockResolvedValue({ next: jest.fn().mockResolvedValue(undefined) }) };
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));
      const userProfileService = require('../src/host/identity/user-profile-service');

      const rejection = keycloakProxyService.deleteUser('orphan-key');
      await expect(rejection).rejects.toBeInstanceOf(NotFoundError);
      await expect(rejection).rejects.toMatchObject({ statusCode: 404 });
      expect(userProfileService.deleteUserFiles).toHaveBeenCalledWith('orphan-key');
    });

    it('still answers the typed 404 when the orphan cleanup fails (warn-only cleanup)', async () => {
      const { NotFoundError } = require('../src/domain/errors');
      const db = { query: jest.fn().mockResolvedValue({ next: jest.fn().mockResolvedValue(undefined) }) };
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));
      const userProfileService = require('../src/host/identity/user-profile-service');
      userProfileService.deleteUserFiles.mockRejectedValueOnce(new Error('EACCES: permission denied'));

      const rejection = keycloakProxyService.deleteUser('orphan-key');
      await expect(rejection).rejects.toBeInstanceOf(NotFoundError);
      await expect(rejection).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  describe('getServiceAccountToken', () => {
    it('should obtain a token via client credentials grant', async () => {
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse());

      const result = await keycloakProxyService.getServiceAccountToken();
      expect(result).toBe('test-token-123');
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/protocol/openid-connect/token'),
        expect.objectContaining({ method: 'POST' })
      );
    });

    it('should throw on token acquisition failure', async () => {
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 401,
        text: async () => 'Invalid client'
      });

      // #1168: the shared minter's failure names EVERY endpoint it tried
      // and each one's own answer — the diagnosis must be self-describing
      // (the old bare "Failed to obtain service account token" hid WHICH
      // endpoint was unreachable).
      await expect(keycloakProxyService.getServiceAccountToken()).rejects.toThrow(
        /client-credentials token request failed for 1 endpoint\(s\)[\s\S]*Invalid client/
      );
    });

    it('should return cached token without fetching', async () => {
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse());

      const first = await keycloakProxyService.getServiceAccountToken();
      expect(first).toBe('test-token-123');

      // Second call should use cache — no new fetch
      await keycloakProxyService.getServiceAccountToken();
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('deleteUser', () => {
    it('should delete from Keycloak and set deleted=true in ArangoDB', async () => {
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));

      const db = { query: jest.fn().mockResolvedValue(mockEmptyCursor()) };
      db.query.mockResolvedValueOnce(mockCursor({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' })); // UUID resolution
      db.query.mockResolvedValueOnce(mockEmptyCursor()); // ArangoDB update
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      await keycloakProxyService.deleteUser('user-key');
      expect(db.query).toHaveBeenCalledTimes(3); // resolve + erasure + duplicate cleanup
    });

    // #1460: the uploads cleanup result must surface through the returned
    // flag — a failed cleanup after a committed erasure keeps the 200 but the
    // caller (and the clients behind it) must be able to see it.
    it('should return filesDeletionFailed=false when the uploads cleanup succeeds', async () => {
      const userProfileService = require('../src/host/identity/user-profile-service');
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));

      const db = { query: jest.fn().mockResolvedValue(mockEmptyCursor()) };
      db.query.mockResolvedValueOnce(mockCursor({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' }));
      db.query.mockResolvedValueOnce(mockEmptyCursor());
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      await expect(keycloakProxyService.deleteUser('user-key')).resolves.toEqual({ filesDeletionFailed: false });
      expect(userProfileService.deleteUserFiles).toHaveBeenCalledWith('user-key');
    });

    it('should return filesDeletionFailed=true (not throw) when the uploads cleanup fails', async () => {
      const userProfileService = require('../src/host/identity/user-profile-service');
      const { logger } = require('../shared-lib');
      userProfileService.deleteUserFiles.mockRejectedValueOnce(new Error('EACCES: permission denied'));
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));

      const db = { query: jest.fn().mockResolvedValue(mockEmptyCursor()) };
      db.query.mockResolvedValueOnce(mockCursor({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' }));
      db.query.mockResolvedValueOnce(mockEmptyCursor());
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      await expect(keycloakProxyService.deleteUser('user-key')).resolves.toEqual({ filesDeletionFailed: true });
      expect(logger.warn).toHaveBeenCalledWith(
        '[KeycloakProxy] Uploaded files deletion failed after erasure',
        expect.objectContaining({ userKey: 'user-key', error: 'EACCES: permission denied' })
      );
    });

    it('should remove racing duplicates by tombstone digest at erasure commit time', async () => {
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));

      const capturedAql = [];
      const db = {
        query: jest.fn().mockImplementation((aqlObj) => {
          capturedAql.push(aqlObj);
          if (capturedAql.length === 1)
            return Promise.resolve(mockCursor({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' }));
          return Promise.resolve(mockEmptyCursor());
        })
      };
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      await keycloakProxyService.deleteUser('user-key');

      // Third query: with the digest still known, remove the documents a
      // racing provision inserted under the erased identity (new _key the
      // REPLACE never matches). Digest-targeted (#1458): the filter
      // REQUIRES a non-null iss_sub, so an erased document (iss_sub absent)
      // can never match — the mass-REMOVE hazard is structurally impossible —
      // and the digest comparison runs IN AQL (SHA256, one atomic statement:
      // no candidate identity leaves the database process).
      expect(capturedAql).toHaveLength(3);
      const cleanupAql = capturedAql[2];
      expect(cleanupAql.query).toContain('u.iss_sub != null');
      expect(cleanupAql.query).toContain('u._key !=');
      expect(cleanupAql.query).toContain('SHA256(u.iss_sub) == ');
      expect(cleanupAql.query).toContain('REMOVE u IN users');
      const expectedDigest = sha256hex('https://kc.example#sub-1');
      expect(cleanupAql.query).toContain(`"${expectedDigest}"`);
    });

    it('keeps exactly the system-owned set and drops every user-writable field (#1469, #1441)', async () => {
      // The erasure is STRUCTURAL: a REPLACE that keeps exactly the
      // system-owned keep set (ERASURE_PRESERVED_FIELDS) and sets the
      // erasure markers. Every user-writable or unknown field drops — the
      // identity fields, the profile sections, the aggregated
      // customSettings, legacy firstName/lastName/username, the client
      // preference keys and any top-level key the open profile writer
      // stored. The keep set below is an INDEPENDENT copy: a field added to
      // the production constant turns this test red (mutation gate) while
      // the single source keeps the erasure vocabulary in one place.
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));

      const capturedAql = [];
      const db = {
        query: jest.fn().mockImplementation((aqlObj) => {
          capturedAql.push(aqlObj);
          if (capturedAql.length === 1)
            return Promise.resolve(mockCursor({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' }));
          return Promise.resolve(mockEmptyCursor());
        })
      };
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      await keycloakProxyService.deleteUser('user-key');

      expect(capturedAql).toHaveLength(3); // resolve + erasure + duplicate cleanup
      const updateAql = capturedAql[1];
      expect(updateAql).toHaveProperty('query');
      expect(updateAql.query).toContain('REPLACE u WITH MERGE(KEEP(u, ');
      // The keep bind carries EXACTLY the system-owned set (erasedAt and
      // updatedAt are absent: the statement writes both itself) — nothing
      // else survives the REPLACE
      expect(updateAql.query).toContain(JSON.stringify(['createdAt', 'deletedAt', 'erased_key']));
      // Identity, profile and preference fields are absent from the keep
      // set: they drop
      const kept = JSON.parse(updateAql.query.match(/KEEP\(u, (\[.*?\])/)[1]);
      for (const dropped of [
        'email',
        'firstName',
        'lastName',
        'username',
        'name',
        'sub',
        'iss',
        'iss_sub',
        'emailVerified',
        'pendingEmailChange',
        'personalIdentification',
        'civilRegistration',
        'addressResidency',
        'identityTravel',
        'healthMedical',
        'employment',
        'financialTax',
        'criminalLegal',
        'transportation',
        'customSettings',
        'muslimPreferences'
      ]) {
        expect(kept).not.toContain(dropped);
      }
    });

    it('should set roles, active, deleted, and erasedAt', async () => {
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));

      const capturedAql = [];
      const db = {
        query: jest.fn().mockImplementation((aqlObj) => {
          capturedAql.push(aqlObj);
          if (capturedAql.length === 1)
            return Promise.resolve(mockCursor({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' }));
          return Promise.resolve(mockEmptyCursor());
        })
      };
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      await keycloakProxyService.deleteUser('user-key');

      const updateAql = capturedAql[1];
      expect(updateAql.query).toContain('roles: []');
      expect(updateAql.query).toContain('active: false');
      expect(updateAql.query).toContain('deleted: true');
      expect(updateAql.query).toContain('erasedAt: DATE_ISO8601(DATE_NOW())');
    });

    it('should write the erasure tombstone (erased_key = SHA256 of iss_sub) before nulling it', async () => {
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));

      const capturedAql = [];
      const db = {
        query: jest.fn().mockImplementation((aqlObj) => {
          capturedAql.push(aqlObj);
          if (capturedAql.length === 1)
            return Promise.resolve(mockCursor({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' }));
          return Promise.resolve(mockEmptyCursor());
        })
      };
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      await keycloakProxyService.deleteUser('user-key');

      const updateAql = capturedAql[1];
      // Exact assignment with the bound digest — the comment text alone must
      // not satisfy this assertion (mutation gate).
      const expectedDigest = sha256hex('https://kc.example#sub-1');
      expect(updateAql.query).toContain(`erased_key: "${expectedDigest}"`);
    });

    it('should delete the uploaded files directory after the erasure commits (#1441)', async () => {
      const userProfileService = require('../src/host/identity/user-profile-service');
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));

      const db = { query: jest.fn().mockResolvedValue(mockEmptyCursor()) };
      db.query.mockResolvedValueOnce(mockCursor({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' }));
      db.query.mockResolvedValueOnce(mockEmptyCursor());
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      await keycloakProxyService.deleteUser('user-key');

      expect(userProfileService.deleteUserFiles).toHaveBeenCalledWith('user-key');
    });

    it('should still succeed when the uploaded-files deletion fails after the erasure (#1441)', async () => {
      // The erasure is committed once the ArangoDB write succeeds; a leftover
      // uploads directory (rm EACCES/EBUSY) must not answer 500 for an
      // erasure that already happened — warn instead.
      const userProfileService = require('../src/host/identity/user-profile-service');
      userProfileService.deleteUserFiles.mockRejectedValueOnce(new Error('EACCES: permission denied'));
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));

      const { logger } = require('../shared-lib');
      const db = { query: jest.fn().mockResolvedValue(mockEmptyCursor()) };
      db.query.mockResolvedValueOnce(mockCursor({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' }));
      db.query.mockResolvedValueOnce(mockEmptyCursor());
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      // The cleanup outcome surfaces through the returned flag (#1460), not
      // as a thrown error for an erasure that already committed.
      await expect(keycloakProxyService.deleteUser('user-key')).resolves.toEqual({ filesDeletionFailed: true });
      expect(logger.warn).toHaveBeenCalled();
    });

    it('should attempt the uploads cleanup even when the duplicate-removal query fails (#1441)', async () => {
      // The duplicate-removal REMOVE runs after the committed erasure UPDATE;
      // its failure must not skip the uploads cleanup — the files belong to an
      // erased account whether or not the racing duplicate existed.
      const userProfileService = require('../src/host/identity/user-profile-service');
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));

      const db = { query: jest.fn().mockResolvedValue(mockEmptyCursor()) };
      db.query.mockResolvedValueOnce(mockCursor({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' })); // resolve
      db.query.mockResolvedValueOnce(mockEmptyCursor()); // erasure UPDATE commits
      db.query.mockRejectedValueOnce(new Error('write conflict')); // duplicate REMOVE fails
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      await expect(keycloakProxyService.deleteUser('user-key')).rejects.toThrow(
        'Duplicate-cleanup failed after a committed erasure'
      );
      expect(userProfileService.deleteUserFiles).toHaveBeenCalledWith('user-key');
    });

    it('should NOT destroy the uploads when the erasure UPDATE itself failed', async () => {
      // If the UPDATE never committed, the database record is intact — an
      // operator who repairs the database can still recover the account, so
      // its uploaded files must survive the failed erasure (irreversible side
      // effect only after a committed erasure).
      const userProfileService = require('../src/host/identity/user-profile-service');
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));

      const db = { query: jest.fn().mockResolvedValue(mockEmptyCursor()) };
      db.query.mockResolvedValueOnce(mockCursor({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' })); // resolve
      db.query.mockRejectedValueOnce(new Error('connection blip')); // erasure UPDATE fails
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      await expect(keycloakProxyService.deleteUser('user-key')).rejects.toThrow('Partial erasure');
      expect(userProfileService.deleteUserFiles).not.toHaveBeenCalled();
    });

    it('should log "User erased" message (distinct from soft-delete)', async () => {
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));

      const { logger } = require('../shared-lib');
      const db = { query: jest.fn().mockResolvedValue(mockEmptyCursor()) };
      db.query.mockResolvedValueOnce(mockCursor({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' }));
      db.query.mockResolvedValueOnce(mockEmptyCursor());
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      await keycloakProxyService.deleteUser('user-key');

      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('User erased'), expect.any(Object));
    });

    it('should handle double-erase gracefully (idempotent on 404)', async () => {
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204)); // First delete

      const db = { query: jest.fn().mockResolvedValue(mockEmptyCursor()) };
      db.query.mockResolvedValueOnce(mockCursor({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' }));
      db.query.mockResolvedValueOnce(mockEmptyCursor());
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      // First delete
      await keycloakProxyService.deleteUser('user-key');
      expect(db.query).toHaveBeenCalledTimes(3); // resolve + erasure + duplicate cleanup

      // Second delete - Keycloak will return 404 (user already gone) and the
      // ArangoDB document is already erased (iss_sub nulled, tombstone set).
      // deleteUser() is idempotent: 404 skips the Keycloak delete but still
      // completes the ArangoDB erasure, and the existing tombstone is KEPT —
      // overwriting it with null would let the still-valid token resurrect
      // the identity. The duplicate cleanup runs DIGEST-TARGETED (#1458): the
      // record still carries erased_key, so the removal keys on the digest —
      // it can only match documents whose iss_sub digests to it (the racing
      // duplicate), never an erased document (iss_sub absent).
      keycloakProxyService._clearTokenCache();
      db.query = jest.fn().mockResolvedValue(mockEmptyCursor());
      const keptDigest = sha256hex('https://kc.example#sub-1');
      db.query.mockResolvedValueOnce(mockCursor({ sub: null, issSub: null, erasedKey: keptDigest })); // already-erased doc
      db.query.mockResolvedValueOnce(mockEmptyCursor()); // ArangoDB erasure must still run
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      global.fetch = jest
        .fn()
        .mockResolvedValueOnce(mockTokenResponse())
        .mockResolvedValueOnce({ ok: false, status: 404, text: async () => 'Not found' });

      // Keycloak 404 should NOT throw — erasure is idempotent
      await expect(keycloakProxyService.deleteUser('user-key')).resolves.not.toThrow();
      // resolve + erasure + duplicate cleanup. The cleanup keys on the
      // record's tombstone digest (#1458): it matches the racing duplicate
      // (which keeps its iss_sub) and can never match an erased document —
      // on the pre-digest filter a null issSub matched EVERY erased document.
      // The 404 still did not abort the erasure.
      expect(db.query).toHaveBeenCalledTimes(3);

      // The existing tombstone must survive the re-erasure (kept, not nulled)
      const reAql = db.query.mock.calls[1][0];
      expect(reAql.query).toContain('u.erased_key');
      expect(reAql.query).toContain('? u.erased_key');

      // The re-delete's duplicate removal ran on the RECORD's digest, not on
      // the (now null) iss_sub — the candidates filter is digest-safe
      const reCleanupAql = db.query.mock.calls[2][0];
      expect(reCleanupAql.query).toContain('u.iss_sub != null');
    });

    it('heals an orphaned duplicate on the re-delete path (#1458)', async () => {
      // A failed duplicate-removal after a committed erasure leaves the
      // racing duplicate holding its iss_sub and PII; the operator's retry
      // reads iss_sub: null from the erased record, so the old iss_sub-keyed
      // filter never matched the orphan again. The digest-targeted removal
      // keys on the record's erased_key, which the retry still knows — the
      // orphan becomes healable by the retry itself.
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));

      const keptDigest = sha256hex('https://kc.example#sub-1');
      const capturedAql = [];
      const db = {
        query: jest.fn().mockImplementation((aqlObj) => {
          capturedAql.push(aqlObj);
          if (capturedAql.length === 1)
            return Promise.resolve(mockCursor({ sub: null, issSub: null, erasedKey: keptDigest })); // erased record
          return Promise.resolve(mockEmptyCursor());
        })
      };
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      await expect(keycloakProxyService.deleteUser('user-key')).resolves.not.toThrow();

      // The removal ran despite the null issSub — keyed on the record's
      // digest: the bound digest is the RECORD's erased_key, not a digest of
      // the (null) iss_sub
      expect(capturedAql).toHaveLength(3);
      const cleanupAql = capturedAql[2];
      expect(cleanupAql.query).toContain('u.iss_sub != null');
      expect(cleanupAql.query).toContain('SHA256(u.iss_sub) == ');
      expect(cleanupAql.query).toContain(`"${keptDigest}"`);
    });

    it('should still erase ArangoDB when the Keycloak record is already gone (404)', async () => {
      keycloakProxyService._clearTokenCache();
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce(mockTokenResponse())
        .mockResolvedValueOnce({ ok: false, status: 404, text: async () => 'Not found' });

      const capturedAql = [];
      const db = {
        query: jest.fn().mockImplementation((aqlObj) => {
          capturedAql.push(aqlObj);
          if (capturedAql.length === 1) {
            return Promise.resolve(mockCursor({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' }));
          }
          return Promise.resolve(mockEmptyCursor());
        })
      };
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      await keycloakProxyService.deleteUser('user-key');

      expect(capturedAql).toHaveLength(3); // resolve + erasure + duplicate cleanup
      expect(capturedAql[1].query).toContain('erased_key');
      expect(capturedAql[1].query).toContain('deleted: true');
    });

    it('should evict the provisioning cache so the next provision re-reads the database', async () => {
      const userProvisioningService = require('../src/host/identity/user-provisioning-service');
      userProvisioningService._reset();
      const issSub = 'https://kc.example#sub-1';

      // Seed the real provisioning cache: provision the user through the
      // actual service (its DB is the mocked shared-lib dbService).
      keycloakProxyService._clearTokenCache();
      const seedDb = { query: mockProvisionChain('user-1') };
      // Erase through the proxy — this must evict the entry
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));
      const eraseDb = { query: jest.fn().mockResolvedValue(mockEmptyCursor()) };
      eraseDb.query.mockResolvedValueOnce(mockCursor({ sub: 'uuid-abc', issSub }));
      eraseDb.query.mockResolvedValueOnce(mockEmptyCursor());
      dbService.getConnection
        .mockResolvedValueOnce(Promise.resolve(seedDb)) // cache seeding provision
        .mockResolvedValueOnce(Promise.resolve(eraseDb)) // deleteUser — resolve query
        .mockResolvedValueOnce(Promise.resolve(eraseDb)); // deleteUser — erasure update
      const cached = await userProvisioningService.provisionUser({
        iss_sub: issSub,
        iss: 'https://kc.example',
        sub: 'sub-1',
        email: 'test@test.com'
      });
      expect(cached._key).toBe('user-1');

      await keycloakProxyService.deleteUser('user-key');

      // Next provision must NOT serve the cached pre-erasure profile
      const freshDb = { query: mockProvisionChain('user-fresh') };
      dbService.getConnection.mockResolvedValueOnce(Promise.resolve(freshDb));
      const after = await userProvisioningService.provisionUser({
        iss_sub: issSub,
        iss: 'https://kc.example',
        sub: 'sub-1',
        email: 'test@test.com'
      });

      // A DB round-trip happened (cache was evicted — without the eviction
      // the cached pre-erasure document would come back with zero queries)
      expect(freshDb.query).toHaveBeenCalled();
      expect(after._key).toBe('user-fresh');
      userProvisioningService._reset();
    });

    it('must not broadcast the pre-commit eviction — the only publish is the post-commit one (#1483)', async () => {
      const userProvisioningService = require('../src/host/identity/user-provisioning-service');
      userProvisioningService._reset();
      const issSub = 'https://kc.example#sub-1';
      const claims = { iss_sub: issSub, iss: 'https://kc.example', sub: 'sub-1', email: 'test@test.com' };

      // Cache seeded before the erasure starts (provision through the real service)
      keycloakProxyService._clearTokenCache();
      const seedDb = { query: mockProvisionChain('user-1') };
      dbService.getConnection.mockResolvedValueOnce(Promise.resolve(seedDb));
      await userProvisioningService.provisionUser(claims);

      expect(publishedInvalidations()).toHaveLength(0);

      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));
      const eraseDb = { query: jest.fn().mockResolvedValue(mockEmptyCursor()) };
      let publishesAtCommit = null;
      eraseDb.query.mockResolvedValueOnce(mockCursor({ sub: 'uuid-abc', issSub })); // resolve UUID
      eraseDb.query.mockImplementationOnce(async () => {
        // Recorded, not asserted: an assertion thrown inside the mocked query
        // is swallowed by deleteUser's catch and surfaces as an unrelated
        // 'Partial erasure' rejection.
        publishesAtCommit = publishedInvalidations().length;
        return {};
      });
      dbService.getConnection
        .mockResolvedValueOnce(Promise.resolve(eraseDb)) // deleteUser — resolve query
        .mockResolvedValueOnce(Promise.resolve(eraseDb)); // deleteUser — erasure update

      await keycloakProxyService.deleteUser('user-key');

      // At erasure-commit time no publish may have run yet: a pre-commit
      // eviction would broadcast here and the other replicas would
      // re-provision against the not-yet-erased document (#1483)
      expect(publishesAtCommit).toBe(0);
      // Exactly one broadcast — the post-commit eviction — carrying the erased identity
      expect(publishedInvalidations()).toHaveLength(1);
      const [channel, payload] = publishedInvalidations()[0];
      expect(channel).toBe('user-provisioning:invalidate');
      expect(JSON.parse(payload)).toEqual({ origin: expect.any(String), issSub });
    });

    it('serves the cached pre-erasure profile during the erase and drops it when the erasure commits', async () => {
      const userProvisioningService = require('../src/host/identity/user-provisioning-service');
      userProvisioningService._reset();
      const issSub = 'https://kc.example#sub-1';
      const claims = { iss_sub: issSub, iss: 'https://kc.example', sub: 'sub-1', email: 'test@test.com' };

      // Cache seeded before the erasure starts
      keycloakProxyService._clearTokenCache();
      const seedDb = { query: mockProvisionChain('user-1') };
      dbService.getConnection.mockResolvedValueOnce(Promise.resolve(seedDb));
      await userProvisioningService.provisionUser(claims);

      // A provision that RACES the erasure: with no pre-commit eviction
      // (#1483) it is served the cached pre-erasure profile — only its
      // deleted-flag revalidation touches the database (a miss: the erasure
      // has not committed yet). The stale window closes at the commit.
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));
      const revalDb = { query: jest.fn().mockResolvedValue({ next: jest.fn().mockResolvedValue(undefined) }) };
      const eraseDb = { query: jest.fn().mockResolvedValue(mockEmptyCursor()) };
      let racingKey = null;
      eraseDb.query.mockResolvedValueOnce(mockCursor({ sub: 'uuid-abc', issSub })); // resolve
      eraseDb.query.mockImplementationOnce(async () => {
        // Concurrent provision while the erasure commits: cache hit.
        // Recorded, not asserted — an assertion thrown inside the mocked
        // query is swallowed by deleteUser's catch.
        dbService.getConnection.mockResolvedValueOnce(Promise.resolve(revalDb)); // revalidation read
        const racing = await userProvisioningService.provisionUser(claims);
        racingKey = racing._key;
        return {};
      });
      dbService.getConnection
        .mockResolvedValueOnce(Promise.resolve(eraseDb)) // deleteUser — resolve query
        .mockResolvedValueOnce(Promise.resolve(eraseDb)); // deleteUser — erasure update

      await keycloakProxyService.deleteUser('user-key');

      // The racing provision was served the cached pre-erasure profile
      expect(racingKey).toBe('user-1');
      // The post-commit eviction dropped the cached pre-erasure profile: the
      // next provision runs the full chain against the database
      const freshDb = { query: mockProvisionChain('user-fresh') };
      dbService.getConnection.mockResolvedValueOnce(Promise.resolve(freshDb));
      const after = await userProvisioningService.provisionUser(claims);
      expect(freshDb.query).toHaveBeenCalled(); // cache was empty — evicted post-erasure
      expect(after._key).toBe('user-fresh');
      userProvisioningService._reset();
    });

    it('evicts after a committed erasure whose duplicate-removal fails (late-failure path)', async () => {
      // The eviction sits right after the erasure commit, so a
      // duplicate-removal failure lands in the catch with the erasure already
      // committed — the committed erasure must still be broadcast (#1483
      // review: without this, every replica serves the erased profile for the
      // full TTL, because the revalidation ignores erasures).
      const userProvisioningService = require('../src/host/identity/user-provisioning-service');
      userProvisioningService._reset();
      const issSub = 'https://kc.example#sub-1';

      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204));
      const db = { query: jest.fn().mockResolvedValue(mockEmptyCursor()) };
      db.query.mockResolvedValueOnce(mockCursor({ sub: 'uuid-abc', issSub })); // resolve UUID
      db.query.mockResolvedValueOnce(mockEmptyCursor()); // erasure UPDATE — commits
      db.query.mockRejectedValueOnce(new Error('ArangoDB connection lost')); // duplicate removal — fails
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      await expect(keycloakProxyService.deleteUser('user-key')).rejects.toThrow(
        'Duplicate-cleanup failed after a committed erasure'
      );

      // Exactly one broadcast, despite the late failure — the committed
      // erasure closed the cache window on every replica
      expect(publishedInvalidations()).toHaveLength(1);
      const [, payload] = publishedInvalidations()[0];
      expect(JSON.parse(payload)).toEqual({ origin: expect.any(String), issSub });
    });

    it('should throw partial erasure error if ArangoDB update fails after Keycloak delete', async () => {
      keycloakProxyService._clearTokenCache();
      global.fetch = jest.fn().mockResolvedValueOnce(mockTokenResponse()).mockResolvedValueOnce(mockOkResponse(204)); // Keycloak DELETE succeeds

      const db = { query: jest.fn().mockResolvedValue(mockEmptyCursor()) };
      db.query.mockResolvedValueOnce(mockCursor({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' }));
      db.query.mockRejectedValueOnce(new Error('ArangoDB connection lost')); // ArangoDB fails
      dbService.getConnection.mockResolvedValue(Promise.resolve(db));

      const { logger } = require('../shared-lib');

      // Should throw partial erasure error
      await expect(keycloakProxyService.deleteUser('user-key')).rejects.toThrow(
        'Partial erasure: user deleted from Keycloak but ArangoDB erasure failed'
      );

      // Should log the error state
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('ArangoDB erasure failed after Keycloak delete'),
        expect.objectContaining({
          userKey: 'user-key',
          state: 'PARTIAL_ERASURE'
        })
      );
    });
  });

  // Soft-delete vs Erasure Distinction (documented here for reference)
  //
  // markUserAsDeleted() in user-provisioning-service.js:
  //   - Sets: deleted: true, deletedAt: now, updatedAt: now
  //   - Preserves: sub, iss_sub, email, name, roles (re-activatable via Story 3.6)
  //
  // deleteUser() in keycloak-proxy-service.js (this file):
  //   - Sets: deleted: true, erasedAt: now, AND nullifies all PII including sub, iss_sub
  //   - Permanent, not re-activatable
  //
  // Actual verification of markUserAsDeleted behavior is in user-provisioning-service.test.js

  describe('updateOwnProfile', () => {
    // The Account API v3 (KC 26.x) update is a POST of the FULL account
    // representation after a GET — a partial body is refused (400) and the
    // route has no PUT (404). Measured live; the integration suite pins it
    // against a real server.
    it('should read the current representation and POST the merged profile', async () => {
      const currentRepresentation = { username: 'jdoe', email: 'old@test.com', firstName: 'Jane' };
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify(currentRepresentation) })
        .mockResolvedValueOnce(mockOkResponse(204));

      await keycloakProxyService.updateOwnProfile('user-access-token', { email: 'new@test.com' });

      expect(global.fetch).toHaveBeenCalledTimes(2);
      const [getUrl, getOptions] = global.fetch.mock.calls[0];
      const [postUrl, postOptions] = global.fetch.mock.calls[1];
      expect(getUrl).toContain('/realms/genie/account');
      expect(getOptions.method).toBeUndefined();
      expect(getOptions.headers.Accept).toBe('application/json');
      expect(getOptions.headers.Authorization).toBe('Bearer user-access-token');
      expect(postUrl).toBe(getUrl);
      expect(postOptions.method).toBe('POST');
      expect(postOptions.headers.Accept).toBe('application/json');
      expect(JSON.parse(postOptions.body)).toEqual({ username: 'jdoe', email: 'new@test.com', firstName: 'Jane' });
    });

    it('should throw on Account API read error', async () => {
      global.fetch = jest.fn().mockResolvedValueOnce({ ok: false, status: 409, text: async () => 'Duplicate email' });

      await expect(keycloakProxyService.updateOwnProfile('token', { email: 'dup@test.com' })).rejects.toThrow(
        'Conflict in Keycloak operation'
      );
    });

    it('should name the failure when the account endpoint answers a non-JSON 200', async () => {
      // The console HTML (an intermediary that stripped the Accept header)
      // answers 200: the failure class is the parse, not an HTTP error, so
      // it gets its own typed 502 instead of the mapper's borrowed status.
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: { get: () => 'text/html' },
          text: async () => '<!doctype html><html>'
        })
        .mockResolvedValueOnce(mockOkResponse(204));

      await expect(keycloakProxyService.updateOwnProfile('token', { firstName: 'X' })).rejects.toMatchObject({
        status: 502,
        message: 'the Keycloak account endpoint answered a non-JSON body'
      });
      // The POST must not have been attempted over an unreadable body.
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('should throw on Account API write error', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ username: 'jdoe' }) })
        .mockResolvedValueOnce({ ok: false, status: 409, text: async () => 'Duplicate email' });

      await expect(keycloakProxyService.updateOwnProfile('token', { email: 'dup@test.com' })).rejects.toThrow(
        'Conflict in Keycloak operation'
      );
    });
  });

  describe('_mapKeycloakError', () => {
    it('should map 404 to user not found', () => {
      const error = keycloakProxyService._mapKeycloakError(404, 'Not found', '/users/x');
      expect(error.message).toBe('User not found in Keycloak');
      expect(error.status).toBe(404);
    });

    it('should map an /account 404 to the endpoint, not a phantom user', () => {
      // On the Account API a 404 means the route itself is missing (wrong
      // realm, wrong path) — the diagnostic must not send the operator
      // chasing a nonexistent user.
      const error = keycloakProxyService._mapKeycloakError(404, 'Not found', '/account');
      expect(error.message).toBe('Keycloak account endpoint not found');
      expect(error.status).toBe(404);
    });

    it('should map 403 to insufficient permissions', () => {
      const error = keycloakProxyService._mapKeycloakError(403, 'Forbidden', '/users/x');
      expect(error.message).toBe('Insufficient permissions for Keycloak operation');
    });

    it('should map 409 to conflict', () => {
      const error = keycloakProxyService._mapKeycloakError(409, 'Conflict', '/users/x');
      expect(error.message).toBe('Conflict in Keycloak operation (e.g. duplicate email)');
    });

    it('should map 401 to authentication failed', () => {
      const error = keycloakProxyService._mapKeycloakError(401, 'Unauthorized', '/admin/realms');
      expect(error.message).toBe('Keycloak authentication failed');
      expect(error.status).toBe(401);
    });

    it('should map unknown status to generic Keycloak API error', () => {
      const error = keycloakProxyService._mapKeycloakError(500, 'Server Error', '/admin/realms');
      expect(error.message).toBe('Keycloak API error: 500');
      expect(error.status).toBe(500);
    });
  });

  describe('_adminApiCall', () => {
    it('should lazy-refresh token on 401', async () => {
      keycloakProxyService._clearTokenCache();
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce(mockTokenResponse()) // initial token
        .mockResolvedValueOnce({ ok: false, status: 401, text: async () => 'Expired' })
        .mockResolvedValueOnce(mockTokenResponse()) // refreshed token
        .mockResolvedValueOnce(mockOkResponse(204)); // retry

      setupDbForResolve({ sub: 'uuid-abc', issSub: 'https://kc.example#sub-1' });

      await keycloakProxyService.deleteUser('user-key');
      expect(global.fetch).toHaveBeenCalledTimes(4);
    });
  });
});
