// One transaction lifecycle for the connector's multi-write operations.
async function inTransaction(db, write, action) {
  // A backend without stream transactions (the ArcadeDB polyglot adapter)
  // runs the same steps in order, without the all-or-nothing guarantee.
  if (typeof db.beginTransaction !== 'function') {
    return action({ step: (fn) => fn() });
  }
  const trx = await db.beginTransaction({ write });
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
