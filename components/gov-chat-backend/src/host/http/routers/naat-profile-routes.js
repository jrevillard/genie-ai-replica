'use strict';

// src/host/http/routers/naat-profile-routes.js — the S2S replication edge of
// the NAAT profile sync. Fail-closed by construction:
//
//   - the whole router 404s unless NAAT_SYNC_INTERNAL_ENABLED=1 (the
//     OKF_ENABLED feature-flag pattern);
//   - mounted on the INTERNAL compose network only (no Kong route — the NAAT
//     backend reaches it over LAN/VPN);
//   - every request needs a Keycloak service JWT from the naat-profile-client
//     service account carrying the realm role naat-profile-replicator —
//     verified with the shared verifier (the same one that checks user
//     tokens), then the role claim. Wrong client (no role) = 403; no/invalid
//     token = 401. NEVER genie-proxy-client: its service account does not
//     hold the role, so its tokens fail the role check by construction.
//
//   POST /            { genieSub, iss, profile, profileVersion, replicationId }
//     200 { applied: { added, removed } } · 202 degraded (queued retry) ·
//     400 validation · 409 stale profileVersion
//   GET /:genieSub    applied groups + last-replication diagnostics (ops +
//     the NAAT dead-letter debugger); same replicator role required.

const express = require('express');

// Specific shared modules, NOT the barrel — the barrel pulls
// security-middleware into unit-test resolution (see the groups adapter
// note); logger + the connection service resolve standalone.
const { logger } = require('../../../../shared-lib/logger');
const { getTokenVerifier } = require('../middleware/keycloak-auth-middleware');
const {
  reconcile,
  getApplied,
  queueForRetry,
  StaleProfileVersionError,
  ProfileValidationError
} = require('../../identity/naat-provisioning-service');
// The dimensions spec is CONFIG (committed copy of naat-data's tables) —
// required, not inlined: the drift test owns its correctness.
const DIMENSIONS_SPEC = require('../../../../config/naat-profile-dimensions.json');

const REQUIRED_ROLE = 'naat-profile-replicator';

// The DB handle is INJECTED by the composition root (setRouteDeps from
// main.js — main may import the shared-lib barrel and call its methods; a
// deep import here could not, the import-contract gate pins own-property
// members only). Without an injected handle the route answers 500 instead
// of guessing (fail-closed).
let routeDeps = null;
function setRouteDeps(deps) {
  if (!deps || typeof deps.getDb !== 'function') {
    throw new TypeError('naat-profile-routes: setRouteDeps requires { getDb }');
  }
  routeDeps = deps;
}

// The verifier is the composition root's injected instance (shared with the
// user-auth middleware — one verified-identity source). Tests inject their
// own through deps.tokenVerifier; a request that arrives before any verifier
// was injected fails CLOSED (500 AUTH_NOT_CONFIGURED).
function verifierFor(deps) {
  if (deps.tokenVerifier) return deps.tokenVerifier;
  return getTokenVerifier();
}

/**
 * @param {Object} deps - injected by the composition root
 * @param {Object} deps.dimensionsSpec - the committed dimensions spec
 * @param {Function} deps.getDb - resolves the live Arango handle
 * @param {Object} [deps.logger]
 */
