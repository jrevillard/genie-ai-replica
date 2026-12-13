// One transaction lifecycle for the connector's multi-write operations.
// `collections` is either the write list or a {write, exclusive, read} options
// object (an exclusive lock serializes the transaction against every other
// writer of those collections).
async function inTransaction(db, collections, action) {
  // A backend without stream transactions (the ArcadeDB polyglot adapter)
  // runs the same steps in order, without the all-or-nothing guarantee.
  if (typeof db.beginTransaction !== 'function') {
    return action({ step: (fn) => fn() });
  }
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
