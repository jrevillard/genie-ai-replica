// The session persistence the identity domain needs. Session POLICY (what
// an active session is, when it expires, what to do with an expired one)
// stays in the domain; this port only stores, retrieves and removes. It grows
// one method per need: no speculative surface.
//
// @typedef {Object} SessionStore
// @property {(userId: string, opts?: {legacyKey?: string|null}) => Promise<Object|null>} findActiveSession
//   The newest active, not-yet-ended session of the user (the legacy key is
//   matched as an alternative identity), or null when there is none. Whether
//   it has expired is the caller's decision.
// @property {(userId: string, opts?: {legacyKey?: string|null, activeOnly?: boolean}) => Promise<Array<Object>>} findUserSessions
//   The user's sessions, newest first; activeOnly keeps the active ones.
// @property {(expirationTime: string, limit: number) => Promise<Array<Object>>} findExpiredSessions
//   At most `limit` still-active sessions whose start is older than the given
//   ISO instant, and whose last activity is older too or was never recorded.
// @property {(sessionId: string) => Promise<Object>} findSession
// @property {(sessionId: string) => Promise<{session: Object, changed: boolean}>} endSession
//   Marks inactive with an end time. An already-inactive session is returned
//   as is with changed=false; changed=true means this call performed the update.
// @property {(sessionId: string) => Promise<number>} removeUserSessionLinks
//   Removes the edges that attach the session to its user, answering how many
//   were removed.
// @property {(sessionId: string) => Promise<number>} removeSessionQueryLinks
//   Removes the edges that attach the session to its queries, answering how
//   many were removed.
// @property {(startDate: string, endDate: string) => Promise<Object>} sessionStatistics
//   Totals, unique users, average duration and the per-device breakdown over
//   the period; `activeSessions` is a point-in-time count of the active ones,
//   not limited to the period (as the query has always answered).
//
// `sessionId` is the document key or the full `_id` for the document methods
// (findSession, endSession); the link removals match edges by full `_id` and
// need the full id.
//
// Implemented by the arangodb connector; injected by the host.
const PORT_MEMBERS = Object.freeze([
  'findActiveSession',
  'findUserSessions',
  'findExpiredSessions',
  'findSession',
  'endSession',
  'removeUserSessionLinks',
  'removeSessionQueryLinks',
  'sessionStatistics'
]);

module.exports = { PORT_MEMBERS };
