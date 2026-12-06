'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The BFF's service-token minter for the agent leg (#2369, ADR agentic-015
// Decision 2). Agent runs are PRIVATE: the BFF speaks to the agent service
// with ITS OWN identity — a client_credentials bearer minted by the
// dedicated backend-agent-client Keycloak service client — attached as the
// Authorization header of the POST /v1/runs calls. The USER's bearer keeps
// riding the run body for the tool adapters' egress; it authenticates the
// run's outbound legs, never its ingress.
//
// Mirrors the proven okf-server minter (services/service-token.js): the
// shared cache/single-flight/failover core (#1168), the #1636
// mint-first-public endpoint precedence (the mint host stamps iss; the
// agent service's validator accepts the deployment's issuer SET — public
// first, internal failover), and the lazy env reads so a test sees the
// settled env. No authedAxios wrapper and no egress allowlist: this token
// serves exactly one destination — the two internal POST /v1/runs call
// sites (agent-frame-writer.js, agent-json-result.js) — and neither of
// them retries on 401 (the 30 s refresh buffer prevents stale-token
// refreshes; a failed run surfaces to the caller, never silently retried).
//
// Unconfigured (KC_AGENT_CLIENT_SECRET empty): a loud one-time warning and
// NO header — the agent service then refuses every run with its own 401,
// naming the requirement. Fail-closed downstream, never a silent
// downgrade.

const axios = require('axios');
// The DEEP shared-lib spelling (Docker-resolved; the barrel would drag
// shared-lib's whole world — validator, geoip-lite, express-rate-limit —
// which the jest env cannot resolve from the sibling tree). See
// components/CLAUDE.md § deep imports; okf-server's service-token.js is
// the precedent.
const { createClientCredentialsMinter } = require('../shared-lib/client-credentials');
const { logger } = require('../shared-lib/logger');

const BUFFER_SECONDS = 30;

// Lazy env reads (test-friendly: env may be set after module load).
const KC_REALM = () => process.env.KEYCLOAK_REALM || 'genie';
const CLIENT_ID = () => process.env.KC_AGENT_CLIENT_ID || 'backend-agent-client';
const CLIENT_SECRET = () => process.env.KC_AGENT_CLIENT_SECRET || '';

let _minter = null; // created lazily so the first call sees the settled env
let _warnedUnconfigured = false;

function tokenEndpointCandidates() {
  // Mint-first-public (#1636): the PUBLIC url must mint first — the mint
  // host stamps iss and the consuming validators accept the deployment's
  // issuer SET. Order: KEYCLOAK_URL (public/issuer-consistent) →
  // KEYCLOAK_INTERNAL_URL (container-local failover) → KEYCLOAK_PUBLIC_URL
  // (browser alias, often TLS-dead from inside the container) → compose
  // default.
  const bases = [
    process.env.KEYCLOAK_URL,
    process.env.KEYCLOAK_INTERNAL_URL,
    process.env.KEYCLOAK_PUBLIC_URL,
    'http://keycloak:8080'
  ];
  const unique = [...new Set(bases.filter(Boolean).map((b) => b.replace(/\/$/, '')))];
  return unique.map((base) => `${base}/realms/${KC_REALM()}/protocol/openid-connect/token`);
}

/** The raw mint transport, kept on axios verbatim: the timeout is 5 s (not
 * the shared default's 10 s), and the https endpoints honor the
 * deployment's skip-verify escape hatches (NODE_TLS_REJECT_UNAUTHORIZED=0 /
 * KEYCLOAK_SSL_SKIP_VERIFY=1) through an agent — behavior the plain-fetch
 * default transport does not carry. */
async function mintWithAxios(endpoint) {
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: CLIENT_ID(),
    client_secret: CLIENT_SECRET()
  });
  const https = endpoint.startsWith('https');
  const resp = await axios.post(endpoint, body, {
    timeout: 5000,
    ...(https && (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || process.env.KEYCLOAK_SSL_SKIP_VERIFY === '1')
      ? { httpsAgent: new (require('https').Agent)({ rejectUnauthorized: false }) }
      : {})
  });
  const data = resp.data || {};
  if (!data.access_token) {
    throw new Error('response missing access_token');
  }
  return data;
}

/** The ONE minter (#1168): cache + single-flight + endpoint failover live
 * in shared-lib; this file keeps only its transport, its env contract and
 * its single-destination egress note. Created lazily so the first call
 * reads the settled env; _resetForTesting drops it. */
function minter() {
  if (!_minter) {
    _minter = createClientCredentialsMinter({
      clientId: CLIENT_ID(),
      clientSecret: CLIENT_SECRET(),
      tokenEndpoints: tokenEndpointCandidates(),
      bufferSeconds: BUFFER_SECONDS,
      timeoutMs: 5000,
      mintAt: mintWithAxios,
      logger
    });
  }
  return _minter;
}

/** True when the client credentials env is absent — the agent leg proceeds
 * WITHOUT a token (the agent service refuses every run 401); a loud
 * one-time warning names the env vars. */
function isUnconfigured() {
  if (!CLIENT_SECRET()) {
    if (!_warnedUnconfigured) {
      _warnedUnconfigured = true;
      logger.warn(
        'KC_AGENT_CLIENT_SECRET is not set — the BFF cannot authenticate to the agent service and every agent run will be refused (401). Set KC_AGENT_CLIENT_ID/KC_AGENT_CLIENT_SECRET (the dedicated backend-agent-client Keycloak service client, ADR agentic-015).'
      );
    }
    return true;
  }
  return false;
}

/**
 * Get a valid service-account token for the agent leg (cached with expiry
 * + buffer; single-flight refresh; endpoint failover with winner memory —
 * all in the shared minter).
 * @returns {Promise<string|null>} null when unconfigured (callers proceed
 *   without the Authorization header; the agent service refuses 401).
 */
async function getServiceToken() {
  if (isUnconfigured()) return null;
  return minter().getToken();
}

/** Test hook: drop the cache AND the lazily-built minter (the next call
 * re-reads the env — the historical test pattern). */
function _resetForTesting() {
  _minter = null;
  _warnedUnconfigured = false;
}

/**
 * The Authorization headers for one agent-leg call: mint ONCE per run
 * (cached in the minter; a mint failure propagates — the run fails
 * naming the real cause, never silently unauthenticated). The ONE home
 * of the #2369 ingress-header policy, beside the minter both POST call
 * sites share: unconfigured → {} (no header; the agent service refuses
 * the run with its own 401, fail-closed downstream), configured →
 * { Authorization: 'Bearer <service token>' }.
 * @returns {Promise<Object>} headers to spread into the axios call.
 */
async function serviceAuthHeaders() {
  const serviceToken = await getServiceToken();
  return serviceToken ? { Authorization: `Bearer ${serviceToken}` } : {};
}

module.exports = {
  getServiceToken,
  serviceAuthHeaders,
  isConfigured: () => Boolean(CLIENT_SECRET()),
  _resetForTesting
};
