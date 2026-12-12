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

    async findSoftDeletedUser(issSub) {
      const cursor = await getDb().query(aql`
        FOR u IN users
          FILTER u.iss_sub == ${issSub} AND u.deleted == true
          RETURN u
      `);
      return (await cursor.next()) ?? null;
    },

    async removeUser(userKey) {
      await getDb().query(aql`REMOVE { _key: ${userKey} } IN users`);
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
