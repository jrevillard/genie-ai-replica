// The shared drainer for the ArangoDB connectors' plain reads (a cursor
// consumed inside a transaction step keeps its own form).
/**
 * @param {Object} db - the live Arango handle
 * @param {Object} query - an aql template
 * @param {Object} [bindVars] - its bind parameters
 * @returns {Promise<Array>} every row of the result
 */
async function drain(db, query, bindVars) {
  const cursor = await db.query(query, bindVars);
  return cursor.all();
}

module.exports = { drain };
