// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// ADAPTER — the Keycloak Admin transport over fetch (MR 3d of the
<<<<<<< HEAD
// hexagonal carry-over, #2711). Carried verbatim from
// services/keycloak-access-service.js: the bearer injection, the abort
=======
// hexagonal carry-over, #2711). Carried verbatim from the wiring that the
// barrel's keycloakAccessService() now composes: the bearer injection, the abort
>>>>>>> origin/main
// timeout, the ONE refresh-retry on a 401 (the minter's cache invalidated
// so the replay mints fresh, not the just-rejected token), and the
// require-time const capture contract (one suite stages env only around
// the require; the per-use env fallbacks preserved). fetch, the minter
// factory and the logger are INJECTED (C3: no package/shared-lib imports).

const { assertPort } = require('../../domain/port-check');
const { PORT_MEMBERS } = require('../../ports/keycloak-admin');

const FETCH_TIMEOUT_MS = 10_000;

/**
 * @param {{
 *   fetchImpl: Function,
 *   createMinter: (opts: object) => object,
 *   logger: {info: Function, error: Function, warn: Function, debug: Function},
 *   consts: {keycloakUrl: string|undefined, keycloakRealm: string|undefined,
 *            clientId: string|undefined, clientSecret: string|undefined}
 * }} deps — consts are the REQUIRE-TIME captured values (the shim captures
 *   them at module load exactly like the legacy module did).
 */
function createKeycloakAdmin({ fetchImpl, createMinter, logger, consts }) {
  // Built LAZILY (first use) so the endpoint derives from the env as it
  // stands when the service is first exercised (the historical test pattern
  // stages env after module load).
  let _minter = null;
  function minter() {
    if (!_minter) {
      // The load-time consts FIRST (the require-time capture contract — one
      // suite stages env only around the require), falling back to the env
      // AS IT STANDS at first use (the other suite stages env per test after
      // load; the historical mint URL was built from the same consts either
      // way, and the fetch seam is URL-agnostic).
      const kcUrl = consts.keycloakUrl || process.env.KEYCLOAK_URL;
      const kcRealm = consts.keycloakRealm || process.env.KEYCLOAK_REALM;
      _minter = createMinter({
        clientId: consts.clientId || process.env.KC_OKF_ACCESS_CLIENT_ID || 'genie-proxy-client',
        clientSecret: consts.clientSecret || process.env.KC_OKF_ACCESS_CLIENT_SECRET || '',
        tokenEndpoints: kcUrl && kcRealm ? [`${kcUrl}/realms/${kcRealm}/protocol/openid-connect/token`] : [],
        timeoutMs: FETCH_TIMEOUT_MS,
        logger
      });
    }
    return _minter;
  }

  async function getServiceAccountToken() {
    try {
      return await minter().getToken();
    } catch (err) {
      // The shared minter's failure names every endpoint it tried; the
      // route contract here stays the historical 502.
      logger.error('OKF access: service account token failed', { error: err.message.slice(0, 300) });
      throw Object.assign(new Error(`service account token failed: ${err.message.slice(0, 120)}`), { statusCode: 502 });
    }
  }

  async function call(method, path, body = null, retried = false) {
    const token = await getServiceAccountToken();
    const options = {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    };
    if (body !== null) options.body = JSON.stringify(body);
    const response = await fetchImpl(`${consts.keycloakUrl}/admin/realms/${consts.keycloakRealm}${path}`, options);
    // Token expiry between calls — one refresh retry (the minter's cache is
    // invalidated so the replay mints fresh, not the just-rejected token).
    if (response.status === 401 && !retried) {
      minter().invalidate();
      return call(method, path, body, true);
    }
    return { ok: response.ok, status: response.status, text: () => response.text() };
  }

  const port = {
    call,
    invalidateTokenCache: () => {
      if (_minter) _minter.invalidate();
    }
  };
  assertPort(port, 'keycloak-admin', PORT_MEMBERS);
  return port;
}

module.exports = { createKeycloakAdmin };
