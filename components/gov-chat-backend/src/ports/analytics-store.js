// The analytics persistence the admin surface needs. It grows one method per
// need (no speculative surface): aggregation POLICY stays in the service, the
// AQL and the collection names belong to the connector.
//
// @typedef {Object} AnalyticsStore
// @property {(startDate: string, endDate: string) => Promise<number>} countUniqueUsers
//   Distinct users who ran a query in [startDate, endDate] (ISO strings).
//   Queries with a null or empty userId are excluded; an empty result yields 0.
// @property {(from: string, to: string) => Promise<Object|null>} findMonthlyRecord
//   The most recent monthly analytics record whose startDate falls in
//   [from, to), or null when that window holds none.
// @property {(startDate: string, endDate?: string|null) => Promise<{avgTime: number, count: number}>} averageResponseTime
//   Average and count of the query response times recorded in
//   [startDate, endDate), in MILLISECONDS as stored. An omitted endDate leaves
//   the upper bound open. An empty window yields { avgTime: 0, count: 0 }.
//   Both windows a caller compares read the same unit: the caller does the
//   trend arithmetic, the connector never rescales.
// @property {() => Promise<Object|null>} probe
//   One trivial read proving the store answers: the row it answered with, or
//   null when it answered nothing. Rejects when the read fails.
// @property {(startDate: string, endDate: string) => Promise<Object|null>} summarizeDashboard
//   The query, category, feedback, user and top-query aggregate of
//   [startDate, endDate] as one object (zero counters when the window holds
//   none); null only when the store answers no row at all. The shape is the
//   aggregate's own; the service localizes and defaults it. Each top query's
//   average response time is over its whole recorded history, not the window.
// @property {(startDate: string, endDate: string, interval: string) => Promise<Array<{date: string, totalQueries: number, uniqueUsers: number}>>} listQueryActivityByBucket
//   Query activity of [startDate, endDate] grouped by time bucket: one row per
//   non-empty bucket with its label, query count and distinct users. `interval`
//   is `hourly`, `daily`, `weekly` or `monthly`; any other value groups by day.
// @property {(fromMs: number, toMs: number) => Promise<Array<{categoryId: string, average: number}>>} listCategorySatisfaction
//   One row per category with feedback in the [fromMs, toMs] window
//   (milliseconds since epoch), each carrying its average rating (1..5).
// @property {(record: Object) => Promise<{updated: boolean, key?: string}>} saveRecord
//   Persist a record under its (period, startDate) identity: update the record
//   already there, or insert a new one. Reports which happened and, for a
//   write it made, the key of the touched document (on an insert too).
//
// Implemented by the arangodb connector; injected by the host.
//   A record without period or startDate carries no identity: it is appended, never updated.
const PORT_MEMBERS = Object.freeze([
  'countUniqueUsers',
  'listCategorySatisfaction',
  'listQueryActivityByBucket',
  'probe',
  'summarizeDashboard',
  'findMonthlyRecord',
  'saveRecord',
  'averageResponseTime'
]);

module.exports = { PORT_MEMBERS };
