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
    async findLegacyUserByEmail(email) {
      const cursor = await getDb().query(aql`
        FOR u IN users
          FILTER u.email == ${email} AND u.iss_sub == null
          RETURN u
      `);
      return (await cursor.next()) ?? null;
    },

    // The record now belongs to the identity: the write stamps it and clears
    // any soft-delete (the caller gated the reactivation).
    async adoptLegacyUser(userKey, identity) {
      await getDb().query(aql`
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
      `);
    },

    async saveProvisionedUser(issSub, insertDoc, updateDoc) {
      const cursor = await getDb().query(aql`
        UPSERT { iss_sub: ${issSub} }
        INSERT ${insertDoc}
        UPDATE ${updateDoc} IN users
        RETURN { new: NEW, old: OLD }
      `);
      const row = await cursor.next();
      if (!row) return null;
      return { user: row.new, created: !row.old };
    }
  };
}

module.exports = { createUserProvisioningStore };
