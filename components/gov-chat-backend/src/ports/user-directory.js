// The user-directory reads the admin surface and the user-identity resolution need. It grows one method per
// real need, in business vocabulary: the AQL, the collection names and the
// user projection stay in the connector; the service keeps its pagination
// policy, logging and response assembly.
//
// @typedef {Object} AdminUserRow
// @property {string} _key
// @property {string} [loginName]
// @property {string} [email]
// @property {string|null} fullName
// @property {Array<string>} roles - the user's roles, Keycloak's built-in ones excluded
// @property {string} [sub] - the OIDC subject, when the read carries it
// @property {string} [createdAt]
// @property {string} [updatedAt]
//
// @typedef {Object} UserDirectory
// @property {() => Promise<number>} countUsers
//   Non-deleted users.
// @property {() => Promise<number>} countNewUsersInLastMonth
//   Non-deleted users created in the last month.
// @property {(limit: number) => Promise<Array<AdminUserRow>>} listRecentlyUpdatedUsers
//   The most recently updated non-deleted users, projected for the admin
//   list (key, login name, email, full name, roles).
// @property {(query: {field: string, term: string, limit: number, offset: number}) => Promise<{total: number, users: Array<AdminUserRow>}>} searchUsers
//   One page of non-deleted users matching the term on the given field
//   (name, email, exactEmail, role or all), with the total match count for
//   the pagination block. An empty term matches every user. Both paged
//   methods reject a non-integer or negative limit/offset with a TypeError.
// @property {(userId: string) => Promise<{fullName: string|null, email: string|null}|null>} findUserIdentity
//   The stored identity of one user (full name and email), null when no user
//   carries that key. The caller decides which field to display.
// @property {(userKey: string) => Promise<{sub: string|null, issSub: string|null, erasedKey: string|null}|null>} findIdentity
//   The OIDC subject, the provisioning identifier and the erasure tombstone
//   digest of one user document, or null when no document carries that key.
//   A field is null when the record never bound it: sub/issSub are null on
//   an already-erased record, where erasedKey carries the tombstone digest
//   the erasure wrote (the duplicate-removal retry keys on it, #1458).
//
// Implemented by the arangodb connector; injected by the host.
const PORT_MEMBERS = Object.freeze([
  'countUsers',
  'countNewUsersInLastMonth',
  'listRecentlyUpdatedUsers',
  'searchUsers',
  'findIdentity',
  'findUserIdentity'
]);

module.exports = { PORT_MEMBERS };
