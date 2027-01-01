// The ArangoDB connector of the user-deletion-store port: the erasure
// tombstone lookup, the soft-delete reads, the removal of a provision written
// into the erasure's race window, and the soft-delete write, over the users
// collection. The provisioning service keeps the tombstone digest, the cache
// policy and logging.
const { aql } = require('arangojs');
// Deep import, not the shared-lib barrel: the barrel pulls heavy transitive
// deps at module load. The digest contract lives in shared/lib — the one
// definition both sides of the tombstone call.
const { erasureTombstoneKey } = require('../../../shared-lib/erasure-tombstone');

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

    async removeUser(userKey) {
      await getDb().query(aql`REMOVE { _key: ${userKey} } IN users`);
    },

    async eraseUser(userKey, erasedKey, keepFields) {
      // Tombstone digest contract: shared/lib/erasure-tombstone.js.
      // The tombstone digest is written BEFORE iss_sub is gone, so
      // provisioning can recognize and refuse the erased subject instead of
      // re-INSERTing it from the still-valid token. On an already-erased
      // document (erasedKey null) the existing tombstone is kept -- nulling
      // it would destroy the protection on an idempotent re-delete.
      //
      // The erasure is STRUCTURAL (#1469): a REPLACE that keeps exactly the
      // system-owned keepFields (the tombstone and audit markers) and sets
      // the erasure markers. Every other field drops -- the profile
      // sections, the aggregated customSettings, legacy identity fields and
      // any unknown top-level key the open profile writer may have stored
      // -- so the erasure is complete by construction, with no writer
      // inventory to maintain. (The pre-REPLACE erasure nulled a
      // hand-maintained list; a key outside the list survived it.)
      await getDb().query(aql`
        FOR u IN users
          FILTER u._key == ${userKey}
          REPLACE u WITH MERGE(KEEP(u, ${keepFields}), {
            deleted: true,
            erased_key: ${erasedKey} == null ? u.erased_key : ${erasedKey},
            erasedAt: DATE_ISO8601(DATE_NOW()),
            updatedAt: DATE_ISO8601(DATE_NOW()),
            roles: [],
            active: false
          }) IN users
      `);
    },

    // Remove the racing duplicates of an erased identity: documents that
    // still carry an iss_sub whose tombstone digest is erasedKey. Digest-
    // targeted, not iss_sub-targeted (#1458): the racing duplicate keeps its
    // iss_sub while the erased record nulls its own, so the operator's
    // re-delete no longer knows the identity — but the record still carries
    // the digest the first erasure wrote, and the digest match finds the
    // orphan on the retry. The candidate filter REQUIRES a non-null iss_sub,
    // so an erased document (iss_sub absent) can never match: the mass-REMOVE
    // hazard of the pre-digest filter is structurally impossible whatever the
    // bound digest is.
    async removeDuplicatesByTombstone(erasedKey, userKey) {
      const cursor = await getDb().query(aql`
        FOR u IN users
          FILTER u.iss_sub != null AND u._key != ${userKey}
          RETURN { key: u._key, issSub: u.iss_sub }
      `);
      const candidates = await cursor.all();
      for (const candidate of candidates) {
        if (erasureTombstoneKey(candidate.issSub) === erasedKey) {
          await getDb().query(aql`REMOVE { _key: ${candidate.key} } IN users`);
        }
      }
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
