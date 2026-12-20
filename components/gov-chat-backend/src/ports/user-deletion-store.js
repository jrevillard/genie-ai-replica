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
// @property {(userKey: string, erasedKey: string|null, sectionNulls: Object) => Promise<void>} eraseUser
//   Erases the user document: flags it deleted, writes the tombstone digest
//   (keeps an existing one when erasedKey is null), nulls the identity fields
//   and every field of sectionNulls, and stamps erasedAt/updatedAt.
// @property {(issSub: string, userKey: string) => Promise<void>} removeDuplicatesByIssSub
//   Removes every user document carrying issSub except userKey -- the
//   duplicate a racing provision inserted under the same identity. Never
//   pass null: it matches every erased document, not one duplicate (the
//   pre-existing hazard is tracked in #1458).
//
// Implemented by adapters/arangodb/user-deletion-store.
// The connector's members are checked at wiring from a list in the service:
// a method added here must be added there too (the port exports nothing).
const PORT_MEMBERS = Object.freeze([
  'findErasedTombstone',
  'isSoftDeleted',
  'findSoftDeletedUser',
  'removeUser',
  'markDeleted',
  'eraseUser',
  'removeDuplicatesByIssSub'
]);

module.exports = { PORT_MEMBERS };
