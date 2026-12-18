// One transaction lifecycle for the connector's multi-write operations.
// `collections` is either the write list or a {write, exclusive, read} options
// object (an exclusive lock serializes the transaction against every other
// writer of those collections).
async function inTransaction(db, collections, action) {
  const options = Array.isArray(collections) ? { write: collections } : collections;
  const trx = await db.beginTransaction(options);
  try {
    const result = await action(trx);
    await trx.commit();
    return result;
  } catch (error) {
    await trx.abort().catch(() => {});
    throw error;
  }
}

module.exports = { inTransaction };
