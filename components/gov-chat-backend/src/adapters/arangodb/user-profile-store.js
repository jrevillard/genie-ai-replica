// The ArangoDB connector of the user-profile-store port. It owns the users
// collection, the KEEP/MERGE AQL and the document writes; the profile service
// keeps its preserve-set policy and logging.
const { aql } = require('arangojs');
const { NotFoundError } = require('../../domain/errors');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createUserProfileStore({ getDb }) {
  return {
    async resetProfileKeeping(userKey, preserveFields) {
      const cursor = await getDb().query(aql`
        FOR u IN users
          FILTER u._key == ${userKey}
          REPLACE u WITH MERGE(KEEP(u, ${preserveFields}), { updatedAt: DATE_ISO8601(DATE_NOW()) }) IN users
          RETURN LENGTH(ATTRIBUTES(KEEP(u, ${preserveFields})))
      `);
      const rows = await cursor.all();
      if (rows.length === 0) {
        throw new NotFoundError(`User with ID ${userKey} not found`);
      }
      return rows[0];
    }
  };
}

module.exports = { createUserProfileStore };
