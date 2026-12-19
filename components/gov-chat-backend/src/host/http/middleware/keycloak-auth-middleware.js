'use strict';

const { assertPort } = require('../../../domain/port-check');
const userProvisioningService = require('../../identity/user-provisioning-service');
const { logger } = require('../../../../shared-lib');
<<<<<<< HEAD
// The marker's key is the verifier's OWN export (shared vocabulary): a bare
// string here left both suites green while a rename silently stopped the
// expiry probe (#1766). Read LAZILY from the LIGHT markers module inside the
// expiry branch - requiring the auth SERVICE would pull the ESM-only jose
// into every suite that loads the middleware.
=======
>>>>>>> origin/main

// The token-verifier port's members. A connector that misses one is a wiring
// defect and must surface at construction, never at the first request.
const TOKEN_VERIFIER_METHODS = ['verify', 'acceptedIssuers', 'checkAccountStatus'];

// The verifier is injected: the composition root (main.js) wires the Keycloak
// connector, tests substitute their own via setTokenVerifier.
let tokenVerifier = null;

/**
 * Replace the token verifier (tests, or a host that wires another connector).
 * @param {Object} verifier - A connector implementing the token-verifier port
 * @returns {() => void} restores the previous verifier
 */
function setTokenVerifier(verifier) {
  assertPort(verifier, 'token-verifier', TOKEN_VERIFIER_METHODS);
  const previous = tokenVerifier;
  tokenVerifier = verifier;
  return () => {
    tokenVerifier = previous;
  };
}

/**
 * Public routes that do not require authentication
 */
const PUBLIC_PATHS = [
  '/health',
  '/api/health',
  '/api-docs',
  '/api-docs/',
  '/docs',
  '/api/auth/callback',
  '/api/auth/logout/callback'
];

/**
 * Check if a given path is a public route
 * @param {string} path - Request path
 * @returns {boolean} True if path is public
 */
function isPublicRoute(path) {
  // Check static public paths
  const isStaticPublic = PUBLIC_PATHS.some((publicPath) => {
    if (publicPath.endsWith('/')) {
      return path === publicPath || path.startsWith(publicPath);
    }
    return path === publicPath || path.startsWith(publicPath + '/');
  });
  if (isStaticPublic) return true;

  return false;
}

/**
 * Extract Bearer token from Authorization header
 * @param {Object} req - Express request
 * @returns {string|null} Token string or null
 */
function extractBearerToken(req) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.substring(7);
  if (!token) {
    return null;
  }
  return token;
}

/**
 * Keycloak Auth Middleware — validates Keycloak tokens on protected routes
 */
