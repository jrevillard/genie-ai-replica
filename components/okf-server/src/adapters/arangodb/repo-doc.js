// The repositories document read every store adapter shares: the document()
// read of a repo row, the driver's absence graded to null, everything else
// rethrown. One copy — the absence contract cannot drift between stores.
const { isArangoNotFound } = require('./absence');

/**
 * @param {() => Promise<Object>} getDb - the resolved Arango handle
 * @param {string} collection - the collection the store reads (its own const)
 * @param {string} repoId - the repositories document key
 * @returns {Promise<Object|null>} the repo document, or null when absent
 */
async function repoDocOrNull(getDb, collection, repoId) {
  const db = await getDb();
  try {
    return await db.collection(collection).document(repoId);
  } catch (err) {
    if (!isArangoNotFound(err)) throw err;
    return null;
  }
}

module.exports = { repoDocOrNull };
