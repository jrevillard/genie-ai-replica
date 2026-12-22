// The distinct active-user counts the admin surface needs. It grows one method
// per real need, in business vocabulary: the AQL and the sessions collection
// stay in the connector; the service keeps its date windows, trend policy and
// logging.
//
// @typedef {Object} ActiveUsers
// Two definitions live here, each named by its method:
// - countUniqueActiveUsers is MONTHLY ACTIVE USERS: a distinct user with at
//   least one session STARTED inside the window (a session still open but
//   started before it does not count);
// - countActiveUsersInLastDay is the admin dashboard's other definition: a
//   distinct user with a session STARTED in the last day (a session still
//   marked active but started before the window does not count).
// @property {(startDate: string, endDate?: string|null) => Promise<number>} countUniqueActiveUsers
//   Distinct users with a session starting at or after startDate (ISO string),
//   and before endDate when it is given. An omitted endDate leaves the upper
//   bound open. An empty result yields 0.
//
// Implemented by the arangodb connector; injected by the host.
// @property {() => Promise<number>} countActiveUsersInLastDay
//   The admin dashboard's other definition: a distinct user with a session
//   STARTED in the last day.
const PORT_MEMBERS = Object.freeze(['countUniqueActiveUsers', 'countActiveUsersInLastDay']);

module.exports = { PORT_MEMBERS };
