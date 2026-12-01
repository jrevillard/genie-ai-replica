// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Thin OKF auth middleware — uses the SHARED keycloak-auth-service (imported from shared/lib),
// which has the KEYCLOAK_PUBLIC_URL split-URL issuer alias. No service-specific OIDC code.
const keycloakAuthService = require('../shared-lib/keycloak-auth-service');
const { logger } = require('../shared-lib/logger');

/**
 * Per-route Keycloak OIDC authentication. Verifies the Bearer JWT via the shared
 * keycloak-auth-service (jose/JWKS + issuer). On success attaches req.user = payload.
 */
/**
 * Parse `okf:{tenant}:{repo}:{read|admin}` scopes from the verified payload.
 * Sources: `okf_scopes` claim (array OR space-separated string) first, then the
 * standard `scope` claim (space-separated), then realm ROLE NAMES that ARE
 * scope strings (6-1c group grants — see the note at the third source below).
 * Only `okf:`-prefixed string entries are kept; duplicates removed, order
 * preserved (Story 6.1 / ADR-okf-025 D16-a).
 */
function parseOkfScopes(payload) {
  const out = [];
  const seen = new Set();
  const push = (entry) => {
    if (typeof entry === 'string' && entry.startsWith('okf:') && !seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  };
  const p = payload || {};
  if (Array.isArray(p.okf_scopes)) {
    // Array elements may themselves be space-joined (a single multivalued
    // attribute holding "okf:a:b:read okf:c:d:admin") — split them too.
    p.okf_scopes.forEach((el) => {
      if (typeof el === 'string') el.split(/\s+/).forEach(push);
      else push(el);
    });
  } else if (typeof p.okf_scopes === 'string') {
    p.okf_scopes.split(/\s+/).forEach(push);
  }
  if (typeof p.scope === 'string') {
    p.scope.split(/\s+/).forEach(push);
  }
  // Source 3 (Story 6-1c, enterprise scale): realm ROLE NAMES that ARE scope
  // strings. Roles named `okf:{tenant}:{repo}:{level}` can be assigned to a
  // user directly or inherited from a GROUP (verified live on KC 26: a user
  // whose only path to the role is group membership carries it in
  // realm_access.roles) — one grant operation scales to any member count,
  // and Keycloak's own UI/API manages bulk membership.
  if (p.realm_access && Array.isArray(p.realm_access.roles)) {
    p.realm_access.roles.forEach(push);
  }
  return out;
}

async function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    return res.status(401).json({ error: 'TOKEN_INVALID', message: 'Missing Authorization header', details: {} });
  }
  // RFC 6750 §2.1: the Bearer scheme is case-insensitive (accept bearer/Bearer/BEARER).
  const match = authHeader.match(/^\s*bearer\s+(.+)$/i);
  if (!match) {
    return res.status(401).json({ error: 'TOKEN_INVALID', message: 'Malformed Authorization header', details: {} });
  }
  const token = match[1].trim();
  // Opt-in audience binding (RFC 8707, Story 6.1): OKF_AUDIENCE gates the check —
  // unset = historical behavior (no audience validation in the shared verifier).
  // Trimmed: a stray whitespace value must not silently reject every token.
  const okfAudience = (process.env.OKF_AUDIENCE || '').trim();
  const verifyOpts = okfAudience ? { audience: okfAudience } : {};
  try {
    const payload = await keycloakAuthService.verifyToken(token, verifyOpts);
    if (!payload) {
      return res.status(401).json({ error: 'TOKEN_INVALID', message: 'Token verification failed', details: {} });
    }
    req.user = payload;
    // Authorization context (Story 6.1): scopes + bootstrap super-role.
    req.okfScopes = parseOkfScopes(payload);
    req.okfIsSuperAdmin = !!(
      payload.realm_access &&
      Array.isArray(payload.realm_access.roles) &&
      payload.realm_access.roles.includes('tools-admin')
    );
    next();
  } catch (err) {
    if (err && err.code === 'AUTH_SERVICE_UNAVAILABLE') {
      // An infrastructure outage must not flood the error stream with
      // per-request entries and bury genuine 401 root causes (the doc-repo
      // middleware makes the same choice): warn-level. Keycloak being
      // unreachable for the verifier — the INIT path (discovery/JWKS
      // bootstrap, or the retry cooldown after it) and, since the
      // verifier's mid-life classification (#1723), a key-set fetch failure
      // after a successful init too — is NOT a bad token. 503, the doc-repo
      // contract the frontend httpService handles: a 401 here would tell
      // the client its session had died and send it to the login page
      // during an infrastructure outage.
      // The detail rides IN the message string, not as structured meta:
      // the shared log format drops the meta object (live 2026-12-01: a
      // real outage's warn reached VictoriaLogs carrying ONLY the message —
      // the {error, path} object never survived the fluentd→collector hop),
      // so a message without the detail names no hostname and no cause.
      logger.warn('OKF auth service unavailable: ' + err.message + ' (path ' + req.path + ')');
      return res.status(503).json({
        error: 'AUTH_SERVICE_UNAVAILABLE',
        message: 'Authentication service unavailable',
        details: {}
      });
    }
    logger.error('OKF auth error', { error: err.message, path: req.path });
    // An expired token is a genuine token failure with its own CODE: the
    // document-repository middleware and the web app both distinguish it from
    // a rejected token, and the fixed message keeps the internal text out.
    if (err && err.code === 'TOKEN_EXPIRED') {
      return res.status(401).json({ error: 'TOKEN_EXPIRED', message: 'Token has expired', details: {} });
    }
    // Any other verification failure: 401 TOKEN_INVALID with a FIXED message.
    // The verifier's internal text (issuer mismatch, JWKS key id, decoding
    // detail) stays in the log above and never reaches the client. The body
    // shape mirrors the document-repository middleware exactly.
    return res.status(401).json({ error: 'TOKEN_INVALID', message: 'Token verification failed', details: {} });
  }
}

module.exports = { authenticate, parseOkfScopes };
