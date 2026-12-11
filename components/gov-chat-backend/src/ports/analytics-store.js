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
// @property {(record: Object) => Promise<{updated: boolean, key?: string}>} saveRecord
//   Persist a record under its (period, startDate) identity: update the record
//   already there, or insert a new one. Reports which happened and, for an
//   write it made, the key of the touched document (on an insert too).
//
// Implemented by the arangodb connector; injected by the host.
//   A record without period or startDate carries no identity: it is appended, never updated.
module.exports = {};
