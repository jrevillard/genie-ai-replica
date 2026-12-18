'use strict';

/**
 * The provisioning lookups must name ONE document: the soft-deleted
 * document the reactivation gate decides on, and the legacy document (one
 * carrying no `iss_sub`) a sign-in migrates. Both were read as "the first
 * match" — with duplicates, the document read was arbitrary (#2603).
 *
 * The unit suite pins the fix on the QUERY TEXT. That proves the statement
 * says `SORT u._key` and `LIMIT 1`; it cannot prove the ENGINE accepts the
 * statement, nor that the engine's ordering is the one the fix assumes. This
 * file runs the service's own statements against a real ArangoDB: a
 * duplicate legacy pair, a duplicate soft-deleted pair, and a clean
 * provision that executes every statement of the path once.
 *
 * The duplicate pairs are seeded in DESCENDING `_key` order, so the case
 * fails when the fix is reverted: an index-less collection answers a
 * FILTERED scan in insertion order, and the first match would then be the
 * highest-keyed document of the pair.
 *
 * It is SKIPPED unless ARANGO_TEST_URL points at a database
 * (ARANGO_TEST_USER / ARANGO_TEST_PASSWORD for an authenticated one):
 *
 *   ARANGO_TEST_URL=http://127.0.0.1:8529 npx jest __tests__/integration
 *
 * The lifecycle — wait for the server, own throwaway database, drop it —
 * lives in ./helpers/arango.js.
 */

jest.mock('dotenv', () => ({ config: jest.fn() }));

// The service reaches the database through the shared dbService; this suite
// hands it THIS database — the real one — instead of a stub. The handle is
// created in beforeAll, after the module is loaded, so it is read through
// a holder the mock closes over.
let mockTestDb = null;
jest.mock(
  '../../shared-lib',
  () => ({
    logger: {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn()
    },
    dbService: {
      getConnection: jest.fn(async () => mockTestDb)
    },
    erasureTombstoneKey: require('../../../shared/lib/erasure-tombstone').erasureTombstoneKey
  }),
  { virtual: true }
);

// The cache eviction broadcasts over Redis (#1443) — mock the client so no
// suite opens a real connection handle.
jest.mock('ioredis', () => require('../mocks/ioredis'));

// The reactivation gate consults Keycloak, and this suite drives the path
// where the gate REFUSES: Keycloak does not confirm the account, so the
// document the lookup PICKED is what the service answers with. (The
// fail-closed branches of the gate are covered by the unit suite.)
jest.mock('../../../shared-lib/keycloak-auth-service', () => ({
  checkUserStatusInKeycloak: jest.fn().mockResolvedValue({ active: false, disabled: true })
}));

const {
  WAIT_BUDGET_MS,
  HOOK_TIMEOUT_MS,
  authHeader,
  waitForServer,
  recreateDatabase,
  dropDatabase,
  databaseConfig
} = require('./helpers/arango');

const TEST_URL = process.env.ARANGO_TEST_URL;
const TEST_USER = process.env.ARANGO_TEST_USER || '';
const TEST_PASSWORD = process.env.ARANGO_TEST_PASSWORD || '';
const DB_NAME = 'genie_user_provisioning_test';

// The HTTP calls (creating a database, creating a collection) carry the
// same credentials the driver does.
const AUTH = authHeader(TEST_USER, TEST_PASSWORD);

const describeWithDatabase = TEST_URL ? describe : describe.skip;

const ISS = 'http://localhost:8080/realms/genie';
const LEGACY_ISS_SUB = `${ISS}#legacy-user`;
const DELETED_ISS_SUB = `${ISS}#deleted-user`;
const FRESH_ISS_SUB = `${ISS}#fresh-user`;

/**
 * The decoded token the service reads. The three cases carry a DIFFERENT
 * identity: the service caches a provision per `iss_sub`, and a shared one
 * would let one case's result answer the next.
 */
function token(issSub, overrides = {}) {
  return {
    iss_sub: issSub,
    iss: ISS,
    sub: issSub.split('#')[1],
    email: 'legacy@example.org',
    name: 'Legacy User',
    email_verified: true,
    realm_access: { roles: ['user'] },
    ...overrides
  };
}

