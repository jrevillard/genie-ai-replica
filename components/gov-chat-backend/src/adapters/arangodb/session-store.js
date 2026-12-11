// The ArangoDB connector of the session-store port. It owns the AQL; the
// session service keeps its policy (expiration, throttled cleanup, logging).
const { aql } = require('arangojs');
const { SESSIONS_COLLECTION } = require('./collections');

/**
 * @param {{getDb: () => Object, logger?: Object}} deps - resolves the live
 *   Arango handle on each call (the service may reconnect)
 */
function createSessionStore({ getDb, logger = null }) {
  const sessions = () => getDb().collection(SESSIONS_COLLECTION);

  return {
    async findUserSessions(userId, { legacyKey = null, activeOnly = false } = {}) {
      const userFilter = legacyKey
        ? aql`FILTER session.userId == ${userId} || session.userId == ${legacyKey}`
        : aql`FILTER session.userId == ${userId}`;
      const activeFilter = activeOnly ? aql`FILTER session.active == true` : aql``;
      const cursor = await getDb().query(aql`
        // The literal, not an interpolation: arangojs would bind a string.
        // collections.js holds the shared name.
        FOR session IN sessions
          ${userFilter}
          ${activeFilter}
          SORT session.startTime DESC
          RETURN session
      `);
      return cursor.all();
    },

    async findSession(sessionId) {
      try {
        return await sessions().document(sessionId);
      } catch (readError) {
        if (logger) logger.error(`Error reading session: ${readError.message}`, { stack: readError.stack });
        throw readError;
      }
    },

    /**
     * @returns {Promise<{session: Object, changed: boolean}>} the document
     *   after the attempt, and whether this call actually ended it
     */
    async endSession(sessionId) {
      // The read before the update is best-effort (as it always was): a read
      // failure must not stop ending the session; an already-inactive one is
      // returned untouched.
      try {
        const current = await sessions().document(sessionId);
        if (!current.active) return { session: current, changed: false };
      } catch (readError) {
        if (logger)
          logger.error(`Error reading session before update: ${readError.message}`, { stack: readError.stack });
      }
      const updated = await sessions().update(
        sessionId,
        { active: false, endTime: new Date().toISOString() },
        { returnNew: true }
      );
      return { session: updated.new, changed: true };
    }
  };
}

module.exports = { createSessionStore };
