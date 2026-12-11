// The ArangoDB connector of the active-users port. It owns the AQL and the
// sessions collection name; the admin dashboard service keeps its date windows,
// trend policy and logging.
const COUNT_UNIQUE_ACTIVE_USERS_AQL = `
  FOR s IN sessions
    FILTER s.startTime >= @startDate
    FILTER @endDate == null OR s.startTime < @endDate
    COLLECT userId = s.userId
    RETURN userId
`;

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createActiveUsers({ getDb }) {
  return {
    async countUniqueActiveUsers(startDate, endDate = null) {
      const cursor = await getDb().query(COUNT_UNIQUE_ACTIVE_USERS_AQL, { startDate, endDate });
      const users = await cursor.all();
      return users.length;
    }
  };
}

module.exports = { createActiveUsers };
