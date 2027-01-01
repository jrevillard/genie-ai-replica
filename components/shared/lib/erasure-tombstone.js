'use strict';

const { createHash } = require('node:crypto');

/**
 * Compute the erasure tombstone key — the SHA-256 hex digest of iss_sub.
 *
 * Contract shared by the GDPR erasure path (keycloak-proxy-service.deleteUser,
 * which writes erased_key before nulling iss_sub), the provisioning path
 * (user-provisioning-service._doProvision, which compares it to recognize and
 * refuse an erased subject) and the duplicate-removal retry
 * (adapters/arangodb/user-deletion-store.removeDuplicatesByTombstone, which
 * matches orphans by digest, #1458). The digest is pseudonymous: it cannot be
 * reversed to the subject it was derived from and is retained solely to keep
 * an erasure permanent across provisioning cycles.
 *
 * Both JS sides MUST call this function — never reimplement the digest
 * inline. The removal connector is the ONE sanctioned exception: it compares
 * digests IN AQL (SHA256(u.iss_sub) == erasedKey) so the scan never leaves
 * the database process — SHA256() is the same primitive, lowercase hex.
 * The coupling is pinned by TWO tests: the connector's test pins the AQL
 * call site, and the keycloak-proxy-service suite pins the scheme itself
 * (its expected digests are computed inline, deliberately independent of
 * this function, so a scheme change turns them red). ANY change to this
 * function's scheme must move that AQL site in the same commit.
 *
 * @param {string} issSub - User identifier (iss#sub format)
 * @returns {string} SHA-256 hex digest
 */
function erasureTombstoneKey(issSub) {
  return createHash('sha256').update(issSub).digest('hex');
}

module.exports = { erasureTombstoneKey };