describeWithDatabase('the provisioning lookups (against a real ArangoDB)', () => {
  let db;
  let userProvisioningService;

  beforeAll(async () => {
    // The CI service container is RUNNING long before ArangoDB serves:
    // the suite waits for the server, not for the container.
    await waitForServer(TEST_URL, AUTH, WAIT_BUDGET_MS);
    // Loaded HERE and not at the top of the file: a SKIPPED suite must
    // not open a connection, and the driver keeps one open until it is
    // closed.
    const { Database } = require('arangojs');
    userProvisioningService = require('../../src/host/identity/user-provisioning-service');
    // The composition root injects the connector factories; the suite injects
    // the real adapters against the database it opened (the unit suite's
    // shape).
    userProvisioningService.setAdapterFactories({
      createRedisCacheClient: require('../../src/adapters/redis/cache-client').createRedisCacheClient,
      createUserDeletionStore: require('../../src/adapters/arangodb/user-deletion-store').createUserDeletionStore,
      createUserProvisioningStore: require('../../src/adapters/arangodb/user-provisioning-store')
        .createUserProvisioningStore
    });
    // The database is created over the HTTP API (arangojs 8's Database
    // binds to an existing one) and dropped in afterAll: a database
    // left behind by an interrupted run is dropped first, both halves
    // checked (the shared helper).
    await recreateDatabase(TEST_URL, DB_NAME, AUTH);
    db = new Database(databaseConfig(TEST_URL, DB_NAME, TEST_USER, TEST_PASSWORD));
    await db.collection('users').create({ type: 2 });
    mockTestDb = db;
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    // The database is dropped over the HTTP API (arangojs 8's Database
    // binds to an existing one).
    try {
      await dropDatabase(TEST_URL, DB_NAME, AUTH);
    } finally {
      // The driver's connection is closed: an open one keeps the test
      // process alive after the run — closed even when the drop fails.
      if (db) {
        db.close();
      }
    }
  }, HOOK_TIMEOUT_MS);

  beforeEach(async () => {
    // The service caches the provisioned document per identity and holds
    // its own database handle: both are cleared between the cases.
    userProvisioningService._reset();
    await db.collection('users').truncate();
  });

  /**
   * The documents a case starts from. The `_key`s are explicit and their
   * order is the one the fix relies on: `SORT u._key` orders them
   * lexicographically, so 'legacy-a' is the lowest of the pair.
   */
  async function seed(documents) {
    await db.collection('users').saveAll(documents);
  }

  const read = async (key) => {
    const cursor = await db.query(`FOR u IN users FILTER u._key == ${JSON.stringify(key)} RETURN u`);
    return cursor.next();
  };

  it('migrates the LOWEST-keyed legacy document of a duplicate pair', async () => {
    // Two legacy documents — no `iss_sub` — sharing one email. The
    // sparse index on `iss_sub` does not cover them, so both match the
    // lookup and the pick must be the same document on every run.
    //
    // The pair is seeded in DESCENDING `_key` order on purpose. The
    // collection carries no index here (the production unique index on
    // `iss_sub` is what makes the duplicate pair impossible in the first
    // place), and ArangoDB answers a FILTERED scan of an index-less
    // collection in INSERTION order. Seeded the other way round, the
    // first match and the lowest `_key` would be the same document, and
    // the case would pass with the fix reverted — proving nothing. This
    // way, only the ORDER the fix installs can produce 'legacy-a'.
    await seed([
      { _key: 'legacy-b', email: 'legacy@example.org', iss_sub: null, deleted: false, name: 'B' },
      { _key: 'legacy-a', email: 'legacy@example.org', iss_sub: null, deleted: false, name: 'A' }
    ]);

    const provisioned = await userProvisioningService.provisionUser(token(LEGACY_ISS_SUB));

    // The migrated document is the LOWEST one, and only it carries the
    // identity: the other document of the pair is left untouched.
    expect(provisioned._key).toBe('legacy-a');
    expect((await read('legacy-a')).iss_sub).toBe(LEGACY_ISS_SUB);
    expect((await read('legacy-b')).iss_sub).toBeNull();
  });

  it('names the LOWEST-keyed soft-deleted document of a duplicate pair', async () => {
    // Two soft-deleted documents sharing one identity. The unique index
    // on `iss_sub` exists only on the migrated tier, so a deployment
    // without it can hold the pair — and the gate must then decide on a
    // NAMED document, not on whichever one the store returns first.
    // Seeded in descending `_key` order, for the reason the case above
    // states.
    await seed([
      { _key: 'deleted-b', iss_sub: DELETED_ISS_SUB, email: 'gone@example.org', deleted: true },
      { _key: 'deleted-a', iss_sub: DELETED_ISS_SUB, email: 'gone@example.org', deleted: true }
    ]);

    // No email in the token: the legacy migration is skipped, so the
    // soft-deleted lookup is the only read on this path. Keycloak does
    // not confirm the account, so the gate refuses and answers with the
    // document it PICKED.
    const refused = await userProvisioningService.provisionUser(token(DELETED_ISS_SUB, { email: null }));

    expect(refused._key).toBe('deleted-a');
    expect(refused.deleted).toBe(true);
  });

  it('executes every statement of a clean provision against the engine', async () => {
    // No duplicate and no deleted document: the path runs the tombstone
    // lookup, the legacy lookup, the soft-deleted lookup and the UPSERT.
    // An engine-invalid statement (a SORT clause where the grammar
    // forbids it) fails here — the unit suite, which only reads the
    // query text, would stay green.
    await seed([{ _key: 'other-user', email: 'other@example.org', iss_sub: null, deleted: false }]);

    const provisioned = await userProvisioningService.provisionUser(
      token(FRESH_ISS_SUB, { email: 'fresh@example.org' })
    );

    expect(provisioned.iss_sub).toBe(FRESH_ISS_SUB);
    expect(provisioned.deleted).toBe(false);
    const cursor = await db.query('FOR u IN users FILTER u.iss_sub == @iss RETURN u', {
      iss: FRESH_ISS_SUB
    });
    const found = await cursor.next();
    expect(found._key).toBe(provisioned._key);
  });
});
