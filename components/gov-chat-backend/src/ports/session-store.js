// The session persistence the identity domain needs. Session POLICY (what
// an active session is, when it expires) stays in the domain; this port only
// stores and retrieves. It grows one method per need: no speculative surface.
//
// @typedef {Object} SessionStore
// @property {(userId: string, opts?: {legacyKey?: string|null, activeOnly?: boolean}) => Promise<Array<Object>>} findUserSessions
//   The user's sessions, newest first; activeOnly keeps active, un-ended ones.
// @property {(sessionId: string) => Promise<Object>} endSession
//   Marks inactive with an end time; an already-inactive session is returned as is.
//
// Implemented by the arangodb connector; injected by the host.
module.exports = {};
