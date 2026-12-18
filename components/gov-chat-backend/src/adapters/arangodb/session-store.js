// The ArangoDB connector of the session-store port. It owns the AQL; the
// session service keeps its policy (expiration, throttled cleanup, logging).
const { aql } = require('arangojs');
const { literal } = require('arangojs/aql');
const { SESSIONS_COLLECTION, USER_SESSIONS_COLLECTION, SESSION_QUERIES_COLLECTION } = require('./collections');
const { drain } = require('./cursor');
const { activeUserPredicate } = require('./active-user-predicate');

// Collection names are inlined as trusted AQL text: a plain interpolation
// would be bound as a string.
const SESSIONS = literal(SESSIONS_COLLECTION);
const USER_SESSIONS = literal(USER_SESSIONS_COLLECTION);
const SESSION_QUERIES = literal(SESSION_QUERIES_COLLECTION);

// The identity-matching rule of the read paths: a session belongs to the user
// through its current id or the legacy one.
const userFilter = (userId, legacyKey) =>
  legacyKey
    ? aql`FILTER session.userId == ${userId} || session.userId == ${legacyKey}`
    : aql`FILTER session.userId == ${userId}`;

/**
 * @param {{getDb: () => Object, logger?: Object}} deps - resolves the live
 *   Arango handle on each call (the service may reconnect)
 */
function createSessionStore({ getDb, logger = null }) {
  const sessions = () => getDb().collection(SESSIONS_COLLECTION);

  return {
    async findActiveSession(userId, { legacyKey = null } = {}) {
      const cursor = await getDb().query(aql`
        FOR session IN ${SESSIONS}
          ${userFilter(userId, legacyKey)}
          FILTER session.active == true
          FILTER session.endTime == null
          SORT session.startTime DESC
          LIMIT 1
          RETURN session
      `);
      const session = await cursor.next();
      return session || null;
    },

    async findExpiredSessions(expirationTime, limit) {
      return drain(
        getDb(),
        aql`
        FOR session IN ${SESSIONS}
          FILTER session.active == true
          FILTER session.startTime < ${expirationTime}
          FILTER session.lastActiveTime == null OR session.lastActiveTime < ${expirationTime}
          LIMIT ${limit}
          RETURN session
      `
      );
    },

    async findUserSessions(userId, { legacyKey = null, activeOnly = false } = {}) {
      const activeFilter = activeOnly ? aql`FILTER session.active == true` : aql``;
      const cursor = await getDb().query(aql`
        FOR session IN ${SESSIONS}
          ${userFilter(userId, legacyKey)}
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
    },

    async removeUserSessionLinks(sessionId) {
      const cursor = await getDb().query(aql`
        FOR edge IN ${USER_SESSIONS}
          FILTER edge._to == ${sessionId}
          REMOVE edge IN ${USER_SESSIONS}
          RETURN edge._id
      `);
      return (await cursor.all()).length;
    },

    async removeSessionQueryLinks(sessionId) {
      const cursor = await getDb().query(aql`
        FOR edge IN ${SESSION_QUERIES}
          FILTER edge._from == ${sessionId}
          REMOVE edge IN ${SESSION_QUERIES}
          RETURN edge._id
      `);
      return (await cursor.all()).length;
    },

    async sessionStatistics(startDate, endDate) {
      const cursor = await getDb().query(aql`
        LET totalSessions = (
          FOR session IN ${SESSIONS}
            FILTER session.startTime >= ${startDate} && session.startTime <= ${endDate}
            COLLECT WITH COUNT INTO count
            RETURN count
        )[0]

        LET activeSessions = (
          FOR session IN ${SESSIONS}
            FILTER session.active == true
            COLLECT WITH COUNT INTO count
            RETURN count
        )[0]

        LET distinctUsers = (
          FOR session IN ${SESSIONS}
            FILTER session.startTime >= ${startDate} && session.startTime <= ${endDate}
            // An anonymous session carries no identity: a null or empty userId
            // is not a user. The literal() keeps the predicate as AQL text
            // instead of binding it as a value.
            FILTER ${literal(activeUserPredicate('session'))}
            COLLECT userId = session.userId
            RETURN 1
        )

        LET avgSessionDuration = (
          FOR session IN ${SESSIONS}
            FILTER session.startTime >= ${startDate} && session.startTime <= ${endDate}
            FILTER session.endTime != null
            LET duration = DATE_DIFF(session.startTime, session.endTime, "ms")
            COLLECT AGGREGATE avgDuration = AVG(duration)
            RETURN avgDuration
        )[0]

        LET sessionsByDevice = (
          FOR session IN ${SESSIONS}
            FILTER session.startTime >= ${startDate} && session.startTime <= ${endDate}
            FILTER session.deviceInfo != null
            COLLECT deviceType = session.deviceInfo.type WITH COUNT INTO count
            RETURN { deviceType, count }
        )

        RETURN {
          totalSessions,
          activeSessions,
          uniqueUsers: LENGTH(distinctUsers),
          avgSessionDuration,
          sessionsByDevice
        }
      `);
      return cursor.next();
    }
  };
}

module.exports = { createSessionStore };
