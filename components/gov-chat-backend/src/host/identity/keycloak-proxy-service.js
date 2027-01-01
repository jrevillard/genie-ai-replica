'use strict';

const { logger, dbService, erasureTombstoneKey, createClientCredentialsMinter } = require('../../../shared-lib');
const { NotFoundError } = require('../../domain/errors');
const { assertPort } = require('../../domain/port-check');
const userProvisioningService = require('./user-provisioning-service');
const userProfileService = require('./user-profile-service');
const { PORT_MEMBERS: USER_DELETION_STORE_MEMBERS } = require('../../ports/user-deletion-store');
const { PORT_MEMBERS: USER_DIRECTORY_MEMBERS } = require('../../ports/user-directory');

const KEYCLOAK_URL = process.env.KEYCLOAK_URL;
const KEYCLOAK_REALM = process.env.KEYCLOAK_REALM;

const FETCH_TIMEOUT_MS = 10000; // 10s timeout for Keycloak API calls

// ONE client-credentials minter (#1168): the expiry-aware cache (the old
// here-only cache held the bare token string and could not know when it
// died — expiry was discovered on the wire by the 401 retry), single-flight
// refresh and the collected-failure error all come from the shared core.
// Built LAZILY (first use) so the endpoint derives from the env as it
// stands when the service is first exercised (tests stage env after load).
let _serviceAccountMinter = null;
function serviceAccountMinter() {
  if (!_serviceAccountMinter) {
    // Read the env HERE (first use), not the load-time consts: the
    // historical test pattern stages env after module load, and the
    // endpoint list must reflect the env as it stands when the service is
    // first exercised.
    _serviceAccountMinter = createClientCredentialsMinter({
      clientId: process.env.KEYCLOAK_PROXY_CLIENT_ID,
      clientSecret: process.env.KEYCLOAK_PROXY_CLIENT_SECRET,
      tokenEndpoints:
        process.env.KEYCLOAK_URL && process.env.KEYCLOAK_REALM
          ? [`${process.env.KEYCLOAK_URL}/realms/${process.env.KEYCLOAK_REALM}/protocol/openid-connect/token`]
          : [],
      timeoutMs: FETCH_TIMEOUT_MS,
      logger
    });
  }
  return _serviceAccountMinter;
}

// The connector FACTORIES of the user-directory and user-deletion-store ports
// are injected by the composition root (main.js) via setStoreFactories. A
// factory is injected rather than a connector because the Arango handle is
// resolved per call, and the connector must be built over that handle.
let storeFactories = null;

/**
 * Inject the arangodb store connector factories (the composition root does this).
 * @param {Object} deps
 * @param {Function} deps.createUserDirectory - user-directory factory
 * @param {Function} deps.createUserDeletionStore - user-deletion-store factory
 */
function setStoreFactories({ createUserDirectory, createUserDeletionStore }) {
  if (typeof createUserDirectory !== 'function' || typeof createUserDeletionStore !== 'function') {
    throw new TypeError('KeycloakProxyService: store connector factories must be functions');
  }
  storeFactories = { createUserDirectory, createUserDeletionStore };
}

function storesFor(db) {
  if (!storeFactories) throw new Error('KeycloakProxyService: store connector factories were not injected');
  const userDirectory = storeFactories.createUserDirectory({ getDb: () => db });
  assertPort(userDirectory, 'user-directory', USER_DIRECTORY_MEMBERS);
  const deletionStore = storeFactories.createUserDeletionStore({ getDb: () => db });
  assertPort(deletionStore, 'user-deletion-store', USER_DELETION_STORE_MEMBERS);
  return { userDirectory, deletionStore };
}

/**
 * Keycloak Proxy Service — proxies user management operations to Keycloak
 *
 * Uses two auth modes:
 * 1. Service account (genie-proxy-client) — for admin operations (delete user)
 * 2. User's own token (pass-through) — for self-service profile updates via Account API
 */
