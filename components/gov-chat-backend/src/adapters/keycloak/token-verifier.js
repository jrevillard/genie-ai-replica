// The Keycloak connector of the token-verifier port.
//
// The OIDC/JWKS verification itself lives in the shared verifier
// (components/shared/lib/keycloak-auth-service.js, also consumed by
// okf-server); this adapter is the seam that names the capability in the
// port's vocabulary and keeps the Keycloak-specific surface (issuer map,
// UserInfo probe) inside the connector.
'use strict';

const { assertPort } = require('../../domain/port-check');

// The Keycloak auth service this adapter wraps (not a port of its own).
const KEYCLOAK_AUTH_SERVICE_METHODS = ['verifyToken', 'getConfiguredIssuers', 'checkUserStatusInKeycloak'];

/**
 * @param {Object} [deps]
 * @param {Object} [deps.authService] - The Keycloak auth service (injectable
 *   for tests). Loaded lazily so a caller that supplies one never pulls the
 *   OIDC stack; defaults to the shared verifier.
 * @returns {import('../../ports/token-verifier').TokenVerifier}
 */
function createTokenVerifier({ authService } = {}) {
  const service = authService || require('../../../shared-lib/keycloak-auth-service');
  // A partial injection must fail here, at construction, not later inside a
  // request where the failure is swallowed into a 401/500.
  assertPort(service, 'keycloak-auth-service', KEYCLOAK_AUTH_SERVICE_METHODS);
  return {
    verify(token) {
      return service.verifyToken(token);
    },

    acceptedIssuers() {
      return service.getConfiguredIssuers();
    },

    checkAccountStatus(token, issuer) {
      return service.checkUserStatusInKeycloak(token, issuer);
    }
  };
}

module.exports = { createTokenVerifier };
