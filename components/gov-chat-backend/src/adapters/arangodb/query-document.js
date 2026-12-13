// One read of a queries document for the connectors that need it: the id rule
// and the driver-absence grading live here, once.
const { strictDocumentKey } = require('./document-key');
const { QUERIES_COLLECTION } = require('./collections');
const { notFoundOr } = require('./absence');
const { NotFoundError } = require('../../domain/errors');

/**
 * The driver's document-absence error as the domain 404. Any other error is
 * returned unchanged, so a real fault keeps its own shape.
 * @param {Error} error - the error thrown by the driver
 * @param {string} key - the queries document key the operation addressed
 * @returns {Error} the graded error to throw
 */
function gradeQueryDocumentError(error, key) {
  // The tool's vocabulary stops here: a missing document is the domain 404.
  // The driver error rides along: "never existed" stays distinguishable.
  return notFoundOr(error, `Query ${key} not found`, { cause: true });
}

/**
 * @param {Object} db - the live Arango handle
 * @param {string} queryId
 * @returns {Promise<Object>} the stored query document
 */
async function findQueryDocument(db, queryId) {
  const key = strictDocumentKey(queryId, QUERIES_COLLECTION);
  // A copied id from another collection is a miss, never another query.
  if (key === null) throw new NotFoundError(`Query ${queryId} not found`);
  try {
    return await db.collection(QUERIES_COLLECTION).document(key);
  } catch (error) {
    throw gradeQueryDocumentError(error, key);
  }
}

module.exports = { findQueryDocument, gradeQueryDocumentError };
