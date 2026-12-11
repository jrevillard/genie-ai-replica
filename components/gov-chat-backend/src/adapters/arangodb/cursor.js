// The one way the ArangoDB connectors drain a cursor.
/**
 * @param {Object} db - the live Arango handle
 * @param {Object} query - an aql template
 * @returns {Promise<Array>} every row of the result
 */
async function drain(db, query) {
  const cursor = await db.query(query);
  return cursor.all();
}

module.exports = { drain };