const keycloakProxyService = {
  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  /**
   * Resolve a Keycloak UUID from an ArangoDB user record
   * @param {string} userKey - ArangoDB _key
   * @returns {Promise<{sub: string|null, issSub: string|null, erasedKey: string|null}>} The Keycloak
   *   UUID (sub field), the provisioning identifier (iss_sub) and the erasure tombstone
   *   digest (erased_key); any may be null (user never logged in via Keycloak, or record
   *   already erased — where erasedKey still carries the digest the first erasure wrote)
   * @throws {NotFoundError} If the user record has vanished (e.g. hard-deleted
   *   mid-session) — a typed 404, not a server error
   */
  async _resolveKeycloakUserId(userKey) {
    const db = await dbService.getConnection('default');
    const identity = await storesFor(db).userDirectory.findIdentity(userKey);

    if (!identity) {
      throw new NotFoundError(`User ${userKey} not found`);
    }

    return identity;
  },

  /**
   * Clear the cached service account token (for testing)
   */
  _clearTokenCache() {
    if (_serviceAccountMinter) _serviceAccountMinter.invalidate();
  },

  /**
   * Get a service account access token (client credentials grant)
   * Token is cached WITH ITS EXPIRY (the shared minter refreshes bufferSeconds
   * before death) and lazily force-refreshed on 401
   * @param {boolean} forceRefresh - Force token re-acquisition
   * @returns {Promise<string>} Access token
   */
  async getServiceAccountToken(forceRefresh = false) {
    return serviceAccountMinter().getToken(forceRefresh);
  },

  /**
   * Execute a Keycloak Admin API call with automatic token refresh on 401
   * @param {string} method - HTTP method
   * @param {string} path - API path (relative to KEYCLOAK_URL/admin/realms/{realm})
   * @param {Object|null} body - Request body (will be JSON-stringified)
   * @returns {Promise<Object>} Parsed response
   */
  async _adminApiCall(method, path, body = null) {
    let token = await this.getServiceAccountToken();
    const url = `${KEYCLOAK_URL}/admin/realms/${KEYCLOAK_REALM}${path}`;

    const options = {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      }
    };

    if (body !== null) {
      options.body = JSON.stringify(body);
    }

    let response = await fetch(url, { ...options, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

    // Lazy refresh on 401
    if (response.status === 401) {
      logger.warn('[KeycloakProxy] Token expired, refreshing...');
      token = await this.getServiceAccountToken(true);
      options.headers.Authorization = `Bearer ${token}`;
      response = await fetch(url, { ...options, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    }

    if (!response.ok) {
      const text = await response.text();
      throw this._mapKeycloakError(response.status, text, path);
    }

    // 204 No Content (e.g. DELETE)
    if (response.status === 204) {
      return {};
    }

    return response.json();
  },

  /**
   * Translate Keycloak HTTP errors to GENIE.AI format
   * @param {number} status - HTTP status code
   * @param {string} body - Response body text
   * @param {string} path - API path for context
   * @param {Error} [cause] - the underlying parse/connect error, when there is one
   * @returns {Error} Structured error
   */
  _mapKeycloakError(status, body, path, cause) {
    let message;
    switch (status) {
      case 401:
        message = 'Keycloak authentication failed';
        break;
      case 403:
        message = 'Insufficient permissions for Keycloak operation';
        break;
      case 404:
        // An admin /users lookup 404 IS a missing user; on the /account
        // route a 404 means the endpoint itself is missing (wrong realm,
        // wrong path, a server that no longer serves the REST account
        // route) — the user-facing diagnostic must not chase a phantom.
        message = path === '/account' ? 'Keycloak account endpoint not found' : 'User not found in Keycloak';
        break;
      case 409:
        message = 'Conflict in Keycloak operation (e.g. duplicate email)';
        break;
      default:
        message = `Keycloak API error: ${status}`;
    }

    logger.error('[KeycloakProxy] API error', { status, path, body: body.substring(0, 200) });
    const error = cause ? new Error(message, { cause }) : new Error(message);
    error.status = status;
    error.keycloakBody = body;
    return error;
  },

  // ---------------------------------------------------------------------------
  // Public API — Admin operations (service account)
  // ---------------------------------------------------------------------------

  /**
   * Delete a user from Keycloak and erase personal data in ArangoDB (GDPR right to erasure).
   * A missing Keycloak user (already deleted, or never provisioned) is tolerated: the
   * ArangoDB erasure — tombstone included — still runs.
   * @param {string} userKey - ArangoDB _key
   * @returns {Promise<{filesDeletionFailed: boolean}>} True when the uploaded-files
   *   cleanup failed after the erasure committed — files may remain on disk.
   * @throws {NotFoundError} If the user record has vanished (typed 404). The
   *   orphaned uploads directory still gets one best-effort cleanup before
   *   the 404 answers (#1484)
   * @throws {Error} If Keycloak authentication fails
   * @throws {Error} If ArangoDB erasure fails after the Keycloak step (partial erasure state)
   */
  async deleteUser(userKey) {
    let resolved;
    try {
      resolved = await this._resolveKeycloakUserId(userKey);
    } catch (error) {
      // #1484: a vanished record (hard-deleted mid-session) used to answer
      // the typed 404 with NO cleanup at all — an Uploads/<userKey>/
      // directory left behind with no path that would ever remove it. The
      // erasure already ran once for this account, so the orphaned uploads
      // are garbage: clean them up best-effort before answering 404. The
      // cleanup is warn-only by contract — a failure here must not mask
      // the typed 404 the route maps.
      if (error instanceof NotFoundError) {
        await this._cleanupUploads(userKey);
      }
      throw error;
    }
    const uuid = resolved.sub;
    const issSub = resolved.issSub;
    logger.info('[KeycloakProxy] Deleting user', { userKey, uuid });

    // No eviction here: invalidateCache broadcasts over Redis pub/sub, and a
    // pre-commit broadcast makes the other replicas evict and re-provision
    // against the not-yet-erased document (#1483). Evict only after the
    // erasure commits — the same ordering as markUserAsDeleted. Until the
    // commit, callers may be served the pre-erasure profile from cache (the
    // revalidation deliberately ignores erasures); the post-commit eviction
    // closes that window. On a failed erasure UPDATE (PARTIAL_ERASURE) there
    // is no commit to announce and no eviction — but note that a lost
    // response after a server-side commit leaves erasureCommitted false, so
    // that path serves the pre-erasure profile until the cache entry's TTL.

    // Delete from Keycloak first (authoritative source). A missing Keycloak UUID
    // or a 404 (user already deleted in Keycloak) does NOT abort the erasure:
    // the ArangoDB record may still hold the user's PII, and the erasure —
    // including the provisioning tombstone — must happen regardless.
    if (uuid) {
      try {
        await this._adminApiCall('DELETE', `/users/${uuid}`);
      } catch (error) {
        if (error.status !== 404) {
          throw error;
        }
        logger.info('[KeycloakProxy] User already deleted from Keycloak, continuing with ArangoDB erasure', {
          userKey,
          uuid
        });
      }
    } else {
      logger.warn('[KeycloakProxy] No Keycloak UUID on user record, skipping Keycloak delete', { userKey });
    }

    // Then erase PII from ArangoDB
    // If ArangoDB update fails, user is already deleted from Keycloak (defense-in-depth)
    // The tombstone digest of THIS identity: computed from the known issSub on
    // a fresh delete; on a re-delete of an already-erased record the issSub is
    // gone (nulled by the first erasure) but the record still carries the
    // digest it wrote — the duplicate-removal retry keys on it (#1458: a
    // racing duplicate keeps its iss_sub, so a removal keyed on the erased
    // record's iss_sub would never find the orphan).
    const erasedKey = resolved.erasedKey || (issSub ? erasureTombstoneKey(issSub) : null);
    const db = await dbService.getConnection('default');
    // Whether the erasure UPDATE committed — a failure BEFORE it did must not
    // destroy the uploads (the database record is still intact and an
    // operator may repair the account); a failure AFTER it did must still
    // clean them up. Known window: a lost response AFTER a server-side
    // commit (connection reset, proxy timeout) leaves the flag false — the
    // conservative direction (files survive an erased account), healable
    // only by an operator retrying the erasure.
    let erasureCommitted = false;
    try {
      const { deletionStore } = storesFor(db);
      // The keep set is the store connector's own fixed constant
      // (ERASURE_PRESERVED_FIELDS — the connector imports it from the
      // domain), not a caller-supplied list: the GDPR erasure is STRUCTURAL
      // (#1469), the REPLACE drops every user-writable or unknown field by
      // construction, with no null-list to keep in lockstep with the writer.
      await deletionStore.eraseUser(userKey, erasedKey);
      erasureCommitted = true;
      // The only eviction, and it runs as soon as the erasure has committed: a
      // provision that raced the erasure may have re-cached the pre-erasure
      // profile, and this broadcast closes it (see #1440 for the residual
      // INSERT-level window). The tombstone written by the UPDATE above makes
      // a peer re-provision refuse, so the broadcast is safe before the
      // duplicate removal below.
      if (issSub) {
        userProvisioningService.invalidateCache(issSub);
      }
      // Remove any duplicate document a racing provision may have INSERTed
      // under this identity (new _key — the REPLACE above never matches it).
      // Digest-targeted (#1458): on a fresh delete (issSub known, digest
      // computed) it closes the #1440 INSERT window at commit time; on a
      // re-delete (issSub null, the digest read off the record) it HEALS the
      // orphan a failed removal left behind — the duplicate keeps its iss_sub
      // while the erased record no longer carries it. The provisioning
      // re-check is the belt-and-suspenders. The candidate filter requires a
      // non-null iss_sub, so an erased document can never match: the removal
      // is safe whatever the bound digest is.
      if (erasedKey) {
        await deletionStore.removeDuplicatesByTombstone(erasedKey, userKey);
      }
      logger.info('[KeycloakProxy] User erased', { userKey });
    } catch (arangoError) {
      // A late duplicate-removal failure lands here with the erasure already
      // committed (the eviction above already ran, right after the commit).
      // erasureCommitted=false does NOT guarantee the record is intact: in
      // the known lost-response-after-server-side-commit window (see the
      // erasureCommitted declaration above) the erasure DID commit and only
      // the answer was lost. The uploads are cleaned only on the committed
      // path; a false erasureCommitted leaves them for an operator retry.
      if (erasureCommitted) {
        await this._cleanupUploads(userKey);
      }
      logger.error('[KeycloakProxy] ArangoDB erasure failed after Keycloak delete', {
        userKey,
        error: arangoError.message,
        state: erasureCommitted ? 'ERASURE_COMMITTED_LATE_FAILURE' : 'PARTIAL_ERASURE'
      });
      throw new Error(
        erasureCommitted
          ? 'Duplicate-cleanup failed after a committed erasure'
          : 'Partial erasure: user deleted from Keycloak but ArangoDB erasure failed',
        { cause: arangoError }
      );
    }

    // Files cleanup runs only after the erasure committed — a failed pre-commit
    // erasure leaves the record intact and the files recoverable. A cleanup
    // failure must not fail the operation that already erased the account:
    // warn and report it through the flag (see _cleanupUploads).
    const filesDeletionFailed = await this._cleanupUploads(userKey);
    return { filesDeletionFailed };
  },

  /**
   * Remove the user's uploaded files directory, tolerating failure (warn only).
   * A cleanup failure after a committed erasure must never fail the operation
   * that already erased the account — the caller surfaces it through the
   * filesDeletionFailed flag instead.
   * @param {string} userKey - ArangoDB _key
   * @returns {Promise<boolean>} True when the cleanup failed
   */
  async _cleanupUploads(userKey) {
    try {
      await userProfileService.deleteUserFiles(userKey);
      return false;
    } catch (fileError) {
      logger.warn('[KeycloakProxy] Uploaded files deletion failed after erasure', {
        userKey,
        error: fileError.message
      });
      return true;
    }
  },

  // ---------------------------------------------------------------------------
  // Public API — Self-service operations
  // ---------------------------------------------------------------------------

  /**
   * Update a user's own profile fields in Keycloak via Account API.
   * Uses the user's own access token (pass-through) — no service account needed.
   *
   * The Account API v3 (the KC 26.x server pin) exposes the update as a
   * POST of the FULL account representation: a partial body is refused
   * (400, required user attributes missing) and the route has no PUT
   * (404). The current representation is read first and the JIT fields
   * are merged over it. `Accept: application/json` is load-bearing on
   * both calls — without it the account CONSOLE answers instead of the
   * REST API (measured live on 26.8.2; see the integration suite).
   * @param {string} accessToken - User's OIDC access token
   * @param {Object} data - JIT fields to update (e.g. { email, firstName, lastName })
   */
  async updateOwnProfile(accessToken, data) {
    const url = `${KEYCLOAK_URL}/realms/${KEYCLOAK_REALM}/account`;
    logger.info('[KeycloakProxy] Updating own profile via Account API', { fields: Object.keys(data) });

    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'Content-Type': 'application/json'
    };

    const current = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    const currentText = await current.text();
    if (!current.ok) {
      throw this._mapKeycloakError(current.status, currentText, '/account');
    }
    // The 200 body can still be the account console's HTML (an
    // intermediary that stripped the Accept header). The failure class is
    // named HERE — the status→message mapper translates HTTP errors, and a
    // 200 body that is not JSON is not one — so the diagnostic says what
    // actually happened instead of "Keycloak API error: 200".
    let representation;
    try {
      representation = JSON.parse(currentText);
    } catch (err) {
      const error = new Error('the Keycloak account endpoint answered a non-JSON body', { cause: err });
      error.status = 502; // upstream answered, but not with the API contract
      logger.error('[KeycloakProxy] Account API returned a non-JSON 200 body', {
        contentType: current.headers.get('content-type'),
        body: currentText.substring(0, 200)
      });
      throw error;
    }

    const response = await fetch(url, {
      method: 'POST',
      headers,
      // The merge is last-writer-wins over the WHOLE representation (no
      // ETag/If-Match — the Account API serves none): a concurrent profile
      // write landing between the read and the post is overwritten by this
      // stale copy. Accepted: the fields this call writes are the JIT set,
      // and the pre-fix behavior lost every update outright.
      body: JSON.stringify({ ...representation, ...data }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });

    if (!response.ok) {
      const text = await response.text();
      throw this._mapKeycloakError(response.status, text, '/account');
    }

    return {};
  }
};

keycloakProxyService.setStoreFactories = setStoreFactories;
module.exports = keycloakProxyService;
