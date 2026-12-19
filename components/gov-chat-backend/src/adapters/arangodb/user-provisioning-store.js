// The ArangoDB connector of the user-provisioning-store port: the legacy
// record lookup, the adoption of that record into an identity, and the atomic
// create-or-update of the provisioned document, over the users collection. The
// provisioning service keeps the reactivation gate, the cache and logging.
const { aql } = require('arangojs');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createUserProvisioningStore({ getDb }) {
  return {
<<<<<<< HEAD
    // The pick must name the same document on every run: several legacy
    // documents (no iss_sub) may share one email, so without an order the
    // migration adopts whichever one the store returns first (#2603).
=======
>>>>>>> origin/main
    async findLegacyUserByEmail(email) {
      const cursor = await getDb().query(aql`
        FOR u IN users
          FILTER u.email == ${email} AND u.iss_sub == null
<<<<<<< HEAD
          SORT u._key
          LIMIT 1
          RETURN u
      `);
      return (await cursor.next()) ?? null;
    },

    // The pick must name the same document on every run: duplicates may share
    // an iss_sub (the provisioning race handling acknowledges that state), so
    // the match is pinned to one document (#2679) — the read and the keyed
    // write must agree on which.
    async findByIdentity(issSub) {
      const cursor = await getDb().query(aql`
        FOR u IN users
          FILTER u.iss_sub == ${issSub}
          SORT u._key
          LIMIT 1
=======
>>>>>>> origin/main
          RETURN u
      `);
      return (await cursor.next()) ?? null;
    },

    // The record now belongs to the identity: the write stamps it and clears
<<<<<<< HEAD
    // any soft-delete (the caller gated the reactivation). Returns the MIGRATED
    // document: the caller's earlier read is stale (who carries the iss_sub
    // changed), and the provisioning write must address the migrated _key.
    async adoptLegacyUser(userKey, identity) {
      const cursor = await getDb().query(aql`
=======
    // any soft-delete (the caller gated the reactivation).
    async adoptLegacyUser(userKey, identity) {
      await getDb().query(aql`
>>>>>>> origin/main
        FOR u IN users
          FILTER u._key == ${userKey}
          UPDATE u WITH {
            iss_sub: ${identity.issSub},
            iss: ${identity.issuer},
            sub: ${identity.subject},
            name: ${identity.name},
            emailVerified: ${identity.emailVerified},
            roles: ${identity.roles},
            active: true,
            deleted: false,
            deletedAt: null,
            updatedAt: ${identity.at}
          } IN users
<<<<<<< HEAD
          RETURN NEW
      `);
      return (await cursor.next()) ?? null;
    },

    // The write names its target by _key (#2679): the ArangoDB documentation
    // is explicit that an UPSERT search expression matching more than one
    // document updates an UNDEFINED one, and that "make sure by other means
    // that at most one document matches". Naming the _key is that other means:
    // no index is load-bearing for the write's target. INSERT carries no OLD,
    // so the { new, old } access below stays shape-compatible.
    async saveProvisionedUser(target, insertDoc, updateDoc) {
      const cursor = await getDb().query(
        target
          ? aql`
              UPDATE { _key: ${target._key} } WITH ${updateDoc} IN users
              RETURN { new: NEW, old: OLD }
            `
          : aql`
              INSERT ${insertDoc} IN users
              RETURN { new: NEW }
            `
      );
=======
      `);
    },

    async saveProvisionedUser(issSub, insertDoc, updateDoc) {
      const cursor = await getDb().query(aql`
        UPSERT { iss_sub: ${issSub} }
        INSERT ${insertDoc}
        UPDATE ${updateDoc} IN users
        RETURN { new: NEW, old: OLD }
      `);
>>>>>>> origin/main
      const row = await cursor.next();
      if (!row) return null;
      return { user: row.new, created: !row.old };
    }
  };
}

module.exports = { createUserProvisioningStore };
