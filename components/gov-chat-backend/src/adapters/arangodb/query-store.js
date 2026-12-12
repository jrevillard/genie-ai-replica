// The ArangoDB connector of the query-store port: the document CRUD over the
// `queries` collection. It owns the collection name, the document-id format and
// the write options; the consuming service keeps its policy, logging and error
// handling. The `queryCategories`/`sessionQueries` edge maintenance is NOT here
// yet -- it is a separate concern the service still performs directly.
const { QUERIES_COLLECTION } = require('./collections');
const { documentKey } = require('./document-key');
const { findQueryDocument } = require('./query-document');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createQueryStore({ getDb }) {
  const queries = () => getDb().collection(QUERIES_COLLECTION);
  return {
    async saveQuery(document) {
      return queries().save(document);
    },

    async updateQuery(queryId, patch) {
      // returnNew: the callers that echo the result (feedback, answered,
      // response time, category) serve the UPDATED document, never the write
      // metadata.
      const result = await queries().update(documentKey(queryId), patch, { returnNew: true });
      return result.new;
    },

    findQuery(queryId) {
      // The shared read: one id rule, one 404 grading.
      return findQueryDocument(getDb(), queryId);
    },

    async removeQuery(queryId) {
      return queries().remove(documentKey(queryId));
    }
  };
}

module.exports = { createQueryStore };
