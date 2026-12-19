'use strict';

const { randomUUID } = require('crypto');
const { assertPort } = require('../../domain/port-check');
const { logger, dbService, erasureTombstoneKey } = require('../../../shared-lib');
// The canonical ArangoDB absence rule, kept as its own import: it is a pure
// predicate with no dependency on the barrel's heavy members.
const { isExpectedAbsence } = require('../../../shared-lib/arango-absence');
// The connector factories (redis cache-client, user-deletion-store,
// user-provisioning-store) are injected by the composition root (main.js)
// via setAdapterFactories.
let _adapterFactories = null;

/**
 * Inject the connector factories (the composition root does this).
 * @param {Object} deps
 * @param {Function} deps.createRedisCacheClient
 * @param {Function} deps.createUserDeletionStore
 * @param {Function} deps.createUserProvisioningStore
 */
function setAdapterFactories({ createRedisCacheClient, createUserDeletionStore, createUserProvisioningStore }) {
  for (const [name, fn] of Object.entries({
    createRedisCacheClient,
    createUserDeletionStore,
    createUserProvisioningStore
  })) {
    if (typeof fn !== 'function') throw new TypeError(`UserProvisioningService: ${name} must be a function`);
  }
  _adapterFactories = { createRedisCacheClient, createUserDeletionStore, createUserProvisioningStore };
}

function adapterFactories() {
  if (!_adapterFactories) throw new Error('UserProvisioningService: connector factories were not injected');
  return _adapterFactories;
}
const keycloakAuthService = require('../../../shared-lib/keycloak-auth-service');

/**
 * User Provisioning Service — JIT user provisioning via ArangoDB UPSERT
 *
 * Creates or updates a user record in ArangoDB on each successful
 * Keycloak authentication. Uses atomic UPSERT to prevent duplicates.
 *
 * An in-memory cache avoids re-running the UPSERT write on every
 * authenticated request. A cache hit is revalidated before it is served:
 * the JWT claims are compared against the cached profile (a Keycloak
 * profile change must land on the next request, not within the TTL) and
 * one indexed read detects an out-of-band soft-delete of the underlying
 * document (reactivation must never be served from a stale copy).
 *
 * Reactivation is gated on Keycloak itself (#1438): a soft-deleted user is
 * only re-activated when Keycloak — the authoritative source of account
 * state — reports the account enabled, so an admin disable is not silently
 * undone by a still-valid JWT from another device.
 *
 * Cache evictions are broadcast over Redis pub/sub (#1443) so a scaled-out
 * backend does not keep serving a pre-erasure profile from another
 * replica's cache for the remainder of the TTL. It reuses the Redis
 * instance the translation cache already uses (TRANSLATION_CACHE_* vars);
 * a Redis outage degrades to the pre-existing behavior — a local-only
 * eviction bounded by the TTL.
 */

/** In-memory cache: iss_sub → { user, expiresAt } */
const _cache = new Map();
const CACHE_TTL_MS = 60_000;

/** Pub/sub channel carrying iss_sub eviction broadcasts between replicas. */
const INVALIDATION_CHANNEL = 'user-provisioning:invalidate';

let _publisher = null;
let _subscriber = null;
let _pubsubStarted = false;

/** Identifies this replica in invalidation envelopes so a client drops its own loopback delivery. */
const INSTANCE_ID = randomUUID();

/**
 * Bumped on every cache eviction. A provision that started before an eviction
 * (e.g. the GDPR erasure's) must not re-cache its pre-eviction result after
 * the eviction — the epoch check at cache-write time discards it, so the next
 * request re-provisions against the post-eviction state.
 */
let _cacheEpoch = 0;

/** In-flight locks: iss_sub → Promise — prevents concurrent upserts for the same user */
const _locks = new Map();

/**
 * Memoized connection proxy for the per-request revalidation read.
 * dbService.getConnection re-runs a health-check query on every call;
 * the returned proxy is self-healing, so it is held here instead —
 * the hot path then costs exactly one query per revalidation.
 */
let _dbPromise = null;
let _lastRevalWarnAt = 0;

function getDb() {
  if (!_dbPromise) {
    _dbPromise = dbService.getConnection('default').catch((err) => {
      _dbPromise = null; // allow the next call to retry
      throw err;
    });
  }
  return _dbPromise;
}

/**
<<<<<<< HEAD
 * The per-handle connector cache both store ports share: ONE WeakMap per
 * port (a fresh handle in a test or a reconnect gets its own), the factory
 * called once per handle, the port shape checked when it is wired (the
 * sibling services' lifecycle).
 */
