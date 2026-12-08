// The analytics persistence the admin surface needs. It grows one method per
// need (no speculative surface): aggregation POLICY stays in the service, the
// AQL and the collection names stay here.
//
// @typedef {Object} AnalyticsStore
// @property {(startDate: string, endDate: string) => Promise<number>} countUniqueUsers
//   Distinct users who ran a query in [startDate, endDate] (ISO strings).
//
// Implemented by the arangodb connector; injected by the host.
module.exports = {};
