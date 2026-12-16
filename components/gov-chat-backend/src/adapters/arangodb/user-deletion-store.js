// The ArangoDB connector of the user-deletion-store port: the erasure
// tombstone lookup, the soft-delete reads, the removal of a provision written
// into the erasure's race window, and the soft-delete write, over the users
// collection. The provisioning service keeps the tombstone digest, the cache
// policy and logging.
const { aql } = require('arangojs');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createUserDeletionStore({ getDb }) {
  return {
    // The single definition of the filter that recognizes an erased subject:
    // iss_sub is nulled by the erasure, the document stays flagged deleted and
    // carries the digest of the identity it belonged to.
    async findErasedTombstone(erasedKey) {
      const cursor = await getDb().query(aql`
        FOR u IN users
          FILTER u.iss_sub == null AND u.deleted == true AND u.erased_key == ${erasedKey}
          RETURN u
      `);
      // arangojs resolves an exhausted cursor's next() with undefined, not
      // null
      return (await cursor.next()) ?? null;
    },

    // An in-place soft-delete keeps iss_sub; the nulled iss_sub of an erasure
    // is what this filter excludes, so the two states never mix.
    async isSoftDeleted(userKey) {
      const cursor = await getDb().query(aql`
        FOR u IN users
          FILTER u._key == ${userKey} AND u.deleted == true AND u.iss_sub != null
          LIMIT 1
          RETURN u._key
      `);
      return !!(await cursor.next());
    },

    // Duplicates may share an iss_sub (the provisioning race handling
    // acknowledges that state), so the match is pinned to one document: without
    // an order, the reactivation gate could inspect one while the UPSERT
    // updates another. What makes the two agree: users.iss_sub carries a
    // UNIQUE and SPARSE index (idx_users_iss_sub_unique, migration 002).
    // Without that index the read stays deterministic, but the write's
    // target does not.
    async findSoftDeletedUser(issSub) {
      const cursor = await getDb().query(aql`
        FOR u IN users
          FILTER u.iss_sub == ${issSub} AND u.deleted == true
          SORT u._key
          LIMIT 1
          RETURN u
      `);
      return (await cursor.next()) ?? null;
    },

    async removeUser(userKey) {
      await getDb().query(aql`REMOVE { _key: ${userKey} } IN users`);
    },

    async eraseUser(userKey, erasedKey, sectionNulls) {
      // Tombstone digest contract: shared/lib/erasure-tombstone.js.
      // The tombstone digest is written BEFORE iss_sub is nulled, so
      // provisioning can recognize and refuse the erased subject instead of
      // re-INSERTing it from the still-valid token. On an already-erased
      // document (erasedKey null) the existing tombstone is kept -- nulling
      // it would destroy the protection on an idempotent re-delete.
      await getDb().query(aql`
        FOR u IN users
          FILTER u._key == ${userKey}
          UPDATE u WITH MERGE({
            deleted: true,
            erased_key: ${erasedKey} == null ? u.erased_key : ${erasedKey},
            erasedAt: DATE_ISO8601(DATE_NOW()),
            updatedAt: DATE_ISO8601(DATE_NOW()),
            email: null,
            name: null,
            sub: null,
            iss: null,
            iss_sub: null,
            roles: [],
            active: false
          }, ${sectionNulls}) IN users
      `);
    },

    async removeDuplicatesByIssSub(issSub, userKey) {
      await getDb().query(aql`
        FOR u IN users
          FILTER u.iss_sub == ${issSub} AND u._key != ${userKey}
          REMOVE u IN users
      `);
    },

    async markDeleted(issSub, at) {
      const cursor = await getDb().query(aql`
        FOR u IN users
          FILTER u.iss_sub == ${issSub}
          UPDATE u WITH { deleted: true, deletedAt: ${at}, updatedAt: ${at} } IN users
          RETURN NEW
      `);
      return (await cursor.next()) ?? null;
    }
  };
}

module.exports = { createUserDeletionStore };