const keycloakAuthMiddleware = {
  /**
   * Authenticate request using Keycloak JWT
   * @param {Object} req - Express request
   * @param {Object} res - Express response
   * @param {Function} next - Express next middleware
   */
  async authenticate(req, res, next) {
    // Skip auth for public routes
    // Use originalUrl (full path) because req.path is relative to mount point
    // when middleware is mounted via app.use(basePath, middleware, ...)
    const path = req.originalUrl || req.path || req.url || '/';
    if (isPublicRoute(path)) {
      return next();
    }

    if (!tokenVerifier) {
      logger.error('[KeycloakAuth Middleware] token verifier was not injected by the composition root');
      return res.status(500).json({
        error: 'AUTH_NOT_CONFIGURED',
        message: 'Authentication is not configured',
        details: {}
      });
    }

    try {
      const token = extractBearerToken(req);

      if (!token) {
        return res.status(401).json({
          error: 'TOKEN_INVALID',
          message: 'Missing or malformed Authorization header',
          details: {}
        });
      }

      // Extract issuer and sub from token for potential Keycloak introspection
      // Parse once to avoid duplication - payload only used for introspection URL construction
      let tokenIssuer;
      let tokenPayload;
      try {
        tokenPayload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        tokenIssuer = tokenPayload.iss;
      } catch {
        // If we can't extract issuer, we'll skip introspection
      }

      try {
        const decoded = await tokenVerifier.verify(token);

        // Provision or update user in ArangoDB. The auth context rides along
        // so the provisioner's reactivation gate (#1438) can consult Keycloak
        // with the very token that was just verified.
        let user;
        try {
          user = await userProvisioningService.provisionUser(decoded, { token, issuer: decoded.iss });
        } catch (provisioningErr) {
          logger.error(`[KeycloakAuth Middleware] Provisioning failed: ${provisioningErr.message}`);
          return res.status(500).json({
            error: 'PROVISIONING_FAILED',
            message: 'User provisioning failed',
            details: {}
          });
        }

        // Soft-deleted users are blocked (defense-in-depth)
        if (user.deleted === true) {
          return res.status(403).json({
            error: 'FORBIDDEN',
            message: 'User account is deactivated',
            details: {}
          });
        }

        // Attach ArangoDB user document to request
        req.user = user;

        // Preserve JWT claims for downstream use
        req.claims = decoded;

        next();
      } catch (err) {
        // The auth service is unreachable — the verifier reports it as
        // AUTH_SERVICE_UNAVAILABLE. That is an infrastructure outage, NOT a
        // dead session: answering 401 here sends every user to the login
        // page, because the frontend's axios-instance 401 interceptor treats
        // 401 as "your token died" (silent refresh, then redirect to
        // Keycloak). 503 with the
        // fixed body is the contract the document repository already
        // answers and the frontend already understands (#1722).
        if (err.code === 'AUTH_SERVICE_UNAVAILABLE') {
          logger.warn(`[KeycloakAuth Middleware] Authentication service unavailable: ${err.message}`);
          return res.status(503).json({
            error: 'AUTH_SERVICE_UNAVAILABLE',
            message: 'Authentication service unavailable',
            details: {}
          });
        }

        if (err.code === 'TOKEN_EXPIRED') {
          // Check user status in Keycloak via UserInfo to determine if disabled/deleted.
          // The probe runs ONLY for an expiry the VERIFIER reported — jose
          // raises JWTExpired after the signature verified, and that branch
          // marks the error `details.signatureVerified` (#1766). A forged
          // token with a past `exp` is classified TOKEN_EXPIRED from the
          // UNVERIFIED payload (the client contract pins that ordering) but
          // carries no marker: probing it would turn an unauthenticated flood
          // into one outbound Keycloak GET per request. The marker's key is
          // the verifier's OWN export — the two components shared a bare
          // string, so a rename on either side left both suites green while
          // every genuine expiry silently stopped probing.
          // tokenIssuer comes from the UNVERIFIED payload. Today the shared
          // verifier resolves the issuer map BEFORE reporting expiry, so a
          // TOKEN_EXPIRED error always names an already-trusted iss — this
          // allow-list is defense-in-depth: should that ordering ever change
          // (or a caller bypass verifyToken), the probe still refuses to GET
          // `${issuer}/protocol/openid-connect/userinfo` for a non-configured
          // issuer.
<<<<<<< HEAD
          const { SIGNATURE_VERIFIED_DETAIL } = require('../../../../shared-lib/keycloak-auth-markers');
          if (
            token &&
            tokenIssuer &&
            tokenPayload &&
            err.details?.[SIGNATURE_VERIFIED_DETAIL] === true &&
            tokenVerifier.acceptedIssuers().includes(tokenIssuer)
          ) {
=======
          if (token && tokenIssuer && tokenPayload && tokenVerifier.acceptedIssuers().includes(tokenIssuer)) {
>>>>>>> origin/main
            const statusResult = await tokenVerifier.checkAccountStatus(token, tokenIssuer);
            if (statusResult && statusResult.disabled) {
              // Update ArangoDB user to reflect disabled status
              try {
                // Reuse already-parsed payload to extract sub for user identification
                const issSub = `${tokenIssuer}#${tokenPayload.sub}`;

                // Find user in ArangoDB and mark as deleted
                const userProvisioningService = require('../../identity/user-provisioning-service');
                await userProvisioningService.markUserAsDeleted(issSub);
                logger.info(`[KeycloakAuth Middleware] Marked user as deleted in ArangoDB: ${issSub}`);
              } catch (updateErr) {
                logger.warn(`[KeycloakAuth Middleware] Failed to mark user as deleted: ${updateErr.message}`);
              }
            }
          }

          return res.status(401).json({
            error: 'TOKEN_EXPIRED',
            message: 'Token has expired',
            details: {}
          });
        }

        return res.status(401).json({
          error: 'TOKEN_INVALID',
          message: 'Token verification failed',
          details: {}
        });
      }
    } catch (error) {
      logger.error(`[KeycloakAuth Middleware] Unexpected error: ${error.message}`);
      return res.status(500).json({
        error: 'INTERNAL_ERROR',
        message: 'Authentication error',
        details: {}
      });
    }
  },

  /**
   * Require admin role — must be used after authenticate
   * @param {Object} req - Express request
   * @param {Object} res - Express response
   * @param {Function} next - Express next middleware
   */
  requireAdmin(req, res, next) {
    // Use JWT claims (req.claims) instead of ArangoDB user (req.user.roles)
    // to avoid stale cached roles when Keycloak role assignments change.
    // req.claims is set from the verified JWT on every request, so it is always fresh.
    const roles = req.claims && req.claims.realm_access && req.claims.realm_access.roles;
    if (!roles || !Array.isArray(roles) || !roles.includes('admin')) {
      logger.warn(
        `[requireAdmin] Access denied for ${req.user?.iss_sub || 'unknown'} — roles: ${JSON.stringify(roles)}`
      );
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'Admin access required',
        details: {}
      });
    }
    next();
  }
};

module.exports = {
  keycloakAuthMiddleware,
  setTokenVerifier,
  PUBLIC_PATHS,
  isPublicRoute
};
