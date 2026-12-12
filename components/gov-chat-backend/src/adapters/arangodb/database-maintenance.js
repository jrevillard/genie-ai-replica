// The ArangoDB connector of the database-maintenance port. It owns the two AQL
// statements of the operations surface (a connection probe and a collection
// dump); the service keeps the backup envelope, the file handling and its
// logging.
const { aql } = require('arangojs');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createDatabaseMaintenance({ getDb }) {
  return {
    async probeConnection() {
      await getDb().query(aql`RETURN 1`);
    },

    async streamCollectionDocuments(collectionName) {
      // The collection OBJECT, not its name: arangojs emits a @@collection
      // bind parameter, which the server quotes. A plain string becomes an
      // ordinary value bind (rejected in a collection position), and a
      // literal() would put the name in the AQL text, where a legal name
      // like `service-categories` parses as an expression.
      const db = getDb();
      return db.query(aql`FOR doc IN ${db.collection(collectionName)} RETURN doc`);
    }
  };
}

module.exports = { createDatabaseMaintenance };
