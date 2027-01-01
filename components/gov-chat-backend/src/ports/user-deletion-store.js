// The deletion lifecycle of a user document: recognizing an erased identity,
// a soft-deleted one, the GDPR erasure, dropping a provision written into the
// erasure's race window, and soft-deleting an account. The AQL, the collection
// name and the document shape stay in the connector.
//
// @typedef {Object} UserDeletionStore
// @property {(erasedKey: string) => Promise<Object|null>} findErasedTombstone
//   The erased user document matching the tombstone digest, or null. The same
//   filter is the entry check and the post-write re-check: the digest is bound
//   (not computed in AQL) so the index on erased_key serves the lookup.
// @property {(userKey: string) => Promise<boolean>} isSoftDeleted
//   Whether the document at userKey is soft-deleted in place. An erasure nulls
//   iss_sub, so an erased identity answers false here: re-provisioning it would
//   re-materialize the erasure.
// @property {(userKey: string) => Promise<void>} removeUser
//   Removes one user document by key. A removal that loses a race to another
//   provision rejects with the driver's error; the caller decides what that
//   means for the erased caller it is serving.
// @property {(issSub: string, at: string) => Promise<Object|null>} markDeleted
//   Soft-deletes the user document of issSub, stamping deletedAt and updatedAt
//   with `at`; resolves to the updated document, or null when no document
//   matched.
// @property {(userKey: string, erasedKey: string|null) => Promise<void>} eraseUser
//   Erases the user document STRUCTURALLY (#1469): REPLACES it with exactly
//   the system-owned ERASURE_PRESERVED_FIELDS (the tombstone and audit
//   markers — one fixed constant, the connector imports it from the domain)
//   plus the erasure markers (deleted: true, erasedAt, updatedAt, roles: [],
//   active: false) — every other field drops by construction, whatever the
//   writer that stored it. Writes the tombstone digest before the identity is
//   gone; keeps an existing digest when erasedKey is null (idempotent
//   re-delete).
// @property {(erasedKey: string, userKey: string) => Promise<void>} removeDuplicatesByTombstone
//   Removes every user document whose iss_sub digests to erasedKey (the
//   tombstone digest) except userKey -- the duplicate a racing provision
//   inserted under the same identity, and the orphan a failed removal left
//   behind on a re-delete (#1458). Candidate documents must carry a non-null
//   iss_sub, so an erased document can never match: safe for ANY bound
//   digest.
//
// Implemented by adapters/arangodb/user-deletion-store.
// The connector's members are checked at wiring against PORT_MEMBERS below:
// it is the one home of the contract, and consumers import it.
const PORT_MEMBERS = Object.freeze([
  'findErasedTombstone',
  'isSoftDeleted',
  'removeUser',
  'markDeleted',
  'eraseUser',
  'removeDuplicatesByTombstone'
]);

module.exports = { PORT_MEMBERS };
