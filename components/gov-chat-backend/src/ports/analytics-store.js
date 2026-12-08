// The analytics persistence the admin surface needs. It grows one method per
// need (no speculative surface): aggregation POLICY stays in the service, the
// AQL and the collection names belong to the connector.
//
// @typedef {Object} AnalyticsStore
// @property {(startDate: string, endDate: string) => Promise<number>} countUniqueUsers
//   Distinct users who ran a query in [startDate, endDate] (ISO strings).
//   Queries with a null or empty userId are excluded; an empty result yields 0.
//
// Implemented by the arangodb connector; injected by the host.
module.exports = {};
