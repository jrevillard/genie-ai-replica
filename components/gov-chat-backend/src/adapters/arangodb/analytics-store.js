// The ArangoDB connector of the analytics-store port. It owns the AQL, the
// collection names it reads (`analytics`, `queries`) and the projections; the
// consuming service keeps its date policy, logging and its own error handling.
const { ANALYTICS_COLLECTION, QUERIES_COLLECTION } = require('./collections');
const { drain } = require('./cursor');
<<<<<<< HEAD
const { activeUserPredicate } = require('./active-user-predicate');

// The ONE active-user predicate (#2661), by alias: the analytics and
// queries figures read the same exclusion, so they cannot drift apart on
// an empty-string userId. The queries-collection site (#2890) binds it to
// `u` — a null and an empty-string userId are anonymous traffic, not a user.
const ACTIVE_USER_PREDICATE = activeUserPredicate('a');
const QUERIES_ACTIVE_USER_PREDICATE = activeUserPredicate('u');
=======
>>>>>>> origin/main
const COUNT_UNIQUE_USERS_AQL = `
  LET usersList = (
    FOR a IN ${ANALYTICS_COLLECTION}
      FILTER a.type == 'query'
      FILTER a.timestamp >= @startDate AND a.timestamp <= @endDate
<<<<<<< HEAD
      FILTER ${ACTIVE_USER_PREDICATE}
=======
      FILTER a.userId != null AND a.userId != ""
>>>>>>> origin/main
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

const PROBE_AQL = `
  RETURN {
    test: "Connection is working"
  }
`;

// The whole dashboard aggregate in one round-trip: query totals, category
// distribution, feedback split, active users and the top queries of the window.
const DASHBOARD_AQL = `
  LET totalQueriesCount = (
    FOR a IN ${ANALYTICS_COLLECTION}
      FILTER a.type == 'query'
      FILTER a.timestamp >= @startDate AND a.timestamp <= @endDate
      COLLECT WITH COUNT INTO count
      RETURN count
  )[0]

  LET unansweredQueriesCount = (
    FOR a IN ${ANALYTICS_COLLECTION}
      FILTER a.type == 'query'
      FILTER a.timestamp >= @startDate AND a.timestamp <= @endDate
      FILTER a.data.isAnswered == false
      COLLECT WITH COUNT INTO count
      RETURN count
  )[0]

  LET averageResponseTimeValue = (
    FOR a IN ${ANALYTICS_COLLECTION}
      FILTER a.type == 'query'
      FILTER a.timestamp >= @startDate AND a.timestamp <= @endDate
      FILTER a.data.responseTime > 0
      COLLECT AGGREGATE avgTime = AVG(a.data.responseTime)
      RETURN avgTime
  )[0]

  LET categoryDistributionData = (
    FOR a IN ${ANALYTICS_COLLECTION}
      FILTER a.type == 'query'
      FILTER a.timestamp >= @startDate AND a.timestamp <= @endDate
      FILTER a.data.categoryId != null
      COLLECT categoryId = a.data.categoryId WITH COUNT INTO catCount

      RETURN {
        categoryId: categoryId,
        count: catCount,
        value: catCount
      }
  )

  LET feedbackStatsData = (
    LET feedbacksData = (
      FOR a IN ${ANALYTICS_COLLECTION}
        FILTER a.type == 'feedback'
        FILTER a.timestamp >= @startDate AND a.timestamp <= @endDate
        RETURN a
    )

    LET totalFeedbackCount = LENGTH(feedbacksData)
    LET positiveFeedbackCount = (
      FOR f IN feedbacksData
        FILTER f.data.rating >= 4
        COLLECT WITH COUNT INTO count
        RETURN count
    )[0] || 0

    LET negativeFeedbackCount = (
      FOR f IN feedbacksData
        FILTER f.data.rating <= 2
        COLLECT WITH COUNT INTO count
        RETURN count
    )[0] || 0

    LET neutralFeedbackCount = totalFeedbackCount - positiveFeedbackCount - negativeFeedbackCount

    RETURN {
      total: totalFeedbackCount,
      positive: positiveFeedbackCount,
      neutral: neutralFeedbackCount,
      negative: negativeFeedbackCount,
      positivePercentage: totalFeedbackCount > 0 ? (positiveFeedbackCount / totalFeedbackCount) * 100 : 0,
      negativePercentage: totalFeedbackCount > 0 ? (negativeFeedbackCount / totalFeedbackCount) * 100 : 0
    }
  )[0]

  LET userStatsData = (
    LET activeUsersData = (
      FOR a IN ${ANALYTICS_COLLECTION}
        FILTER a.type == 'query'
        FILTER a.timestamp >= @startDate AND a.timestamp <= @endDate
<<<<<<< HEAD
        FILTER ${ACTIVE_USER_PREDICATE}
=======
        FILTER a.userId != null
>>>>>>> origin/main

        COLLECT userId = a.userId

        RETURN userId
    )

    RETURN {
      activeCount: LENGTH(activeUsersData)
    }
  )[0]

  LET topQueriesData = (
    FOR a IN ${ANALYTICS_COLLECTION}
      FILTER a.type == 'query'
      FILTER a.timestamp >= @startDate AND a.timestamp <= @endDate

<<<<<<< HEAD
      COLLECT queryText = a.data.text AGGREGATE
        queryTextCount = COUNT(),
        responseTimeCount = SUM(a.data.responseTime > 0 ? 1 : 0),
        responseTimeSum = SUM(a.data.responseTime > 0 ? a.data.responseTime : 0)

      LET avgResponseTimeForQuery = responseTimeCount > 0 ?
        responseTimeSum / responseTimeCount : 0
=======
      COLLECT queryText = a.data.text WITH COUNT INTO queryTextCount
      LET responseTimeData = (
        FOR q IN ${ANALYTICS_COLLECTION}
          FILTER q.type == 'query'
          FILTER q.timestamp >= @startDate AND q.timestamp <= @endDate
          FILTER q.data.text == queryText
          FILTER q.data.responseTime > 0
          RETURN q.data.responseTime
      )

      LET avgResponseTimeForQuery = LENGTH(responseTimeData) > 0 ?
        AVERAGE(responseTimeData) : 0
>>>>>>> origin/main

        SORT queryTextCount DESC
        LIMIT 5

        RETURN {
          text: queryText,
          count: queryTextCount,
          avgTime: ROUND(avgResponseTimeForQuery * 10) / 10
        }
  )

  RETURN {
    queries: {
      total: totalQueriesCount || 0,
      unanswered: unansweredQueriesCount || 0,
      answeredPercentage: totalQueriesCount > 0 ? ((totalQueriesCount - unansweredQueriesCount) / totalQueriesCount) * 100 : 0,
      avgResponseTime: averageResponseTimeValue || 0
    },
    categories: categoryDistributionData,
    feedback: feedbackStatsData,
    users: userStatsData,
    topQueries: topQueriesData
  }
