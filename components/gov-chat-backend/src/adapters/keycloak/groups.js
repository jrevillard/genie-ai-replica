'use strict';

// src/adapters/keycloak/groups.js — the Keycloak connector of the
// keycloak-groups port. Speaks the Admin REST API with the naat-provisioner
// client's own client-credentials token (its own minter — NEVER the
// genie-proxy-client's secret, never a static shared secret), the same
// expiry-aware single-flight mint the proxy service uses (the shared
// createClientCredentialsMinter).
//
// Degradation contract: a network failure or a 5xx from Keycloak throws a
// KeycloakDegradedError (typed) — the reconciler turns it into the queued
// 202 path; a 404 on the user or group throws KeycloakNotFoundError.

// The minter's own module, NOT the shared-lib barrel: a unit suite that
// loads the barrel pulls security-middleware (express-rate-limit & co.)
// into resolution paths no unit job provisions (the CI contract — see the
// test:backend before_script note). The pure minter module has no deps.
const { createClientCredentialsMinter } = require('../../../shared-lib/client-credentials');
const { assertPort } = require('../../domain/port-check');

class KeycloakDegradedError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'KeycloakDegradedError';
    this.status = 503;
    this.degraded = true;
    this.cause = cause;
  }
}

class KeycloakNotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'KeycloakNotFoundError';
    this.status = 404;
  }
}

const FETCH_TIMEOUT_MS = 10000;

/**
 * @param {Object} deps
 * @param {Function} [deps.createMinter] - minter factory (injectable for tests)
 * @param {Function} [deps.fetchImpl] - fetch (injectable for tests)
 * @param {string} [deps.baseUrl] - KEYCLOAK_URL (read lazily from env when omitted)
 * @param {string} [deps.realm] - KEYCLOAK_REALM (read lazily from env when omitted)
 * @param {string} [deps.clientId] - NAAT provisioner client id
 * @param {string} [deps.clientSecret] - NAAT provisioner client secret
 * @param {Object} [deps.logger]
 * @returns {import('../../ports/keycloak-groups').KeycloakGroups}
 */
function createKeycloakGroups(deps = {}) {
  const log = deps.logger || console;
  let minter = null;

  function getMinter() {
    if (!minter) {
      const clientId = deps.clientId || process.env.KC_NAAT_PROVISIONER_CLIENT_ID;
      const clientSecret = deps.clientSecret || process.env.KC_NAAT_PROVISIONER_CLIENT_SECRET;
      const baseUrl = deps.baseUrl || process.env.KEYCLOAK_URL;
      const realm = deps.realm || process.env.KEYCLOAK_REALM;
      const endpoints = baseUrl && realm ? [`${baseUrl}/realms/${realm}/protocol/openid-connect/token`] : [];
      minter = deps.createMinter
        ? deps.createMinter({
            clientId,
            clientSecret,
            tokenEndpoints: endpoints,
            timeoutMs: FETCH_TIMEOUT_MS,
            logger: log
          })
        : createClientCredentialsMinter({
            clientId,
            clientSecret,
            tokenEndpoints: endpoints,
            timeoutMs: FETCH_TIMEOUT_MS,
            logger: log
          });
    }
    return minter;
  }

  function realmBase() {
    const baseUrl = deps.baseUrl || process.env.KEYCLOAK_URL;
    const realm = deps.realm || process.env.KEYCLOAK_REALM;
    if (!baseUrl || !realm) throw new KeycloakDegradedError('Keycloak URL/realm not configured');
    return `${baseUrl}/admin/realms/${realm}`;
  }

  async function call(method, path, body = null) {
    const fetchImpl = deps.fetchImpl || fetch;
    const doFetch = async () => {
      const token = await getMinter().getToken();
      const options = {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      };
      if (body !== null) options.body = JSON.stringify(body);
      return fetchImpl(`${realmBase()}${path}`, options);
    };

    let response;
    try {
      response = await doFetch();
      // Lazy refresh on 401 — one retry, then it is real.
      if (response.status === 401) {
        minter.invalidate();
        response = await doFetch();
      }
    } catch (err) {
      throw new KeycloakDegradedError(`Keycloak unreachable (${method} ${path}): ${err.message}`, err);
    }

    if (response.status === 404) throw new KeycloakNotFoundError(`not found: ${method} ${path}`);
    if (response.status >= 500) {
      throw new KeycloakDegradedError(`Keycloak degraded (${response.status}) on ${method} ${path}`);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      const err = new Error(`Keycloak API error ${response.status} on ${method} ${path}: ${text.slice(0, 200)}`);
      err.status = response.status;
      throw err;
    }
    if (response.status === 204) return null;
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  function assertNotProtected(name) {
    if (name === 'naat-base' || name === 'naat-curation') {
      throw new Error(`naat-groups: the provisioner can never touch ${name}`);
    }
  }

  const api = {
    async listUserGroups(sub) {
      const rows = await call('GET', `/users/${encodeURIComponent(sub)}/groups?max=500`);
      return (rows || []).map((g) => ({ id: g.id, name: g.name }));
    },

    async addToGroup(sub, groupId) {
      // PUT is idempotent in Keycloak (204 already-member, 204 newly-member).
      await call('PUT', `/users/${encodeURIComponent(sub)}/groups/${encodeURIComponent(groupId)}`);
    },

    async removeFromGroup(sub, groupId) {
      await call('DELETE', `/users/${encodeURIComponent(sub)}/groups/${encodeURIComponent(groupId)}`);
    },

    async findGroupByName(name) {
      assertNotProtected(name);
      const rows = await call('GET', `/groups?search=${encodeURIComponent(name)}&exact=true&max=50`);
      const hit = (rows || []).find((g) => g.name === name);
      return hit ? { id: hit.id, name: hit.name } : null;
    }
  };

  assertPort(api, 'keycloak-groups', ['listUserGroups', 'addToGroup', 'removeFromGroup', 'findGroupByName']);
  return api;
}

module.exports = { createKeycloakGroups, KeycloakDegradedError, KeycloakNotFoundError };
