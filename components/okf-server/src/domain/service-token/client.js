// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// DOMAIN — the service-token client (MR 3c of the hexagonal carry-over,
// #2711). Service-account token minting for okf-server → document-repository
// AND dataprep HTTP (Story 2.9.1, AC 4; the drain's constituency widened by
// #1358 — see the egress allowlist below for how the second one was nearly
// lost). Mirrors the proven dataprep pattern
// (genie-ai-overlay/dataprep/keycloak_service_account.py): cached with
// expiry + 30s buffer, single-flight refresh, clear errors — all in the
// shared minter, which the factory builds through the injected
// createMinter (R1: the domain imports no module, shared-lib included).
//
// The factory owns the POLICY: the endpoint precedence (#1636), the
// unconfigured memo, the egress allowlist (#1358, deny-by-default and
// config-driven) and the 401-retry-once verbs (#1168/#978). The transport
// (mint + raw HTTP) lives behind the token-mint port.
//
// Token endpoint base precedence (#1636 mint-first-public): KEYCLOAK_URL (the
// PUBLIC url — the mint host stamps iss and chatqna accepts only this issuer,
// so it must be primary) → KEYCLOAK_INTERNAL_URL (container-reachable
// failover — the consumer-side JWKS var) → KEYCLOAK_PUBLIC_URL (browser-facing
// alias — LAST, never first: a service-account mint is server-to-server and
// the public alias is routinely unreachable from inside the container).
// MINTING FAILOVERS across every candidate (live-caught 2026-09-01: with only
// the public https://localhost/auth reachable-from-a-browser, the mint died
// with "socket disconnected before secure TLS" and the ingest worker could
// not drain at all — the winner is cached so refreshes skip dead endpoints).

const { assertPort } = require('../port-check');
<<<<<<< HEAD
const { PORT_MEMBERS } = require('../../ports/token-transport');
=======
>>>>>>> origin/main

const BUFFER_SECONDS = 30;

/**
 * @param {{
 *   env: Record<string, string|undefined>,
 *   config: () => object,
 *   logger: {info: Function, error: Function, warn: Function, debug: Function},
 *   createMinter: (opts: object) => object,
 *   transport: {mintAt: Function, request: Function}
 * }} deps — env is injected LIVE (the shim passes process.env itself); config
 *   is a call-time resolver so a deployment override can never drift from
 *   what the callers actually build.
 */