function storeFor(db, cache, factory, portName, methods) {
  let store = cache.get(db);
  if (!store) {
    store = factory({ getDb: () => db });
    assertPort(store, portName, methods);
    cache.set(db, store);
=======
 * The user-deletion-store port's connector, one per resolved Arango handle
 * (a WeakMap, so a fresh handle in a test or a reconnect gets its own) and
 * shape-checked when it is wired (the sibling services' lifecycle).
 */
const USER_DELETION_STORE_METHODS = [
  'findErasedTombstone',
  'isSoftDeleted',
  'findSoftDeletedUser',
  'removeUser',
  'markDeleted'
];
let _deletionStores = new WeakMap();

function deletionStoreFor(db) {
  let store = _deletionStores.get(db);
  if (!store) {
    store = adapterFactories().createUserDeletionStore({ getDb: () => db });
    assertPort(store, 'user-deletion-store', USER_DELETION_STORE_METHODS);
    _deletionStores.set(db, store);
>>>>>>> origin/main
  }
  return store;
}

<<<<<<< HEAD
/** The user-deletion-store port's connector, one per resolved Arango handle. */
const USER_DELETION_STORE_METHODS = ['findErasedTombstone', 'isSoftDeleted', 'removeUser', 'markDeleted'];
let _deletionStores = new WeakMap();

function deletionStoreFor(db) {
  return storeFor(
    db,
    _deletionStores,
    (deps) => adapterFactories().createUserDeletionStore(deps),
    'user-deletion-store',
    USER_DELETION_STORE_METHODS
  );
}

/** The user-provisioning-store port's connector, one per resolved Arango handle. */
const USER_PROVISIONING_STORE_METHODS = [
  'findByIdentity',
  'findLegacyUserByEmail',
  'adoptLegacyUser',
  'saveProvisionedUser'
];
let _provisioningStores = new WeakMap();

function provisioningStoreFor(db) {
  return storeFor(
    db,
    _provisioningStores,
    (deps) => adapterFactories().createUserProvisioningStore(deps),
    'user-provisioning-store',
    USER_PROVISIONING_STORE_METHODS
  );
}

/**
 * Profile fields the write derives from the JWT claims.
=======
/**
 * The user-provisioning-store port's connector, one per resolved Arango handle
 * (a WeakMap, like the deletion store's) and shape-checked when it is wired.
 */
const USER_PROVISIONING_STORE_METHODS = ['findLegacyUserByEmail', 'adoptLegacyUser', 'saveProvisionedUser'];
let _provisioningStores = new WeakMap();

function provisioningStoreFor(db) {
  let store = _provisioningStores.get(db);
  if (!store) {
    store = adapterFactories().createUserProvisioningStore({ getDb: () => db });
    assertPort(store, 'user-provisioning-store', USER_PROVISIONING_STORE_METHODS);
    _provisioningStores.set(db, store);
  }
  return store;
}

/**
 * Profile fields the UPSERT derives from the JWT claims.
>>>>>>> origin/main
 */
function profileFromToken(decodedToken) {
  return {
    email: decodedToken.email || null,
    name: decodedToken.name || decodedToken.preferred_username || null,
    emailVerified: decodedToken.email_verified || false,
    roles: decodedToken.realm_access?.roles || []
  };
}

/**
 * Whether the cached user document still matches the token's claims.
 * A mismatch means Keycloak state changed out-of-band after the copy
 * was cached. Roles are compared order-insensitively (their order in
 * the token is not contractually stable) and exactly (no multiset
 * collapses).
 */
function profileMatches(cachedUser, decodedToken) {
  const expected = profileFromToken(decodedToken);
  const cachedRoles = cachedUser.roles || [];
  const sortedExpected = [...expected.roles].sort();
  const sortedCached = [...cachedRoles].sort();
  return (
    expected.email === cachedUser.email &&
    expected.name === cachedUser.name &&
    expected.emailVerified === cachedUser.emailVerified &&
    sortedExpected.length === sortedCached.length &&
    sortedExpected.every((role, index) => role === sortedCached[index])
  );
}

/** Bound on how long the per-request revalidation may delay a cache hit. */
const REVALIDATION_TIMEOUT_MS = 3000;

/**
 * Warn about a revalidation fail-open, at most once per TTL window so a
 * degraded database does not put a warn line on every authenticated request.
 */
function warnRevalidationThrottled(message) {
  if (Date.now() - _lastRevalWarnAt > CACHE_TTL_MS) {
    _lastRevalWarnAt = Date.now();
    logger.warn(`[UserProvisioning] Soft-delete revalidation ${message}`);
  }
}

/**
 * Whether the document a cached copy points at has been soft-deleted
 * out-of-band. Looked up by the cached document's _key (which survives a
 * GDPR erasure) but matches only in-place soft-deletes: an erasure nulls
 * iss_sub, and re-provisioning an erased identity would re-materialize
 * the erasure, so the cached copy is served for it. On a failure — or a
 * revalidation (connection + query) that outlives REVALIDATION_TIMEOUT_MS —
 * the cached copy is served: a cache hit previously required no DB access
 * at all, and the entry expires with the TTL anyway.
 */
async function isSoftDeleted(cachedUser) {
  let timer;
  // Distinct from the boolean outcomes so a deadline win is never confused
  // with a "not deleted" answer
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve('deadline'), REVALIDATION_TIMEOUT_MS);
  });
  try {
    const work = (async () => {
      const db = await getDb();
      return deletionStoreFor(db).isSoftDeleted(cachedUser._key);
    })();
    const outcome = await Promise.race([work, deadline]);
    if (outcome === 'deadline') {
      // A DB consistently slower than the deadline fail-opens here; say so
      // (rate-limited like the failure path) so the latency and the stale
      // copies are traceable in the logs
      warnRevalidationThrottled(
        `timed out after ${REVALIDATION_TIMEOUT_MS}ms, serving cached copy for user document ${cachedUser._key}`
      );
      return false;
    }
    return outcome;
  } catch (err) {
    // Fail open (bounded by the TTL) — but warn at most once per TTL so a
    // DB outage does not put a warn line on every authenticated request
    warnRevalidationThrottled(`failed, serving cached copy for user document ${cachedUser._key}: ${err.message}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Evict expired entries from the provisioning cache.
 */
function evictExpired() {
  const now = Date.now();
  for (const [key, entry] of _cache) {
    if (entry.expiresAt <= now) {
      _cache.delete(key);
    }
  }
}

/**
 * Local half of an eviction: drop the cache line and bump the epoch so an
 * in-flight provision that started before this eviction does not re-cache
 * its pre-eviction result. Used by invalidateCache and the pub/sub handler.
 */
function evictLocal(issSub) {
  _cache.delete(issSub);
  _cacheEpoch++;
}

/**
 * Broadcast an eviction to the other replicas over the Redis pub/sub channel.
 * Fire-and-forget: a publish failure must not break the caller (the GDPR
 * erasure path), it only degrades the other replicas to the TTL bound.
 */
function createPublisher() {
  const publisher = adapterFactories().createRedisCacheClient();
  publisher.on('error', (err) => {
    logger.warn('[UserProvisioning] Invalidation publisher error', { error: err.message });
  });
  return publisher;
}

function publishInvalidation(issSub) {
  try {
    // Fallback for a caller arriving before initialize() ran — normally the
    // publisher was already created (and connected) at boot
    if (!_publisher) {
      _publisher = createPublisher();
    }
    _publisher.publish(INVALIDATION_CHANNEL, JSON.stringify({ origin: INSTANCE_ID, issSub })).catch((err) => {
      logger.warn('[UserProvisioning] Invalidation publish failed', { error: err.message });
    });
  } catch (err) {
    logger.warn('[UserProvisioning] Invalidation publish failed', { error: err.message });
  }
}

let _initialized = false;

/**
 * The reactivation gate (#1438) — the single statement of the policy shared
 * by both write paths that clear the deleted flag (the legacy-migration
 * UPDATE and the deleted-check UPSERT). Keycloak is the authoritative source
 * of account state: a soft-deleted document may mean an admin disabled the
 * account, and flipping it back on a still-valid JWT from another device
 * would silently undo the disable.
 *
 * Returns the blocked document to serve when reactivation is refused, or
 * null when Keycloak confirmed the account enabled (gate opens). Fail-closed:
 * without an auth context — or when the check is inconclusive (null) — the
 * answer is never treated as enabled.
 */
async function gateReactivation(authContext, issSub, blockedDoc, epochAtStart, logLabel) {
  const status =
    authContext && authContext.token && authContext.issuer
      ? await keycloakAuthService.checkUserStatusInKeycloak(authContext.token, authContext.issuer)
      : null;
  // active/disabled are inverse pairs in the helper's contract — checking
  // active alone is the whole gate
  if (status && status.active) {
    return null;
  }
  logger.info(`[UserProvisioning] ${logLabel} refused — Keycloak did not confirm the account enabled: ${issSub}`);
  if (status && _cacheEpoch === epochAtStart) {
    // Confirmed disable only: cache the refusal like the erasure tombstone's
    // — within the TTL the next request is refused without re-consulting
    // Keycloak. An inconclusive answer (null: unreachable, ambiguous or no
    // auth context) is NOT cached — the next request re-asks, so a recovered
    // Keycloak reactivates without waiting out the TTL.
    _cache.set(issSub, { user: blockedDoc, expiresAt: Date.now() + CACHE_TTL_MS });
  }
  return blockedDoc;
}

// The fields a cleared-reactivation write carries (#1438, extended to the
// race-recovery arms by #2889): ONE statement for THIS service's two sites —
// the updateDoc spread and the main-catch recovery's stamping share it, so a
// fourth field or a value change is one edit, not one per site. NOT shared
// with the legacy-migration reactivation itself: adoptLegacyUser
// (src/adapters/arangodb/user-provisioning-store.js) carries its own copy of
// the same triple, and the adapter layer may not import from the host — keep
// the two in step by hand when reactivation's fields change.
const REACTIVATION_FIELDS = { deleted: false, deletedAt: null, active: true };

const userProvisioningService = {
  /**
   * Clear cache and reset initialization flag.
   * For testing only.
   */
  _reset() {
    _cache.clear();
    _locks.clear();
    _dbPromise = null;
    _deletionStores = new WeakMap();
    _provisioningStores = new WeakMap();
    _lastRevalWarnAt = 0;
    _initialized = false;
    _cacheEpoch = 0;
    if (_publisher) {
      _publisher.disconnect();
      _publisher = null;
    }
    if (_subscriber) {
      _subscriber.disconnect();
      _subscriber = null;
    }
    _pubsubStarted = false;
  },

  /**
   * One-time initialization. Called once at application startup from
   * initializeServices(). Creates no schema: the erased_key index is the
   * migrate tier's (scripts/provision/ddl/backend.js), because a boot-time
   * ensure needs DDL rights the serving ArangoDB credential does not hold
   * (#2457).
   */
  async initialize() {
    if (_initialized) return;
<<<<<<< HEAD
=======
    // Erasure tombstone lookup index. NOT sparse: the optimizer cannot prove
    // a bound equality value is non-null, so a sparse index may be skipped and
    // the lookup degrade to a full scan. (A non-sparse persistent index does
    // index documents lacking the field as null — sparse is the variant that
    // excludes them — which is why the explicit choice matters here.) Ensured
    // here (idempotent, boot-time) rather than only in the migration script so
    // existing deployments pick it up without an ops step.
    try {
      const db = await dbService.getConnection('default');
      await db.collection('users').ensureIndex({
        type: 'persistent',
        fields: ['erased_key'],
        unique: false,
        name: 'idx_users_erased_key'
      });
    } catch (indexError) {
      // A missing users collection (fresh, not-yet-migrated database), an
      // unreachable ArangoDB or any other boot-time hiccup must not crash the
      // boot — initialize() never rejected before this index existed. The
      // tombstone protection is unaffected; only the lookup speed degrades
      // until the next successful boot.
      logger.warn('[UserProvisioning] Failed to ensure erased_key index — tombstone lookups scan until next boot', {
        error: indexError.message
      });
    }
>>>>>>> origin/main
    // The shape check is static (the factories only close over getDb at
    // construction, they never call it), so it runs every boot whatever the
    // database's state, on an inert handle: a connector missing a port member
    // fails here, not at the first request.
    assertPort(
      adapterFactories().createUserDeletionStore({ getDb: () => null }),
      'user-deletion-store',
      USER_DELETION_STORE_METHODS
    );
    assertPort(
      adapterFactories().createUserProvisioningStore({ getDb: () => null }),
      'user-provisioning-store',
      USER_PROVISIONING_STORE_METHODS
    );
    // Set only after initialization completed — a failed initialize must be
    // retryable, not permanently skipped by the flag.
    _initialized = true;
    logger.info('[UserProvisioning] Schema initialization complete');

    // Cross-replica invalidation pub/sub (#1443). Fire-and-forget setup:
    // a Redis outage must not crash the boot — it only degrades eviction to
    // the TTL bound. Best-effort: retryable at the next boot. Started once:
    // the _initialized flag below is only set after the awaited index work,
    // so two overlapping initialize() calls would otherwise create two
    // subscribers and every broadcast would be applied twice per replica.
    if (_pubsubStarted) {
      return;
    }
    _pubsubStarted = true;
    // The publisher is created here (not lazily at the first eviction) so
    // its connection handshake is done long before the first erasure — a
    // publish issued before the connection is 'ready' would be rejected
    // and the first post-boot invalidation lost.
    try {
      // A lazily-created fallback client (an invalidation that fired before
      // boot reached this point) must be disconnected, not orphaned
      if (_publisher) {
        _publisher.disconnect();
        _publisher = null;
      }
      _publisher = createPublisher();
    } catch (publisherError) {
      logger.warn('[UserProvisioning] Failed to create Invalidation publisher — evictions stay local', {
        error: publisherError.message
      });
      _publisher = null;
    }
    try {
      // The subscriber is the one client that WANTS the offline queue: the
      // subscribe command must buffer until Redis answers, so a cold/slow
      // start still delivers broadcasts — and once subscribed, ioredis
      // auto-resubscribes after every reconnect. A rejected subscribe here
      // would permanently silence reception until the next boot.
      _subscriber = adapterFactories().createRedisCacheClient({
        enableOfflineQueue: true,
        maxRetriesPerRequest: null
      });
      _subscriber.on('error', (err) => {
        logger.warn('[UserProvisioning] Invalidation subscriber error', { error: err.message });
      });
      // 'message' only fires for channels this client subscribed to — and
      // it subscribes to exactly one
      _subscriber.on('message', (_channel, payload) => {
        try {
          const { origin, issSub } = JSON.parse(payload);
          if (typeof issSub !== 'string') return;
          // The publisher's own subscriber receives the loopback delivery —
          // the local eviction already ran; applying it again would double-
          // bump the epoch and discard unrelated in-flight provisions
          if (origin === INSTANCE_ID) return;
          evictLocal(issSub);
          // Queryable proof the broadcast was received and applied — its
          // absence (vs a degradation warn) is what distinguishes a working
          // pub/sub from a silently unsubscribed replica
          logger.debug(`[UserProvisioning] Applied remote invalidation from ${origin}: ${issSub}`);
        } catch (parseError) {
          logger.warn('[UserProvisioning] Malformed invalidation message ignored', {
            error: parseError.message
          });
        }
      });
      // A rejection here meets index.js's process.exit(1) unhandledRejection
      // handler — a Redis outage must degrade eviction to the TTL bound,
      // never crash the backend
      _subscriber.subscribe(INVALIDATION_CHANNEL).catch((err) => {
        logger.warn('[UserProvisioning] Invalidation subscribe failed — evictions stay local', {
          error: err.message
        });
      });
    } catch (subscriberError) {
      logger.warn('[UserProvisioning] Failed to start Invalidation subscriber — evictions stay local', {
        error: subscriberError.message
      });
      _subscriber = null;
    }
  },

  /**
   * Provision or update a user from a verified JWT payload
   * @param {Object} decodedToken - Verified JWT payload (with iss_sub added by keycloak-auth-service)
   * @param {Object} [authContext] - { token, issuer } — the verified bearer
   *   token and its issuer. Required for reactivation: the gate consults
   *   Keycloak with the very token that was verified (#1438). Omitting it
   *   fail-closes any reactivation (the account state cannot be confirmed).
   * @returns {Promise<Object>} User document from ArangoDB (re-activates soft-deleted users only when Keycloak confirms the account enabled)
   * @throws {Error} On ArangoDB connection or query failure
   */
  /**
   * Grades a failure of the race-window duplicate removal: an expected
   * absence is the other provision having won, anything else is a real
   * fault. Never throws.
   * @param {Error} error
   */
  _gradeDuplicateRemoval(error) {
    if (isExpectedAbsence(error)) {
      logger.warn('[UserProvisioning] Duplicate removal raced another provision', { error: error.message });
    } else {
      logger.error('[UserProvisioning] Duplicate removal failed', { error: error.message, stack: error.stack });
    }
  },

  async provisionUser(decodedToken, authContext) {
    const issSub = decodedToken.iss_sub;
    if (!issSub) {
      throw new Error('Missing iss_sub in decoded token');
    }

    logger.debug(
      `[UserProvisioning] name: "${decodedToken.name}", preferred_username: "${decodedToken.preferred_username}", email: "${decodedToken.email}", realm_access: ${JSON.stringify(decodedToken.realm_access)}, resource_access: ${JSON.stringify(decodedToken.resource_access)}`
    );

    // Check cache first — a valid hit is revalidated before it is served so
    // out-of-band state changes are not masked by the TTL
    evictExpired();
    const cached = _cache.get(issSub);
    if (cached && cached.expiresAt > Date.now()) {
      if (cached.user && cached.user.deleted === true) {
        // Erasure tombstone refusal — never re-provisioned, and the claims
        // check is irrelevant: the identity does not exist anymore
        return cached.user;
      }
      if (!profileMatches(cached.user, decodedToken)) {
        // Keycloak claims changed since the copy was cached — re-provision
        _cache.delete(issSub);
      } else if (await isSoftDeleted(cached.user)) {
        // The underlying document was soft-deleted out-of-band — fall
        // through to the full UPSERT (reactivation)
        _cache.delete(issSub);
      } else {
        return cached.user;
      }
    }

    const epochAtEntry = _cacheEpoch;

    // Staleness gates. The own-provision result was just written from this
    // token's claims, so only an eviction (e.g. the GDPR erasure committing
    // mid-flight) can make it stale. A lock-waiter serves ANOTHER request's
    // result, so its claims freshness must be checked too. A refusal result
    // (the erasure tombstone's deleted document) is served as-is — it never
    // matches the claims, and re-provisioning it would loop forever. Either
    // stale shape re-provisions through provisionUser so the retry re-enters
    // the lock machinery instead of racing another stale waiter.
    const finishOrReprovision = (user, checkClaims) => {
      const isRefusal = user && user.deleted === true;
      const stale = checkClaims && !profileMatches(user, decodedToken);
      if (!isRefusal && (_cacheEpoch !== epochAtEntry || stale)) {
        return this.provisionUser(decodedToken, authContext);
      }
      return user;
    };

    // If a provisioning is already in-flight for this user, wait for it
    const inFlight = _locks.get(issSub);
    if (inFlight) {
      return finishOrReprovision(await inFlight, true);
    }

    // Create provisioning promise and lock it so concurrent requests share the result
    const provisionPromise = this._doProvision(decodedToken, authContext).finally(() => {
      _locks.delete(issSub);
    });
    _locks.set(issSub, provisionPromise);
    return finishOrReprovision(await provisionPromise, false);
  },

  /**
   * Internal provisioning logic — called once per user per cache cycle
   */
  async _doProvision(decodedToken, authContext) {
    const issSub = decodedToken.iss_sub;
    const epochAtStart = _cacheEpoch;
    const db = await dbService.getConnection('default');

    const now = new Date().toISOString();

    // Erasure tombstone check — MUST run before the UPSERT: the GDPR erasure
    // nulls iss_sub (the UPSERT key), so without this check the still-valid
    // token would re-INSERT the erased identity. Contract: erasure-tombstone.js.
    // The digest is bound from here (not computed in AQL) so the index on
    // erased_key serves the lookup (the index is deliberately not sparse —
    // see initialize()). The erased document is returned as-is
    // (deleted: true) — the middleware answers 403 for deleted users.
    const erasedKey = erasureTombstoneKey(issSub);
    const erasedUser = await deletionStoreFor(db).findErasedTombstone(erasedKey);
    if (erasedUser) {
      // Log the tombstone digest prefix only — persisting the erased iss_sub
      // here would re-materialize the identity this check exists to protect.
      logger.info(
        `[UserProvisioning] Blocked re-provisioning of erased user (tombstone ${erasedKey.substring(0, 12)})`
      );
      if (_cacheEpoch === epochAtStart) {
        _cache.set(issSub, { user: erasedUser, expiresAt: Date.now() + CACHE_TTL_MS });
      }
      return erasedUser;
    }

    // Derive the profile fields from the single claims→profile mapping —
    // the same one profileMatches compares against, so a new profile field
    // cannot be written by the write while escaping cache revalidation
    const profile = profileFromToken(decodedToken);

    // The identity read that names the document every write below addresses
    // (#2679). Its target is the lowest _key when duplicates share the
    // iss_sub, so the read and the keyed write agree on which document.
    let targetUser = await provisioningStoreFor(db).findByIdentity(issSub);

    let isReactivation = !!targetUser && targetUser.deleted === true;
    if (isReactivation) {
      const refused = await gateReactivation(authContext, issSub, targetUser, epochAtStart, 'Reactivation');
      if (refused) {
        return refused;
      }
      // No audit line HERE: the claim must wait for the write outcome — a
      // stacked 1210 race can end this run on an ACTIVE target whose
      // re-targeted write reactivates nothing, and a gate-time line would
      // over-claim exactly like the stale-flag bug #2935 fixed. The
      // end-of-run classification logs the reactivation when the run
      // completes with a landed write; a #1440 erasure inside the window
      // returns at the tombstone instead, where the removal line is the
      // audit of record.
    }

    // Whether a recovery arm rediscovered a soft-deleted document and its
    // reactivation gate PASSED (#2889): the updateDoc below must then carry
    // the reactivation fields though the FIRST read named nothing, and the
    // end-of-run classification must log the reactivation. It is tracked
    // SEPARATELY from isReactivation because the recovery gate below skips
    // only on FIRST-read provenance — a claim from a migration arm does not
    // suppress a later recovery gate on a newly-deleted target.
    let raceReactivation = false;

    // Migrate legacy user: if a user without iss_sub shares the same email,
<<<<<<< HEAD
    // update it with iss_sub so the write below updates it instead of
    // inserting a duplicate.
    //
    // The block runs ONLY when the identity is not already provisioned
    // (#2659): the sparse unique index on iss_sub refuses a second document
    // carrying the same value, so writing iss_sub onto a legacy document
    // while a provisioned document already holds it fails the write — and
    // the sign-in with it. The behaviour is explicit: the legacy document
    // stays a legacy document; the provisioned document takes the update.
    if (profile.email && !targetUser) {
=======
    // update it with iss_sub so the UPSERT below finds and updates it
    // instead of inserting a duplicate.
    if (profile.email) {
>>>>>>> origin/main
      const legacyUser = await provisioningStoreFor(db).findLegacyUserByEmail(profile.email);
      if (legacyUser) {
        if (legacyUser.deleted === true) {
          // Migrating a soft-deleted legacy document IS a reactivation — the
          // same gate applies (#1438), or the admin's disable would be
          // undone one query path earlier than the one the gate covers
          const refused = await gateReactivation(authContext, issSub, legacyUser, epochAtStart, 'Legacy migration');
          if (refused) {
            return refused;
          }
        }
        logger.info(`[UserProvisioning] Migrating legacy user ${legacyUser._key} → iss_sub: ${issSub}`);
<<<<<<< HEAD
        try {
          // The write below updates the MIGRATED document — the migration
          // changed who carries the iss_sub, so the read above is stale.
          targetUser = await provisioningStoreFor(db).adoptLegacyUser(legacyUser._key, {
            issSub,
            issuer: decodedToken.iss,
            subject: decodedToken.sub,
            ...profile,
            name: profile.name || legacyUser.name || null,
            at: now
          });
          // The adoption succeeded: when the legacy document was soft-deleted
          // the gate above passed and this migration IS the reactivation —
          // the fields ride the write below and the run logs it. Set HERE,
          // not at the gate: a lost adoption race (the 1210 recovery below)
          // may end on a never-deleted winner, and the log must not
          // over-claim the reactivation.
          if (legacyUser.deleted === true) {
            raceReactivation = true;
          }
        } catch (migrationError) {
          // The read and the write race a concurrent provision of the same
          // identity: the unique index refuses the second write
          // (ERROR_ARANGO_UNIQUE_CONSTRAINT_VIOLATED, errorNum 1210). The
          // provisioned document wins the race; re-read it so the write
          // below updates THAT document instead of inserting a duplicate.
          if (!migrationError || migrationError.errorNum !== 1210) {
            throw migrationError;
          }
          logger.info(
            `[UserProvisioning] Legacy migration lost the iss_sub unique-index race — the provisioned document takes the update: ${issSub}`
          );
          targetUser = await provisioningStoreFor(db).findByIdentity(issSub);
          // The re-read may name the provisioned document SOFT-DELETED (the
          // race winner was disabled inside the window): the re-targeted
          // migration write would refresh it without the reactivation gate
          // (#1438's shape, #2889). The same gate applies; on a pass the
          // write below clears the deleted flag like the first-read gate.
          if (targetUser && targetUser.deleted === true) {
            const refused = await gateReactivation(authContext, issSub, targetUser, epochAtStart, 'Race recovery');
            if (refused) {
              return refused;
            }
            raceReactivation = true;
          }
        }
        // Evict this iss_sub's cache line so the write's own cache write
=======
        await provisioningStoreFor(db).adoptLegacyUser(legacyUser._key, {
          issSub,
          issuer: decodedToken.iss,
          subject: decodedToken.sub,
          ...profile,
          name: profile.name || legacyUser.name || null,
          at: now
        });
        // Evict this iss_sub's cache line so the UPSERT's own cache write
>>>>>>> origin/main
        // reflects the migrated profile. Plain delete: this is the provision's
        // own eviction — no epoch bump, or the wrapper would treat its own
        // result as stale and re-provision needlessly.
        _cache.delete(issSub);
      }
    }

<<<<<<< HEAD
=======
    // Check if user exists and is soft-deleted before upserting
    const deletedUser = await deletionStoreFor(db).findSoftDeletedUser(issSub);
    const isReactivation = !!deletedUser;
    if (isReactivation) {
      const refused = await gateReactivation(authContext, issSub, deletedUser, epochAtStart, 'Reactivation');
      if (refused) {
        return refused;
      }
      logger.info(`[UserProvisioning] User re-activated: ${issSub}`);
    }

>>>>>>> origin/main
    const newDoc = {
      iss_sub: issSub,
      iss: decodedToken.iss,
      sub: decodedToken.sub,
      ...profile,
      active: true,
      deleted: false,
      createdAt: now,
      updatedAt: now
    };

    const updateDoc = {
      ...profile,
      sub: decodedToken.sub,
      updatedAt: now,
      ...(isReactivation || raceReactivation ? REACTIVATION_FIELDS : {})
    };

<<<<<<< HEAD
    // The read and the write race other replicas (the in-flight lock is
    // per-process): a concurrent provision of the same NEW identity wins the
    // unique index (errorNum 1210), and a concurrent erasure cleanup can
    // REMOVE the read's document before the keyed UPDATE runs (errorNum
    // 1202). Either way the world changed between the read and the write —
    // ONE re-read re-targets the write at what is there now (UPDATE what the
    // re-read names, INSERT when it names nothing), and the tombstone
    // re-check below still guards the erasure. A second refusal propagates:
    // one recovery, no loop.
    const write = () => provisioningStoreFor(db).saveProvisionedUser(targetUser, newDoc, updateDoc);
    let result;
    try {
      result = await write();
    } catch (writeError) {
      // "recoverable", not "refused": up the file the name means a
      // gateReactivation refusal document; here it means the write raced
      // the world and the recovery below may re-target it.
      const recoverable = writeError && (writeError.errorNum === 1210 || writeError.errorNum === 1202);
      if (!recoverable) {
        throw writeError;
      }
      logger.info(
        `[UserProvisioning] Provision write raced a concurrent replica (${writeError.errorNum}) — re-reading the provisioned identity: ${issSub}`
      );
      targetUser = await provisioningStoreFor(db).findByIdentity(issSub);
      // The recovery's re-read may name a SOFT-DELETED document: the INSERT
      // race winner can be disabled (deleted: true) by the time the re-read
      // runs. The updateDoc was built from the FIRST read — isReactivation
      // false — so the re-targeted write would refresh a deleted document
      // without the reactivation gate (#1438's shape, #2889). The rediscovered
      // target is routed through the same gate; on a refusal the sign-in is
      // answered with the blocked document, exactly like the first-read gate,
      // and on a pass the write carries the reactivation fields. When the
      // FIRST read already saw the deletion (isReactivation true), the gate
      // ran and the fields are already in place.
      if (targetUser && targetUser.deleted === true && !isReactivation) {
        const refused = await gateReactivation(authContext, issSub, targetUser, epochAtStart, 'Race recovery');
        if (refused) {
          return refused;
        }
        Object.assign(updateDoc, REACTIVATION_FIELDS);
        raceReactivation = true;
      } else if ((raceReactivation || isReactivation) && !(targetUser && targetUser.deleted === true)) {
        // The stacked second race (#2935 + the first-read sibling): a stale
        // reactivation prediction — the raceReactivation flag an EARLIER arm
        // set on a soft-deleted target, or the first-read gate's
        // isReactivation — and THIS recovery's re-read names an ACTIVE
        // document or nothing at all, so the re-targeted write reactivates
        // nothing. Clear the stale flag so the end-of-run audit log claims
        // only reactivations that happened. The reactivation fields already
        // merged into updateDoc are idempotent no-ops on a never-deleted
        // document (and unused on the INSERT fall-through), so only the
        // audit trail needs the correction.
        raceReactivation = false;
        isReactivation = false;
      }
      result = await write();
    }
=======
    const result = await provisioningStoreFor(db).saveProvisionedUser(issSub, newDoc, updateDoc);
>>>>>>> origin/main

    if (!result || !result.user) {
      throw new Error('User provisioning returned no result');
    }

    const user = result.user;

    // Re-run the tombstone lookup on EVERY provision result: the erasure may
    // have committed between the entry check and this UPSERT (the #1440 race
    // window) — on a fresh INSERT the result is a resurrected duplicate; on an
    // UPDATE it may have refreshed a racer's duplicate. Either way the result
    // document is removed (the erasure never sees it — it carries a new _key)
    // and the erased document is served instead.
    const erasedInWindow = await deletionStoreFor(db).findErasedTombstone(erasedKey);
    if (erasedInWindow) {
      logger.info(
        `[UserProvisioning] Removed a provision written for an erased user (tombstone ${erasedKey.substring(0, 12)})`
      );
      try {
        await deletionStoreFor(db).removeUser(user._key);
      } catch (removeError) {
        // Never 500 an erased caller for losing the race - and never hide a
        // real fault behind the race's wording.
        this._gradeDuplicateRemoval(removeError);
      }
      if (_cacheEpoch === epochAtStart) {
        _cache.set(issSub, { user: erasedInWindow, expiresAt: Date.now() + CACHE_TTL_MS });
      }
      return erasedInWindow;
    }

    // Store in cache — skipped if an eviction happened while this provision
    // was in flight (the profile may predate the eviction, e.g. an erasure)
    if (_cacheEpoch === epochAtStart) {
      _cache.set(issSub, { user, expiresAt: Date.now() + CACHE_TTL_MS });
    }

<<<<<<< HEAD
    // Log differentiated events — the reactivation claim fires ONLY here,
    // after a write landed: either a recovery arm reactivated a rediscovered
    // document (raceReactivation) or the first read named a soft-deleted
    // document and the run's writes carried it to active (isReactivation —
    // cleared above when a stacked race's re-read names a live target).
    if (raceReactivation || isReactivation) {
      logger.info(`[UserProvisioning] User re-activated: ${issSub}`);
    } else if (result.created) {
=======
    // Log differentiated events
    if (!isReactivation && result.created) {
>>>>>>> origin/main
      logger.info(`[UserProvisioning] User provisioned: ${issSub}`);
    } else {
      logger.info(`[UserProvisioning] User profile updated: ${issSub}`);
    }

    return user;
  },

  /**
   * Evict a user from the provisioning cache, locally and on every other
   * replica (Redis pub/sub broadcast, #1443). Called by the GDPR erasure
   * (keycloak-proxy-service.deleteUser) so the pre-erasure profile stops
   * being served — locally immediately, elsewhere within the publish's
   * propagation instead of the cache TTL.
   * @param {string} issSub - User identifier (iss#sub format)
   * @returns {void}
   */
  invalidateCache(issSub) {
    evictLocal(issSub);
    publishInvalidation(issSub);
  },

  /**
   * Mark a user as deleted in ArangoDB (soft delete)
   * Called when Keycloak introspection confirms user is disabled/deleted
   * @param {string} issSub - User identifier (iss#sub format)
   * @returns {Promise<void>}
   */
  async markUserAsDeleted(issSub) {
    const db = await dbService.getConnection('default');
    const now = new Date().toISOString();

    const result = await deletionStoreFor(db).markDeleted(issSub, now);
    // Invalidate only AFTER the UPDATE committed — a broadcast sent before
    // it lets another replica evict, re-provision (its deleted-check still
    // misses) and re-cache the still-active profile, recreating the very
    // window this eviction exists to close
    this.invalidateCache(issSub);
    if (result) {
      logger.info(`[UserProvisioning] User marked as deleted: ${issSub}`);
    } else {
      logger.warn(`[UserProvisioning] User not found for deletion marking: ${issSub}`);
    }
  }
};

userProvisioningService.setAdapterFactories = setAdapterFactories;
module.exports = userProvisioningService;
