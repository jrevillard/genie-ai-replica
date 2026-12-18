'use strict';

/**
 * The Keycloak Admin/Account HTTP contract of the BFF, proven against a REAL
 * Keycloak (26.x) and a REAL ArangoDB.
 *
 * The unit suite (../keycloak-proxy-service.test.js) mocks global.fetch: it
 * proves the service sends what WE think it sends. It cannot prove the
 * server accepts it — the request shapes (client-credentials grant, the
 * admin path prefix, the Account API representation), the 409/404 mappings
 * (written from a doc page, never from a wire), or the full-erasure
 * `deleteUser` flow across both backends. This file runs the REAL service
 * against a REAL Keycloak:
 *
 * - the service-account minter mints a token the admin API accepts
 *   (the KC 26.x `kc-admin-api` default-client-scope requirement is part
 *   of the contract — the bootstrap mirrors configs/keycloak/genie-realm.yaml);
 * - `deleteUser` deletes the Keycloak user for real AND erases the ArangoDB
 *   document (tombstone included) — the whole GDPR flow at the real boundary;
 * - a Keycloak user that is already gone (a REAL 404 from a REAL server) is
 *   tolerated and the erasure still runs;
 * - `updateOwnProfile` persists a field change through the Account API;
 * - a partial Account PUT preserves the fields it does not name;
 * - a duplicate email answers 409 and maps to the typed error.
 *
 * It is SKIPPED unless BOTH KEYCLOAK_TEST_URL and ARANGO_TEST_URL point at
 * services (KEYCLOAK_TEST_ADMIN_USER / _PASSWORD bootstrap the master realm;
 * ARANGO_TEST_USER / ARANGO_TEST_PASSWORD for an authenticated ArangoDB):
 *
 *   KEYCLOAK_TEST_URL=http://127.0.0.1:8180 ARANGO_TEST_URL=http://127.0.0.1:8531 \
 *   npx jest __tests__/integration/keycloak-admin-api.test.js
 *
 * The suite owns a THROWAWAY realm (genie-keycloak-it) and a throwaway
 * database (genie_keycloak_admin_test): both are stale-dropped with the
 * result checked, created fresh, and dropped again in afterAll — the same
 * lifecycle discipline as the sibling ArangoDB suites (./helpers/arango.js).
 * A parallel run against the same server fails loudly on the checked
 * stale-drop instead of racing silently.
 */

jest.mock('ioredis', () => require('../mocks/ioredis'));

// The provisioning service loads with the proxy service (deleteUser evicts
// its cache); the reactivation gate it carries is not exercised here.
jest.mock('../../../shared-lib/keycloak-auth-service', () => ({
  checkUserStatusInKeycloak: jest.fn().mockResolvedValue({ active: false, disabled: true })
}));

// The services reach the database through the shared barrel; this suite
// hands them the REAL throwaway database through a holder the mock closes
// over (same trick as user-provisioning.db.test.js: the mock's spec text
// and the services' require resolve to the same mapped path). The minter
// and the tombstone digest are part of the contract under test — their
// REAL implementations are re-exported, deep-required so the barrel's
// heavy members never load.
let mockTestDb = null;
jest.mock(
  '../../shared-lib',
  () => ({
    logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
    dbService: {
      getConnection: jest.fn(async () => mockTestDb)
    },
    erasureTombstoneKey: require('../../../shared/lib/erasure-tombstone').erasureTombstoneKey,
    createClientCredentialsMinter: require('../../../shared/lib/client-credentials').createClientCredentialsMinter
  }),
  { virtual: true }
);

const {
  WAIT_BUDGET_MS,
  HOOK_TIMEOUT_MS,
  authHeader,
  recreateDatabase,
  dropDatabase,
  databaseConfig
} = require('./helpers/arango');
const { randomUUID } = require('crypto');
const os = require('os');
const path = require('path');

const KEYCLOAK_TEST_URL = process.env.KEYCLOAK_TEST_URL;
const ARANGO_TEST_URL = process.env.ARANGO_TEST_URL;
const ADMIN_USER = process.env.KEYCLOAK_TEST_ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.KEYCLOAK_TEST_ADMIN_PASSWORD || 'admin';
const ARANGO_USER = process.env.ARANGO_TEST_USER || '';
const ARANGO_PASSWORD = process.env.ARANGO_TEST_PASSWORD || '';

