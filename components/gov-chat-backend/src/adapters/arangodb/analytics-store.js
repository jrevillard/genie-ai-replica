// The ArangoDB connector of the analytics-store port. It owns the AQL, the
// `analytics` collection name and the projections; the consuming service keeps
// its date policy, logging and its own error handling.
const COUNT_UNIQUE_USERS_AQL = `
  LET usersList = (
    FOR a IN analytics
      FILTER a.type == 'query'
      FILTER a.timestamp >= @startDate AND a.timestamp <= @endDate
      FILTER a.userId != null AND a.userId != ""
      RETURN DISTINCT a.userId
  )

  RETURN LENGTH(usersList)
`;

// The most recent monthly record of a closed window; the caller decides the
// window and reads whichever fields it needs off the record.
const LATEST_MONTHLY_RECORD_AQL = `
  FOR a IN analytics
    FILTER a.period == 'monthly' AND a.startDate >= @from AND a.startDate < @to
    SORT a.startDate DESC
    LIMIT 1
    RETURN a
`;

// The identity of a record: one per (period, startDate).
const FIND_RECORD_KEY_AQL = `
  FOR a IN analytics
    FILTER a.period == @period AND a.startDate == @startDate
    LIMIT 1
    RETURN a._key
`;

const UPDATE_RECORD_AQL = `
  UPDATE @key WITH @data IN analytics
`;

const INSERT_RECORD_AQL = `
  INSERT @data INTO analytics
`;

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createAnalyticsStore({ getDb }) {
  return {
    async countUniqueUsers(startDate, endDate) {
      const cursor = await getDb().query(COUNT_UNIQUE_USERS_AQL, { startDate, endDate });
      const result = await cursor.next();
      return result || 0;
    },

    async findMonthlyRecord(from, to) {
      const cursor = await getDb().query(LATEST_MONTHLY_RECORD_AQL, { from, to });
      return (await cursor.next()) ?? null;
    },

    async saveRecord(record) {
      // No identity, no lookup: an event that names no period is a plain row.
      if (!record.period || record.startDate == null) {
        await getDb().query(INSERT_RECORD_AQL, { data: record });
        return { updated: false };
      }
      const findCursor = await getDb().query(FIND_RECORD_KEY_AQL, {
        period: record.period,
        startDate: record.startDate
      });
      const key = await findCursor.next();
      if (key) {
        await getDb().query(UPDATE_RECORD_AQL, { key, data: record });
        return { updated: true, key };
      }
      await getDb().query(INSERT_RECORD_AQL, { data: record });
      return { updated: false };
    }
  };
}

module.exports = { createAnalyticsStore };
