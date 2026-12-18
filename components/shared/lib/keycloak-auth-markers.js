'use strict';

/**
 * The error-details keys the Keycloak auth flow shares between its producer
 * and its consumers.
 *
 * A LIGHT module on purpose: keycloak-auth-service.js owns the vocabulary
 * but pulls the ESM-only `jose` at load, so a CommonJS consumer that only
 * needs a key name (the backend's auth middleware, on its TOKEN_EXPIRED
 * branch) cannot require the service without dragging the whole verifier -
 * and every suite that loads the consumer. The service re-exports these, so
 * the name still has ONE definition.
 */

// The details key that marks an expiry the VERIFIER reported (#1766): the
// shared verifier sets it on its TOKEN_EXPIRED rejection, and the backend
// middleware reads it to decide whether the Keycloak UserInfo probe may
// run. The key is named ONCE, here, and exported - the two components
// shared a bare string, so a rename on either side left both test suites
// green while every genuine expiry silently stopped probing.
const SIGNATURE_VERIFIED_DETAIL = 'signatureVerified';

module.exports = { SIGNATURE_VERIFIED_DETAIL };