const REALM = 'genie-keycloak-it';
const DB_NAME = 'genie_keycloak_admin_test';
const PROXY_CLIENT_ID = 'genie-proxy-client';
const ROPC_CLIENT_ID = 'genie-it-ropc';
const ROPC_CLIENT_SECRET = `ropc-${randomUUID()}`;
const ALICE = { username: 'it-alice', email: 'alice@example.org', firstName: 'Alice', lastName: 'Initial' };
const BOB = { username: 'it-bob', email: 'bob@example.org', firstName: 'Bob', lastName: 'Other' };
// A THIRD user for the Account-API describe: the deleteUser flow deletes
// its Keycloak user FOR REAL, so the erasure fixture (alice) cannot also
// be the profile-update fixture.
const CAROL = { username: 'it-carol', email: 'carol@example.org', firstName: 'Carol', lastName: 'Profile' };
const USER_PASSWORD = 'it-Suppose-Only-9';

// The default client scopes the genie-proxy-client needs on KC 26.x:
// `service_account` carries the service account's realm roles, and
// `kc-admin-api` puts the admin URL in the token's `aud` — without it
// EVERY admin call from a custom service client answers 401 (measured
// live on 26.8.2, see configs/keycloak/genie-realm.yaml). The rest is
// the server's default set.
const PROXY_CLIENT_SCOPES = [
  'service_account',
  'kc-admin-api',
  'web-origins',
  'acr',
  'roles',
  'profile',
  'basic',
  'email'
];
const PROXY_SA_ROLES = ['query-users', 'view-users', 'manage-users', 'view-realm', 'manage-realm'];

const describeWithServices = KEYCLOAK_TEST_URL && ARANGO_TEST_URL ? describe : describe.skip;

// The ArangoDB lifecycle calls carry the same credentials the driver does.
const AUTH = authHeader(ARANGO_USER, ARANGO_PASSWORD);

async function pollUntilReady() {
  // A Keycloak service container is RUNNING long before it serves: the
  // master realm's well-known document is the readiness signal (bounded,
  // like the ArangoDB wait in ./helpers/arango.js).
  const deadline = Date.now() + WAIT_BUDGET_MS;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${KEYCLOAK_TEST_URL}/realms/master/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(Math.max(0, deadline - Date.now()))
      });
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Keycloak at ${KEYCLOAK_TEST_URL} did not answer within ${WAIT_BUDGET_MS}ms: ${lastError?.message}`);
}

async function masterAdminToken() {
  const body = new URLSearchParams({
    grant_type: 'password',
    client_id: 'admin-cli',
    username: ADMIN_USER,
    password: ADMIN_PASSWORD
  });
  const response = await fetch(`${KEYCLOAK_TEST_URL}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(WAIT_BUDGET_MS)
  });
  if (!response.ok) {
    throw new Error(`minting the master admin token failed: HTTP ${response.status} ${await response.text()}`);
  }
  return (await response.json()).access_token;
}

// One admin-API helper for the whole bootstrap: method, realm-relative
// path, JSON body in, parsed body out, non-ok = loud failure with the
// body (an intermediate proxy answering 502 must not surface as a
// TypeError on `.access_token`). The master token lives only 60s (the
// deployment's default lifespan) while the bootstrap spans up to the
// whole hook budget — a 401 re-mints ONCE and retries, the same
// lazy-refresh the BFF's own minter applies to its service account.
let masterToken;

