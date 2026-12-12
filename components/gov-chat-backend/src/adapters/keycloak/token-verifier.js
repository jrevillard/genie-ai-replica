// The Keycloak connector of the token-verifier port.
//
// The OIDC/JWKS verification itself lives in the shared verifier
// (components/shared/lib/keycloak-auth-service.js, also consumed by
// okf-server); this adapter is the seam that names the capability in the
// port's vocabulary and keeps the Keycloak-specific surface (issuer map,
// UserInfo probe) inside the connector.
'use strict';

/**
 * @param {Object} [deps]
 * @param {Object} [deps.authService] - The Keycloak auth service (injectable
 *   for tests). Loaded lazily so a caller that supplies one never pulls the
 *   OIDC stack; defaults to the shared verifier.
 * @returns {import('../../ports/token-verifier').TokenVerifier}
 */
function createTokenVerifier({ authService } = {}) {
  const service = authService || require('../../../shared-lib/keycloak-auth-service');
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
