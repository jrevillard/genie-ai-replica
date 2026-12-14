// The ArangoDB connector of the user-profile-store port: the atomic KEEP +
// REPLACE of the reset path (one statement, so the read and the write cannot be
// split), over the users collection. The profile service keeps its preserve-set
// policy and logging -- and its other direct users-collection accesses, which
// later slices will move here.
const { aql } = require('arangojs');
const { NotFoundError } = require('../../domain/errors');
const { drain } = require('./cursor');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createUserProfileStore({ getDb }) {
  return {
    async resetProfileKeeping(userKey, preserveFields) {
      const rows = await drain(
        getDb(),
        aql`
          FOR u IN users
            FILTER u._key == ${userKey}
            REPLACE u WITH MERGE(KEEP(u, ${preserveFields}), { updatedAt: DATE_ISO8601(DATE_NOW()) }) IN users
            RETURN LENGTH(ATTRIBUTES(KEEP(u, ${preserveFields})))
        `
      );
      if (rows.length === 0) {
        throw new NotFoundError(`User with ID ${userKey} not found`);
      }
      return rows[0];
    }
  };
}

module.exports = { createUserProfileStore };
