// The ArangoDB connector of the analytics-store port. It owns the AQL and the
// empty-result fallback; the analytics service keeps its date policy, logging
// and its own error handling.
/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createAnalyticsStore({ getDb }) {
  return {
    async countUniqueUsers(startDate, endDate) {
      const query = `
        LET usersList = (
          FOR a IN analytics
            FILTER a.type == 'query'
            FILTER a.timestamp >= @startDate AND a.timestamp <= @endDate
            FILTER a.userId != null AND a.userId != ""
            RETURN DISTINCT a.userId
        )

        RETURN LENGTH(usersList)
      `;
      const cursor = await getDb().query(query, { startDate, endDate });
      const result = await cursor.next();
      return result || 0;
    }
  };
}

module.exports = { createAnalyticsStore };
