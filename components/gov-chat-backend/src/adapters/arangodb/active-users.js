// The ArangoDB connector of the active-users port. It owns the AQL and the
// sessions collection name; the admin dashboard service keeps its date windows,
// trend policy and logging.
const { SESSIONS_COLLECTION } = require('./collections');
const { drain } = require('./cursor');
<<<<<<< HEAD
const { activeUserPredicate } = require('./active-user-predicate');

// The count is computed server-side: only the number crosses the wire.
// An anonymous session carries no identity: the shared predicate (#2661)
// excludes a null or empty userId before it can form its own user group.
=======

// The count is computed server-side: only the number crosses the wire.
>>>>>>> origin/main
const COUNT_UNIQUE_ACTIVE_USERS_AQL = `
  FOR s IN ${SESSIONS_COLLECTION}
    FILTER s.startTime >= @startDate
    FILTER @endDate == null OR s.startTime < @endDate
<<<<<<< HEAD
    FILTER ${activeUserPredicate('s')}
=======
>>>>>>> origin/main
    COLLECT userId = s.userId
    COLLECT WITH COUNT INTO total
    RETURN total
`;

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createActiveUsers({ getDb }) {
  return {
    async countActiveUsersInLastDay() {
      // #146 - a session counts when it STARTED in the window: sessions only
      // flip inactive on an explicit logout, so an `OR s.active` arm counts
      // every abandoned session and the number grows without bound.
      // A plain JS template: the name is resolved before AQL sees it.
      const [total] = await drain(
        getDb(),
        `
        LET oneDayAgo = DATE_SUBTRACT(DATE_NOW(), 1, "day")
        RETURN LENGTH(
          FOR s IN ${SESSIONS_COLLECTION}
            FILTER s.startTime >= oneDayAgo
<<<<<<< HEAD
            FILTER ${activeUserPredicate('s')}
=======
>>>>>>> origin/main
            COLLECT userId = s.userId
            RETURN 1
        )
      `
      );
      return total ?? 0;
    },

    async countUniqueActiveUsers(startDate, endDate = null) {
      // One aggregate row: the shared drainer is enough.
      const [total] = await drain(getDb(), COUNT_UNIQUE_ACTIVE_USERS_AQL, { startDate, endDate });
      return total ?? 0;
    }
  };
}

module.exports = { createActiveUsers };
