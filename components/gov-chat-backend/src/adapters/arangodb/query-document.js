// One read of a queries document for the connectors that need it: the id rule
// and the driver-absence grading live here, once.
const { strictDocumentKey } = require('./document-key');
const { NotFoundError } = require('../../domain/errors');

/**
 * @param {Object} db - the live Arango handle
 * @param {string} queryId
 * @returns {Promise<Object>} the stored query document
 */
async function findQueryDocument(db, queryId) {
  const key = strictDocumentKey(queryId, 'queries');
  // A copied id from another collection is a miss, never another query.
  if (key === null) throw new NotFoundError(`Query ${queryId} not found`);
  try {
    return await db.collection('queries').document(key);
  } catch (error) {
    // The tool's vocabulary stops here: a missing document is the domain 404.
    if (error.errorNum === 1202) {
      const absence = new NotFoundError(`Query ${key} not found`);
      // The driver error rides along: "never existed" stays distinguishable.
      absence.cause = error;
      throw absence;
    }
    throw error;
  }
}

module.exports = { findQueryDocument };
