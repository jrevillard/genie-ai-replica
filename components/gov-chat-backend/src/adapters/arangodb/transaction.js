// One transaction lifecycle for the connector's multi-write operations.
async function inTransaction(db, write, action) {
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
