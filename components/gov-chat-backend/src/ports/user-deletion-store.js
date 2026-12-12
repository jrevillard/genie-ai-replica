// The deleted-state transitions of a user document that provisioning needs:
// recognizing an erased identity, recognizing a soft-deleted one, dropping a
// provision written into the erasure's race window, and soft-deleting an
// account. The AQL, the collection name and the document shape stay in the
// connector.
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
// @property {(issSub: string) => Promise<Object|null>} findSoftDeletedUser
//   The soft-deleted user document of issSub, or null. What the reactivation
//   gate needs before it may clear the deleted flag.
// @property {(userKey: string) => Promise<void>} removeUser
//   Removes one user document by key. A removal that loses a race to another
//   provision rejects with the driver's error; the caller decides what that
//   means for the erased caller it is serving.
// @property {(issSub: string, at: string) => Promise<Object|null>} markDeleted
//   Soft-deletes the user document of issSub, stamping deletedAt and updatedAt
//   with `at`; resolves to the updated document, or null when no document
//   matched.
//
// Implemented by adapters/arangodb/user-deletion-store.
// The connector's members are checked at wiring from a list in the service:
// a method added here must be added there too (the port exports nothing).
module.exports = {};
