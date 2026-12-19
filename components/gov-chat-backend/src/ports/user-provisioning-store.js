// The JIT provisioning write path on a user document: adopting a pre-OIDC
// record into an identity, and creating or updating the record from verified
// claims. The AQL, the collection name and the document shape stay in the
// connector; the service keeps the provisioning policy (reactivation gate,
// cache, race handling, logging).
//
// @typedef {Object} LegacyUserIdentity
// @property {string} issSub - the OIDC identity (iss#sub)
// @property {string} issuer - the token issuer
// @property {string} subject - the OIDC subject
// @property {string|null} name - the display name to stamp
// @property {boolean} emailVerified
// @property {Array<string>} roles
// @property {string} at - the ISO timestamp of the write
//
// @typedef {Object} ProvisionedUser
// @property {Object} user - the stored document after the write
// @property {boolean} created - true when the write inserted it, false when it
//   updated an existing document
//
// @typedef {Object} UserProvisioningStore
// @property {(email: string) => Promise<Object|null>} findLegacyUserByEmail
//   The user document sharing this email that carries no iss_sub yet (a
//   pre-OIDC record), or null.
<<<<<<< HEAD
// @property {(issSub: string) => Promise<Object|null>} findByIdentity
//   The document carrying this iss_sub, picked deterministically (lowest
//   _key) when duplicates exist, or null. The ONE read that names the
//   document the provisioning write addresses (#2679).
// @property {(userKey: string, identity: LegacyUserIdentity) => Promise<Object|null>} adoptLegacyUser
//   Stamps the identity onto the record at userKey, clearing any soft-delete:
//   the record now belongs to that identity. Resolves to the MIGRATED document
//   (the caller's earlier read is stale), or null when the write returned none.
// @property {(target: Object|null, insertDoc: Object, updateDoc: Object) => Promise<ProvisionedUser|null>} saveProvisionedUser
//   Writes by _KEY (#2679): UPDATE the target document with updateDoc when
//   target is non-null, INSERT insertDoc otherwise. Resolves to the stored
//   document and whether it was created, or null when the write returned no
//   document. A raced write throws the driver's error (1210 unique-index,
//   1202 removed document) so the service can re-target once.
=======
// @property {(userKey: string, identity: LegacyUserIdentity) => Promise<void>} adoptLegacyUser
//   Stamps the identity onto the record at userKey, clearing any soft-delete:
//   the record now belongs to that identity.
// @property {(issSub: string, insertDoc: Object, updateDoc: Object) => Promise<ProvisionedUser|null>} saveProvisionedUser
//   Creates the document for issSub from insertDoc, or merges updateDoc into
//   the existing one, atomically. Resolves to the stored document and whether
//   it was created, or null when the write returned no document.
>>>>>>> origin/main
//
// Implemented by adapters/arangodb/user-provisioning-store.
// The connector's members are checked at wiring from a list in the service:
// a method added here must be added there too (the port exports nothing).
module.exports = {};
