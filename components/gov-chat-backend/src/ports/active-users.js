// The distinct active-user counts the admin surface needs. It grows one method
// per real need, in business vocabulary: the AQL and the sessions collection
// stay in the connector; the service keeps its date windows, trend policy and
// logging.
//
// @typedef {Object} ActiveUsers
// @property {(startDate: string, endDate?: string|null) => Promise<number>} countUniqueActiveUsers
//   Distinct users with a session starting at or after startDate (ISO string),
//   and before endDate when it is given. An omitted endDate leaves the upper
//   bound open. An empty result yields 0.
//
// Implemented by the arangodb connector; injected by the host.
module.exports = {};
