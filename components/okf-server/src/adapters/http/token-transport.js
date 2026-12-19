// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// ADAPTER — the service-token transport over axios (MR 3c of the hexagonal
// carry-over, #2711). Carried verbatim from services/service-token.js when
// the logic moved into the hexagon: the 5-second mint timeout (not the
// shared default's 10 s), and the https endpoints honoring the deployment's
// skip-verify escape hatches (NODE_TLS_REJECT_UNAUTHORIZED=0 /
// KEYCLOAK_SSL_SKIP_VERIFY=1) through an agent — behavior the plain-fetch
// default transport does not carry.

const { assertPort } = require('../../domain/port-check');
<<<<<<< HEAD
const { PORT_MEMBERS } = require('../../ports/token-transport');
=======
>>>>>>> origin/main

/**
 * @param {{
 *   axiosImpl: object,
 *   env: Record<string, string|undefined>,
 *   httpsAgentFactory: (opts: object) => object
 * }} deps — axiosImpl/env/the https constructor are injected by the shim
 *   (C3: the adapter imports neither packages nor shared-lib).
 */
function createTokenTransport({ axiosImpl, env, httpsAgentFactory }) {
  /** The raw mint transport (kept on axios verbatim). */
  async function mintAt(endpoint) {
    const clientId = env.KC_OKF_SERVER_CLIENT_ID || 'okf-server';
    const clientSecret = env.KC_OKF_SERVER_CLIENT_SECRET || '';
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret
    });
    const https = endpoint.startsWith('https');
    const resp = await axiosImpl.post(endpoint, body, {
      timeout: 5000,
      ...(https && (env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || env.KEYCLOAK_SSL_SKIP_VERIFY === '1')
        ? { httpsAgent: httpsAgentFactory({ rejectUnauthorized: false }) }
        : {})
    });
    const data = resp.data || {};
    if (!data.access_token) {
      throw new Error('response missing access_token');
    }
    return data;
  }

  async function request(method, url, body, opts) {
    if (method === 'delete' || method === 'get') return axiosImpl[method](url, opts);
    return axiosImpl[method](url, body, opts);
  }

  const port = { mintAt, request };
<<<<<<< HEAD
  assertPort(port, 'token-transport', PORT_MEMBERS);
=======
  assertPort(port, 'token-transport', ['mintAt', 'request']);
>>>>>>> origin/main
  return port;
}

module.exports = { createTokenTransport };
