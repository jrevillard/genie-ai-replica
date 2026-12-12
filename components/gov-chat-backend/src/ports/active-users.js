// The distinct active-user counts the admin surface needs. It grows one method
// per real need, in business vocabulary: the AQL and the sessions collection
// stay in the connector; the service keeps its date windows, trend policy and
// logging.
//
// @typedef {Object} ActiveUsers
// The definition this port implements is MONTHLY ACTIVE USERS: a distinct user
// with at least one session STARTED inside the window. A user whose session is
//   (countActiveUsersInLastDay below is that open-session-aware definition.)
// open-session-aware definition).
// @property {(startDate: string, endDate?: string|null) => Promise<number>} countUniqueActiveUsers
//   Distinct users with a session starting at or after startDate (ISO string),
//   and before endDate when it is given. An omitted endDate leaves the upper
//   bound open. An empty result yields 0.
//
// Implemented by the arangodb connector; injected by the host.
// @property {() => Promise<number>} countActiveUsersInLastDay
//   The admin dashboard's other definition: a distinct user with a session
//   started in the last day OR a session still marked active.
module.exports = {};
