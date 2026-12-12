// The ArangoDB connector of the database-maintenance port. It owns the two AQL
// statements of the operations surface (a connection probe and a collection
// dump); the service keeps the backup envelope, the file handling and its
// logging.
const { aql } = require('arangojs');
const { literal } = require('arangojs/aql');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createDatabaseMaintenance({ getDb }) {
  return {
    async probeConnection() {
      await getDb().query(aql`RETURN 1`);
    },

    async streamCollectionDocuments(collectionName) {
      // `literal`: the collection name is an identifier, never a value to bind.
      return getDb().query(aql`FOR doc IN ${literal(collectionName)} RETURN doc`);
    }
  };
}

module.exports = { createDatabaseMaintenance };