async function adminApi(method, pathSuffix, body) {
  async function callOnce(token) {
    const response = await fetch(`${KEYCLOAK_TEST_URL}/admin/realms/${REALM}${pathSuffix}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(WAIT_BUDGET_MS)
    });
    const text = await response.text();
    return { ok: response.ok, status: response.status, text };
  }
  let result = await callOnce(masterToken);
  if (result.status === 401) {
    masterToken = await masterAdminToken();
    result = await callOnce(masterToken);
  }
  if (!result.ok) {
    throw new Error(`admin ${method} ${pathSuffix} failed: HTTP ${result.status} ${result.text.slice(0, 200)}`);
  }
  return result.text ? JSON.parse(result.text) : null;
}

describeWithServices('the Keycloak admin/account contract (against a real Keycloak)', () => {
  let keycloakProxyService;
  let db;
  let aliceId;
  let carolId;
  let tmpUploadDir;
  let erasureTombstoneKey;
  let savedEnv;

  beforeAll(async () => {
    await Promise.all([pollUntilReady(), recreateDatabase(ARANGO_TEST_URL, DB_NAME, AUTH)]);
    masterToken = await masterAdminToken();

    // --- realm bootstrap (checked stale-drop first, like the DB) ---
    const dropped = await fetch(`${KEYCLOAK_TEST_URL}/admin/realms/${REALM}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${masterToken}` },
      signal: AbortSignal.timeout(WAIT_BUDGET_MS)
    });
    if (!dropped.ok && dropped.status !== 404) {
      throw new Error(
        `dropping a stale ${REALM} failed (HTTP ${dropped.status}) — remove it by hand on ${KEYCLOAK_TEST_URL} and re-run this suite.`
      );
    }
    await fetch(`${KEYCLOAK_TEST_URL}/admin/realms`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${masterToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ realm: REALM, enabled: true, registrationAllowed: false }),
      signal: AbortSignal.timeout(WAIT_BUDGET_MS)
    }).then(async (r) => {
      if (!r.ok) throw new Error(`creating ${REALM} failed: HTTP ${r.status} ${await r.text()}`);
    });

    // --- the genie-proxy-client, the production shape (see the realm yaml) ---
    const proxySecret = `proxy-${randomUUID()}`;
    await adminApi('POST', '/clients', {
      clientId: PROXY_CLIENT_ID,
      enabled: true,
      protocol: 'openid-connect',
      publicClient: false,
      standardFlowEnabled: false,
      directAccessGrantsEnabled: false,
      implicitFlowEnabled: false,
      serviceAccountsEnabled: true,
      secret: proxySecret
    });
    const [proxyClient] = await adminApi('GET', `/clients?clientId=${PROXY_CLIENT_ID}`);
    const scopes = await adminApi('GET', '/client-scopes');
    const scopeIds = Object.fromEntries(scopes.map((s) => [s.name, s.id]));
    for (const scope of PROXY_CLIENT_SCOPES) {
      if (!scopeIds[scope]) {
        throw new Error(`the server does not ship the '${scope}' default client scope (KC version drift)`);
      }
      // The association route is a PUT (204), not a POST (404).
      await adminApi('PUT', `/clients/${proxyClient.id}/default-client-scopes/${scopeIds[scope]}`);
    }

    // The service account carries the realm-management roles the proxy
    // needs (the yaml's service-account-genie-proxy-client entry).
    const [saUser] = await adminApi('GET', `/users?username=service-account-${PROXY_CLIENT_ID}`);
    const [realmManagement] = await adminApi('GET', '/clients?clientId=realm-management');
    const rmRoles = await adminApi('GET', `/clients/${realmManagement.id}/roles`);
    const wanted = rmRoles.filter((r) => PROXY_SA_ROLES.includes(r.name));
    if (wanted.length !== PROXY_SA_ROLES.length) {
      throw new Error(
        `realm-management is missing roles: ${PROXY_SA_ROLES.filter((n) => !wanted.some((w) => w.name === n)).join(', ')}`
      );
    }
    // The client-roles route names the realm-management client by UUID,
    // not by literal name (POST .../role-mappings/clients/{client-uuid}).
    await adminApi('POST', `/users/${saUser.id}/role-mappings/clients/${realmManagement.id}`, wanted);

    // --- the ROPC client (direct grants ON — throwaway realm, CI-only) ---
    await adminApi('POST', '/clients', {
      clientId: ROPC_CLIENT_ID,
      enabled: true,
      protocol: 'openid-connect',
      publicClient: false,
      standardFlowEnabled: false,
      directAccessGrantsEnabled: true,
      implicitFlowEnabled: false,
      serviceAccountsEnabled: false,
      secret: ROPC_CLIENT_SECRET
    });

    // --- the two users ---
    async function createUser(user) {
      await adminApi('POST', '/users', {
        username: user.username,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        enabled: true,
        emailVerified: true,
        credentials: [{ type: 'password', value: USER_PASSWORD, temporary: false }]
      });
      const [created] = await adminApi('GET', `/users?username=${user.username}`);
      return created.id;
    }
    aliceId = await createUser(ALICE);
    await createUser(BOB);
    carolId = await createUser(CAROL);

    // --- stage the env the service reads, THEN load it ---
    // The proxy service reads KEYCLOAK_URL/REALM at load and the minter's
    // endpoints lazily; the profile service singleton mkdirs UPLOAD_DIR at
    // construction. Everything must stand before the first require. The
    // staged keys are saved and restored in afterAll: files in one jest
    // worker share env, and a later file in the same run must not inherit
    // the throwaway realm's wiring.
    savedEnv = Object.fromEntries(
      ['KEYCLOAK_URL', 'KEYCLOAK_REALM', 'KEYCLOAK_PROXY_CLIENT_ID', 'KEYCLOAK_PROXY_CLIENT_SECRET', 'UPLOAD_DIR'].map(
        (key) => [key, process.env[key]]
      )
    );
    process.env.KEYCLOAK_URL = KEYCLOAK_TEST_URL;
    process.env.KEYCLOAK_REALM = REALM;
    process.env.KEYCLOAK_PROXY_CLIENT_ID = PROXY_CLIENT_ID;
    process.env.KEYCLOAK_PROXY_CLIENT_SECRET = proxySecret;
    tmpUploadDir = path.join(os.tmpdir(), `genie-keycloak-it-uploads-${randomUUID()}`);
    process.env.UPLOAD_DIR = tmpUploadDir;

    ({ erasureTombstoneKey } = require('../../../shared/lib/erasure-tombstone'));
    const { Database } = require('arangojs');
    db = new Database(databaseConfig(ARANGO_TEST_URL, DB_NAME, ARANGO_USER, ARANGO_PASSWORD));
    await db.collection('users').create({ type: 2 });
    mockTestDb = db;

    keycloakProxyService = require('../../src/host/identity/keycloak-proxy-service');
    // The real adapters over the real database (the composition root's
    // wiring), and a REAL local-fs file store over the tmp upload dir so
    // the erasure's uploads cleanup answers false honestly.
    keycloakProxyService.setStoreFactories({
      createUserDirectory: require('../../src/adapters/arangodb/user-directory').createUserDirectory,
      createUserDeletionStore: require('../../src/adapters/arangodb/user-deletion-store').createUserDeletionStore
    });
    const userProfileService = require('../../src/host/identity/user-profile-service');
    userProfileService.setConnectors({
      fileStore: require('../../src/adapters/local-fs/file-store').createFileStore({
        uploadDir: tmpUploadDir,
        logger: { info() {}, warn() {}, debug() {} }
      }),
      profileStore: require('../../src/adapters/arangodb/user-profile-store').createUserProfileStore({
        getDb: () => db
      })
    });
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    for (const [key, value] of Object.entries(savedEnv || {})) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    try {
      // A fresh mint: the bootstrap token is long dead by the time the
      // suite ends (60s lifespan), and the throwaway realm must not
      // outlive the run.
      masterToken = await masterAdminToken();
      await fetch(`${KEYCLOAK_TEST_URL}/admin/realms/${REALM}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${masterToken}` },
        signal: AbortSignal.timeout(WAIT_BUDGET_MS)
      });
    } finally {
      try {
        await dropDatabase(ARANGO_TEST_URL, DB_NAME, AUTH);
      } finally {
        if (db) db.close();
      }
    }
  }, HOOK_TIMEOUT_MS);

  beforeEach(async () => {
    await db.collection('users').truncate();
  });

  async function seedUser(key, { sub, issSub, email = 'seed@example.org', name = 'Seed User' } = {}) {
    await db.collection('users').save({
      _key: key,
      sub: sub ?? null,
      iss_sub: issSub ?? null,
      iss: issSub ? issSub.split('#')[0] : null,
      email,
      name,
      roles: ['user'],
      active: true,
      deleted: false
    });
  }

  const read = async (key) => {
    const cursor = await db.query(`FOR u IN users FILTER u._key == ${JSON.stringify(key)} RETURN u`);
    return cursor.next();
  };

  // A user token through the ROPC client (the throwaway realm's only
  // direct-grant client; the production realm has none — this is the
  // suite's own instrument, not a production shape).
  async function userToken(username) {
    const body = new URLSearchParams({
      grant_type: 'password',
      client_id: ROPC_CLIENT_ID,
      client_secret: ROPC_CLIENT_SECRET,
      username,
      password: USER_PASSWORD,
      scope: 'openid'
    });
    const response = await fetch(`${KEYCLOAK_TEST_URL}/realms/${REALM}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(WAIT_BUDGET_MS)
    });
    if (!response.ok) {
      throw new Error(`ROPC grant for ${username} failed: HTTP ${response.status} ${await response.text()}`);
    }
    return (await response.json()).access_token;
  }

  describe('the service-account minter', () => {
    it('mints a token the real admin API accepts', async () => {
      const token = await keycloakProxyService.getServiceAccountToken();
      expect(token).toBeTruthy();
      const response = await fetch(`${KEYCLOAK_TEST_URL}/admin/realms/${REALM}/users?max=1`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(WAIT_BUDGET_MS)
      });
      // The kc-admin-api default client scope is part of this contract:
      // without it the mint itself succeeds and EVERY admin call 401s
      // (measured live on 26.8.2).
      expect(response.status).toBe(200);
    });
  });

  describe('deleteUser (the real erasure flow)', () => {
    it('deletes the Keycloak user and erases the ArangoDB document', async () => {
      const issSub = `https://keycloak.example/realms/${REALM}#${aliceId}`;
      await seedUser('alice-doc', { sub: aliceId, issSub });

      const result = await keycloakProxyService.deleteUser('alice-doc');
      expect(result).toEqual({ filesDeletionFailed: false });

      // The user is gone from Keycloak FOR REAL — the admin API (the
      // master token, not the service account) answers 404.
      const response = await fetch(`${KEYCLOAK_TEST_URL}/admin/realms/${REALM}/users/${aliceId}`, {
        headers: { Authorization: `Bearer ${masterToken}` },
        signal: AbortSignal.timeout(WAIT_BUDGET_MS)
      });
      expect(response.status).toBe(404);

      // The ArangoDB document carries the erasure: the PII nulled, the
      // identity replaced by the tombstone digest.
      const doc = await read('alice-doc');
      expect(doc.deleted).toBe(true);
      expect(doc.email).toBeNull();
      expect(doc.name).toBeNull();
      expect(doc.sub).toBeNull();
      expect(doc.iss_sub).toBeNull();
      expect(doc.erased_key).toBe(erasureTombstoneKey(issSub));
    });

    it('tolerates a Keycloak user that is already gone and still erases', async () => {
      // A sub that names no real Keycloak user: the DELETE hits the real
      // server and collects a REAL 404, which the tolerance branch must
      // absorb while the ArangoDB erasure still runs.
      await seedUser('ghost-doc', {
        sub: 'no-such-uuid',
        issSub: `https://keycloak.example/realms/${REALM}#no-such-uuid`
      });

      const result = await keycloakProxyService.deleteUser('ghost-doc');
      expect(result).toEqual({ filesDeletionFailed: false });

      const doc = await read('ghost-doc');
      expect(doc.deleted).toBe(true);
      expect(doc.email).toBeNull();
      expect(doc.iss_sub).toBeNull();
    });

    it('skips the Keycloak call for a never-provisioned user and erases', async () => {
      await seedUser('fresh-doc');

      const result = await keycloakProxyService.deleteUser('fresh-doc');
      expect(result).toEqual({ filesDeletionFailed: false });

      const doc = await read('fresh-doc');
      expect(doc.deleted).toBe(true);
      expect(doc.email).toBeNull();
    });
  });

  describe('updateOwnProfile (the Account API)', () => {
    it('persists a field change through the user token', async () => {
      const token = await userToken(CAROL.username);
      await keycloakProxyService.updateOwnProfile(token, { firstName: 'AliceIt' });

      const user = await adminApi('GET', `/users/${carolId}`);
      expect(user.firstName).toBe('AliceIt');
    });

    it('keeps the fields the JIT update does not name', async () => {
      const token = await userToken(CAROL.username);
      await keycloakProxyService.updateOwnProfile(token, { firstName: 'AlicePartial' });

      const user = await adminApi('GET', `/users/${carolId}`);
      // The service updates JIT fields only; the Account API update is a
      // POST of the FULL representation, so a naive writer that posted the
      // JIT fields alone would be refused outright — and one that dropped
      // the merge would silently wipe the fields it did not name. The
      // suite pins the preservation through the real server.
      expect(user.email).toBe(CAROL.email);
      expect(user.lastName).toBe(CAROL.lastName);
    });

    it('maps a duplicate email to the typed 409 error', async () => {
      const token = await userToken(CAROL.username);
      await expect(keycloakProxyService.updateOwnProfile(token, { email: BOB.email })).rejects.toMatchObject({
        status: 409,
        message: 'Conflict in Keycloak operation (e.g. duplicate email)'
      });
    });
  });
});
