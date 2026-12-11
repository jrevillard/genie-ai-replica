// The ArangoDB connector of the active-users port. It owns the AQL and the
// sessions collection name; the admin dashboard service keeps its date windows,
// trend policy and logging.
const { SESSIONS_COLLECTION } = require('./collections');
const { drain } = require('./cursor');

// The count is computed server-side: only the number crosses the wire.
const COUNT_UNIQUE_ACTIVE_USERS_AQL = `
  FOR s IN ${SESSIONS_COLLECTION}
    FILTER s.startTime >= @startDate
    FILTER @endDate == null OR s.startTime < @endDate
    COLLECT userId = s.userId
    COLLECT WITH COUNT INTO total
    RETURN total
`;

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createActiveUsers({ getDb }) {
  return {
    async countUniqueActiveUsers(startDate, endDate = null) {
      // One aggregate row: the shared drainer is enough.
      const [total] = await drain(getDb(), COUNT_UNIQUE_ACTIVE_USERS_AQL, { startDate, endDate });
      return total ?? 0;
    }
  };
}

module.exports = { createActiveUsers };