`;

// The bucket label is AQL's DATE_FORMAT token, so the interval-to-format
// mapping belongs here, beside the query that consumes it.
const DAILY_DATE_FORMAT = '%Y-%m-%d';
const DATE_FORMAT_BY_INTERVAL = new Map([
  ['hourly', '%Y-%m-%dT%H:00:00Z'],
  ['daily', DAILY_DATE_FORMAT],
  ['weekly', '%Y-W%W'],
  ['monthly', '%Y-%m']
]);

const QUERY_ACTIVITY_BY_BUCKET_AQL = `
  FOR q IN ${QUERIES_COLLECTION}
    FILTER q.timestamp >= @startDate AND q.timestamp <= @endDate
    COLLECT dateGroup = DATE_FORMAT(q.timestamp, @dateFormat) INTO groups
<<<<<<< HEAD
    LET uniqueUsers = LENGTH(
      (
        FOR u IN groups[*].q
          FILTER ${QUERIES_ACTIVE_USER_PREDICATE}
          RETURN DISTINCT u.userId
      )
    )
=======
    LET uniqueUsers = LENGTH(UNIQUE(groups[*].q.userId))
>>>>>>> origin/main
    LET totalQueries = LENGTH(groups)
    RETURN {
      date: dateGroup,
      totalQueries: totalQueries,
      uniqueUsers: uniqueUsers
    }
`;

// One row per category with rated feedback in the window. A COLLECT group
// always holds at least one row, so the rating count is never zero.
const CATEGORY_SATISFACTION_AQL = `
  FOR q IN ${QUERIES_COLLECTION}
    FILTER q.userFeedback != null
    FILTER q.userFeedback.rating != null
    FILTER DATE_TIMESTAMP(q.timestamp) >= @from AND DATE_TIMESTAMP(q.timestamp) <= @to
    COLLECT categoryId = q.categoryId AGGREGATE
      totalRatings = COUNT(),
      sumRatings = SUM(TO_NUMBER(q.userFeedback.rating))
    FILTER totalRatings > 0
    RETURN {
      categoryId,
      average: (sumRatings / totalRatings)
    }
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

    async probe() {
      const [row] = await drain(getDb(), PROBE_AQL);
      return row ?? null;
    },

    async summarizeDashboard(startDate, endDate) {
      const [summary] = await drain(getDb(), DASHBOARD_AQL, { startDate, endDate });
      return summary ?? null;
    },

    async listQueryActivityByBucket(startDate, endDate, interval) {
      const dateFormat = DATE_FORMAT_BY_INTERVAL.get(interval) ?? DAILY_DATE_FORMAT;
      return drain(getDb(), QUERY_ACTIVITY_BY_BUCKET_AQL, { startDate, endDate, dateFormat });
    },

    async listCategorySatisfaction(from, to) {
      return drain(getDb(), CATEGORY_SATISFACTION_AQL, { from, to });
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