function createServiceTokenClient({ env, config, logger, createMinter, transport }) {
<<<<<<< HEAD
  assertPort(transport, 'token-transport', PORT_MEMBERS);
=======
  assertPort(transport, 'token-transport', ['mintAt', 'request']);
>>>>>>> origin/main

  // Lazy env reads (test-friendly: env may be set after construction — the
  // reads go through the LIVE injected object per call).
  const KC_REALM = () => env.KEYCLOAK_REALM || 'genie';
  const CLIENT_ID = () => env.KC_OKF_SERVER_CLIENT_ID || 'okf-server';
  const CLIENT_SECRET = () => env.KC_OKF_SERVER_CLIENT_SECRET || '';

  let _minter = null; // created lazily so the first call sees the settled env
  let _warnedUnconfigured = false;

  function tokenEndpointCandidates() {
    // MINT-FIRST-PUBLIC (#1636, 2026-11-07): the mint host stamps iss into the
    // token (this realm has no pinned frontendUrl) and chatqna's validator
    // accepts only the issuer derived from the PUBLIC KEYCLOAK_URL — so the
    // PUBLIC URL must be the primary mint endpoint or every okf-server-minted
    // token 401s at chatqna (live: all RAGAS serve-mode runs aborted when
    // KEYCLOAK_INTERNAL_URL was set and internal-first minting produced
    // internal-issuer tokens). Order: KEYCLOAK_URL (public/issuer-consistent)
    // → KEYCLOAK_INTERNAL_URL (container-local, reachable failover) →
    // KEYCLOAK_PUBLIC_URL (browser alias, often TLS-dead from inside the
    // container — live-caught 2026-09-01) → compose default.
    const bases = [env.KEYCLOAK_URL, env.KEYCLOAK_INTERNAL_URL, env.KEYCLOAK_PUBLIC_URL, 'http://keycloak:8080'];
    const unique = [...new Set(bases.filter(Boolean).map((b) => b.replace(/\/$/, '')))];
    return unique.map((base) => `${base}/realms/${KC_REALM()}/protocol/openid-connect/token`);
  }

  function tokenEndpoint() {
    // Documented precedence (first candidate); the minter failovers across all.
    return tokenEndpointCandidates()[0];
  }

  /** The ONE minter (#1168): cache + single-flight + endpoint failover live in
   * shared-lib; this client keeps only its transport, its env contract and its
   * egress policy. Created lazily so the first call reads the settled env
   * (the historical test-friendly pattern); _resetForTesting drops it. */
  function minter() {
    if (!_minter) {
      _minter = createMinter({
        clientId: CLIENT_ID(),
        clientSecret: CLIENT_SECRET(),
        tokenEndpoints: tokenEndpointCandidates(),
        bufferSeconds: BUFFER_SECONDS,
        timeoutMs: 5000,
        mintAt: transport.mintAt,
        logger
      });
    }
    return _minter;
  }

  /** True when the client credentials env is absent — calls proceed WITHOUT a
   * token (doc-repo will 401); a loud one-time warning names the env vars. */
  function isUnconfigured() {
    if (!CLIENT_SECRET()) {
      if (!_warnedUnconfigured) {
        _warnedUnconfigured = true;
        logger.warn(
          'KC_OKF_SERVER_CLIENT_SECRET is not set — okf-server → document-repository/dataprep calls will be UNAUTHENTICATED and rejected (401). Set KC_OKF_SERVER_CLIENT_ID/SECRET (the okf-server Keycloak client from Story 6.1).'
        );
      }
      return true;
    }
    return false;
  }

  /**
   * Get a valid service-account token (cached with expiry + buffer; single-flight
   * refresh; endpoint failover with winner memory — all in the shared minter).
   * @returns {Promise<string|null>} null when unconfigured (caller proceeds unauthenticated).
   */
  async function getServiceToken() {
    if (isUnconfigured()) return null;
    return minter().getToken();
  }

  /** Authenticated axios surface for okf-server → internal services HTTP
   * (document-repository AND dataprep — see the egress allowlist below for
   * how the second constituency was nearly lost). Injects the Bearer when
   * configured. A 401 from the target (stale cached token — e.g. Keycloak
   * restarted) resets the cache, re-mints, and retries ONCE; a second 401
   * propagates (the caller decides retry policy). */
  function withAuth(token, opts) {
    return { ...opts, headers: { ...(opts.headers || {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } };
  }
  function isUnauthorized(err) {
    return Boolean(err && err.response && err.response.status === 401);
  }
  // Egress allowlist (review 2026-10-29 wave 2; widened 2026-11-03 — #1358):
  // every authedAxios call must target one of the TWO internal services this
  // wrapper serves — document-repository (the original, largest constituency)
  // and dataprep (the ingest drain's liveness probe, pre-POST retract and
  // concept POST have routed through here since the MR1 foundation). Wave 2
  // audited the nine OTHER consumer files (all doc-repo) but not the worker's
  // dataprep URLs, so the guard shipped doc-repo-only and fail-closed every
  // drain cycle at step 0 until the widening. The wrapper still attracts SAST
  // SSRF findings because it accepts an arbitrary url — this one check at the
  // choke point keeps the arbitrary-url case unreachable while the allowed
  // set stays deny-by-default and config-driven: both bases come from the
  // same env the config module reads (call-time require), so a deployment
  // override can never drift from what the callers actually build.
  function assertAllowedUrl(url) {
    const cfg = config();
    const bases = [env.DOCUMENT_REPOSITORY_URL || cfg.documentRepository.url, env.DATAPREP_URL || cfg.dataprep.url];
    let origin;
    try {
      origin = new URL(url).origin;
    } catch {
      throw new Error(`service-token: rejected malformed url: ${String(url).slice(0, 80)}`);
    }
    const allowed = bases.map((b) => new URL(b).origin);
    if (!allowed.includes(origin)) {
      throw new Error(
        `service-token: egress to ${origin} is not the configured document repository or dataprep service (${allowed.join(' or ')})`
      );
    }
  }

  // Every verb routes through the allowlist first, then the shared
  // 401-retry-once shape.
  async function guardedRequest(method, url, body, opts = {}) {
    assertAllowedUrl(url);
    const token = await getServiceToken();
    try {
      return await transport.request(method, url, body, withAuth(token, opts));
    } catch (err) {
      if (!isUnauthorized(err)) throw err;
      if (_minter) _minter.invalidate();
      return transport.request(method, url, body, withAuth(await getServiceToken(), opts));
    }
  }

  const authedAxios = {
    // Story 4.8-amend (bundle state machine): the internal controller PATCHes
    // the bundle zip's doc-repo status (Pending → Ingesting → Ingested|Error).
    // Story #978 lifecycle: publish SUPERSEDES the previous bundle zip — the
    // stale artifact is deleted from doc-repo (one live bundle per repo).
    // Same 401-retry shape across all four verbs (the shared guardedRequest).
    async get(url, opts = {}) {
      return guardedRequest('get', url, undefined, opts);
    },
    async post(url, body, opts = {}) {
      return guardedRequest('post', url, body, opts);
    },
    async patch(url, body, opts = {}) {
      return guardedRequest('patch', url, body, opts);
    },
    async delete(url, opts = {}) {
      return guardedRequest('delete', url, undefined, opts);
    }
  };

  /** Test hook: drop the cache AND the lazily-built minter (the next call
   * re-reads the env — the historical test pattern). */
  function _resetForTesting() {
    _minter = null;
    _warnedUnconfigured = false;
  }

  return {
    getServiceToken,
    authedAxios,
    tokenEndpoint,
    tokenEndpointCandidates,
    _assertAllowedUrl: assertAllowedUrl,
    _resetForTesting
  };
}

module.exports = { createServiceTokenClient };