module.exports = function naatProfileRoutes(depsArg) {
  // The composition root mounts this router with no injected service — and
  // registerRoutes calls routeModule(service) with service = null for such
  // routes (the `= {}` default would NOT cover null, only undefined — the
  // factory then threw and the route was skipped at boot, feature dead
  // while the suite stayed green). `|| {}` covers both.
  const arg = depsArg || {};
  const deps = {
    dimensionsSpec: arg.dimensionsSpec || DIMENSIONS_SPEC,
    getDb: arg.getDb || (routeDeps && routeDeps.getDb) || null,
    logger: arg.logger || logger,
    tokenVerifier: arg.tokenVerifier || null
  };
  const log = deps.logger;
  const router = express.Router();

  const enabled = () => String(process.env.NAAT_SYNC_INTERNAL_ENABLED) === '1';

  router.use((req, res, next) => {
    // The public edge must NEVER carry this path: Kong's api-fallback
    // (Compose) and the HTTPRoute /api/ rule (chart) would otherwise
    // forward it from the internet. The edge answers 404 at nginx /
    // annotates with the marker header (httproute.yaml) — refuse any
    // request that still carries it, flag on or off.
    if (req.get('X-NAAT-Internal-Blocked')) {
      return res.status(404).json({ error: 'Not found' });
    }
    if (!enabled()) return res.status(404).json({ error: 'Not found' });
    next();
  });

  const requireReplicator = async (req, res, next) => {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (!token) {
      return res.status(401).json({ error: 'Bearer token required' });
    }
    const verifier = verifierFor(deps);
    if (!verifier || typeof verifier.verify !== 'function') {
      return res.status(500).json({ error: 'AUTH_NOT_CONFIGURED' });
    }
    let claims;
    try {
      claims = await verifier.verify(token);
    } catch {
      return res.status(401).json({ error: 'Invalid token' });
    }
    const roles =
      claims && claims.realm_access && Array.isArray(claims.realm_access.roles) ? claims.realm_access.roles : [];
    if (!roles.includes(REQUIRED_ROLE)) {
      log.warn('[NaatProfileRoutes] replicator role missing', {
        iss: claims && claims.iss,
        sub: claims && claims.sub
      });
      return res.status(403).json({ error: 'naat-profile-replicator role required' });
    }
    // Optional client pin (KC_NAAT_PROFILE_CLIENT_ID, the compose/env docs
    // describe it): when set, the token must NAME that client (azp / client
    // id claim). Default unset = role-pinned only — any service account
    // holding the replicator role is accepted.
    const pinnedClient = process.env.KC_NAAT_PROFILE_CLIENT_ID;
    if (pinnedClient) {
      const namedClient = claims.azp || claims.client_id || null;
      if (namedClient !== pinnedClient) {
        log.warn('[NaatProfileRoutes] token does not name the pinned client', {
          azp: namedClient,
          pinnedClient
        });
        return res.status(403).json({ error: 'token does not name the pinned client' });
      }
    }
    req.serviceClaims = claims;
    next();
  };

  router.post('/', requireReplicator, async (req, res) => {
    const payload = req.body || {};
    const callDeps = { ...deps };
    try {
      const result = await reconcile(payload, callDeps);
      return res.status(200).json(result);
    } catch (err) {
      if (err instanceof ProfileValidationError) {
        return res.status(400).json({ error: err.message });
      }
      if (err instanceof StaleProfileVersionError) {
        return res.status(409).json({
          error: err.message,
          appliedVersion: err.appliedVersion
        });
      }
      if (err && err.missingUser) {
        // NAAT-only user, never provisioned in the BFF (users docs are
        // created lazily at the user's first authenticated BFF request).
        // 404 lets the NAAT outbox dead-letter instead of retrying forever.
        return res.status(404).json({ error: 'user-not-found', genieSub: payload.genieSub });
      }
      if (err.degraded) {
        queueForRetry({ payload }, callDeps);
        log.warn('[NaatProfileRoutes] Keycloak degraded — queued for retry', {
          genieSub: payload.genieSub,
          replicationId: payload.replicationId
        });
        return res.status(202).json({ queued: true, reason: 'keycloak-degraded' });
      }
      log.error('[NaatProfileRoutes] reconcile failed', { error: err.message });
      return res.status(500).json({ error: 'reconcile failed' });
    }
  });

  router.get('/:genieSub', requireReplicator, async (req, res) => {
    try {
      return res.status(200).json(await getApplied(req.params.genieSub, { ...deps }));
    } catch (err) {
      log.error('[NaatProfileRoutes] diagnostics read failed', { error: err.message });
      return res.status(500).json({ error: 'diagnostics read failed' });
    }
  });

  return router;
};

module.exports.setRouteDeps = setRouteDeps;
