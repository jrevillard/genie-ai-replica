// The user-directory reads the admin surface needs. It grows one method per
// real need, in business vocabulary: the AQL, the collection names and the
// user projection stay in the connector; the service keeps its pagination
// policy, logging and response assembly.
//
// @typedef {Object} UserDirectory
// @property {() => Promise<number>} countUsers
//   Non-deleted users.
// @property {() => Promise<number>} countNewUsersInLastMonth
//   Non-deleted users created in the last month.
// @property {(limit: number) => Promise<Array<Object>>} listRecentlyUpdatedUsers
//   The most recently updated non-deleted users, projected for the admin
//   list (key, login name, email, full name, roles).
// @property {(query: {field: string, term: string, limit: number, offset: number}) => Promise<{total: number, users: Array<Object>}>} searchUsers
//   One page of non-deleted users matching the term on the given field
//   (name, email, exactEmail, role or all), with the total match count for
//   the pagination block. An empty term matches every user.
//
// Implemented by the arangodb connector; injected by the host.
module.exports = {};
