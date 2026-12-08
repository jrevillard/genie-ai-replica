// The ArangoDB connector of the session-store port. It owns the AQL; the
// session service keeps its policy (expiration, throttled cleanup, logging).
const { aql } = require('arangojs');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle on
 *   each call (the service may reconnect)
 */
function createSessionStore({ getDb }) {
  const sessions = () => getDb().collection('sessions');

  return {
    async findUserSessions(userId, { legacyKey = null, activeOnly = false } = {}) {
      const userFilter = legacyKey
        ? aql`FILTER session.userId == ${userId} || session.userId == ${legacyKey}`
        : aql`FILTER session.userId == ${userId}`;
      const activeFilter = activeOnly ? aql`FILTER session.active == true` : aql``;
      const cursor = await getDb().query(aql`
        FOR session IN sessions
          ${userFilter}
          ${activeFilter}
          SORT session.startTime DESC
          RETURN session
      `);
      return cursor.all();
    },

    async endSession(sessionId) {
      // The read before the update is best-effort (as it always was): a read
      // failure must not stop ending the session, an already-inactive one is
      // returned untouched.
      try {
        const current = await sessions().document(sessionId);
        if (!current.active) return current;
      } catch {
        // proceed to the update
      }
      const updated = await sessions().update(
        sessionId,
        { active: false, endTime: new Date().toISOString() },
        { returnNew: true }
      );
      return updated.new;
    }
  };
}

module.exports = { createSessionStore };
