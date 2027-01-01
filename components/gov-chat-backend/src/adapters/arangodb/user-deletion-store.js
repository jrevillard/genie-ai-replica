// The ArangoDB connector of the user-deletion-store port: the erasure
// tombstone lookup, the soft-delete reads, the removal of a provision written
// into the erasure's race window, and the soft-delete write, over the users
// collection. The provisioning service keeps the tombstone digest, the cache
// policy and logging.
const { aql } = require('arangojs');
// The keep set is ONE fixed system-owned constant: the erasure carries no
// caller-supplied field list (the signature that pretended otherwise made
// the reader resolve plumbing that never varies). Adapters may import the
// domain's field vocabulary (the C3 rule; user-profile-store imports the
// domain errors the same way).
const { ERASURE_PRESERVED_FIELDS } = require('../../domain/user/jit-fields');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createUserDeletionStore({ getDb }) {
  return {
    // The single definition of the filter that recognizes an erased subject:
    // the erasure DROPS iss_sub (structural REPLACE, #1469 — and AQL == null
    // matches an absent attribute), the document stays flagged deleted and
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

    // An in-place soft-delete keeps iss_sub; the absent iss_sub of an erasure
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

    async eraseUser(userKey, erasedKey) {
      // Tombstone digest contract: shared/lib/erasure-tombstone.js.
      // The tombstone digest is written BEFORE iss_sub is gone, so
      // provisioning can recognize and refuse the erased subject instead of
      // re-INSERTing it from the still-valid token. On an already-erased
      // document (erasedKey null) the existing tombstone is kept -- nulling
      // it would destroy the protection on an idempotent re-delete.
      //
      // The erasure is STRUCTURAL (#1469): a REPLACE that keeps exactly the
      // system-owned ERASURE_PRESERVED_FIELDS (the tombstone and audit
      // markers) and sets the erasure markers. Every other field drops -- the
      // profile sections, the aggregated customSettings, legacy identity
      // fields and any unknown top-level key the open profile writer may have
      // stored -- so the erasure is complete by construction, with no writer
      // inventory to maintain. (The pre-REPLACE erasure nulled a
      // hand-maintained list; a key outside the list survived it.)
      await getDb().query(aql`
        FOR u IN users
          FILTER u._key == ${userKey}
          REPLACE u WITH MERGE(KEEP(u, ${ERASURE_PRESERVED_FIELDS}), {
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
    // still carry an iss_sub whose SHA-256 digest is the tombstone digest
    // erasedKey. Digest-targeted, not iss_sub-targeted (#1458): the racing
    // duplicate keeps its iss_sub while the erased record nulls its own, so
    // the operator's re-delete no longer knows the identity — but the record
    // still carries the digest the first erasure wrote, and the digest match
    // finds the orphan on the retry. The candidate filter REQUIRES a non-null
    // iss_sub, so an erased document (iss_sub absent) can never match: the
    // mass-REMOVE hazard of the pre-digest filter is structurally impossible
    // whatever the bound digest is.
    //
    // ONE atomic statement (review round 1 of !1886): the digest comparison
    // and the REMOVE run server-side at the query's own snapshot, and no
    // candidate identity ever leaves the database process. The cost is a
    // FULL-COLLECTION SCAN per call (no index serves SHA256(u.iss_sub), so
    // the idx_users_iss_sub_unique lookup the iss_sub filter used is gone) —
    // deliberate: digest targeting is what makes the removal safe, deletes
    // are rare admin operations, and the scan never leaves the database
    // process. The snapshot
    // narrows the race window to a single query but does not close it (no
    // locks are taken without OPTIONS { exclusive }): a tombstone a
    // concurrent erasure commits after the statement's snapshot can still be
    // swept with its document — bounded, and the identity-level protection
    // survives on the primary erased record, which the iss_sub filter
    // excludes. The digest comparison runs IN AQL (SHA256) — the one
    // reimplementation the tombstone contract allows: see
    // shared/lib/erasure-tombstone.js, which couples this site to the JS
    // digest.
    async removeDuplicatesByTombstone(erasedKey, userKey) {
      await getDb().query(aql`
        FOR u IN users
          FILTER u.iss_sub != null AND u._key != ${userKey}
            AND SHA256(u.iss_sub) == ${erasedKey}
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
