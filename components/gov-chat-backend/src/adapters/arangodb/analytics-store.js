// The ArangoDB connector of the analytics-store port. It owns the AQL, the
// collection names it reads (`analytics`, `queries`) and the projections; the
// consuming service keeps its date policy, logging and its own error handling.
const { ANALYTICS_COLLECTION, QUERIES_COLLECTION } = require('./collections');
const { drain } = require('./cursor');
const COUNT_UNIQUE_USERS_AQL = `
  LET usersList = (
    FOR a IN ${ANALYTICS_COLLECTION}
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
  FOR a IN ${ANALYTICS_COLLECTION}
    FILTER a.period == 'monthly' AND a.startDate >= @from AND a.startDate < @to
    SORT a.startDate DESC
    LIMIT 1
    RETURN a
`;

// The identity of a record: one per (period, startDate). One atomic statement,
// so two concurrent polls cannot both insert.
const UPSERT_RECORD_AQL = `
  UPSERT { period: @period, startDate: @startDate }
    INSERT @data
    UPDATE @data
    IN ${ANALYTICS_COLLECTION}
    RETURN { updated: OLD != null, key: NEW._key }
`;

const INSERT_RECORD_AQL = `
  INSERT @data INTO ${ANALYTICS_COLLECTION}
`;

// Average response time of the queries of one window, in MILLISECONDS as
// stored (`q.responseTime`). An omitted upper bound leaves the window open;
// the caller decides the window. No unit conversion happens here: both the
// current and the previous window read the same stored unit.
const AVERAGE_RESPONSE_TIME_AQL = `
  FOR q IN ${QUERIES_COLLECTION}
    FILTER q.timestamp >= @startDate
    FILTER @endDate == null OR q.timestamp < @endDate
    COLLECT AGGREGATE avgTime = AVERAGE(q.responseTime), count = COUNT()
    RETURN { avgTime, count }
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

    async averageResponseTime(startDate, endDate = null) {
      const [row] = await drain(getDb(), AVERAGE_RESPONSE_TIME_AQL, { startDate, endDate });
      return { avgTime: row?.avgTime ?? 0, count: row?.count ?? 0 };
    },

    async findMonthlyRecord(from, to) {
      const [record] = await drain(getDb(), LATEST_MONTHLY_RECORD_AQL, { from, to });
      return record ?? null;
    },

    async saveRecord(record) {
      // No identity, no upsert: an event that names no period is a plain row
      // (documented on the port).
      if (!record.period || record.startDate == null) {
        await getDb().query(INSERT_RECORD_AQL, { data: record });
        return { updated: false };
      }
      const cursor = await getDb().query(UPSERT_RECORD_AQL, {
        period: record.period,
        startDate: record.startDate,
        data: record
      });
      return (await cursor.next()) || { updated: false };
    }
  };
}

module.exports = { createAnalyticsStore };
