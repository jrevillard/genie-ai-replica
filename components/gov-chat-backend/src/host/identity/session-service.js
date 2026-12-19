const { logger, dbService } = require('../../../shared-lib');
const { assertPort } = require('../../domain/port-check');

// The members of the session-store port this consumer uses (src/ports/session-store.js
// is the prose contract). A connector missing one is a code defect, not a runtime case.
const SESSION_STORE_METHODS = [
  'findActiveSession',
  'findUserSessions',
  'findExpiredSessions',
  'findSession',
  'endSession',
  'removeUserSessionLinks',
<<<<<<< HEAD
  'removeSessionQueryLinks'
=======
  'removeSessionQueryLinks',
  'sessionStatistics'
>>>>>>> origin/main
];

class SessionService {
  constructor() {
    this.sessionExpirationTime = parseInt(process.env.SESSION_EXPIRATION_TIME, 10) || 30 * 60 * 1000; // 30 minutes in milliseconds
    this.db = null;
    this.sessions = null;
    this.userSessions = null;
    this.sessionStore = null;
    this.initialized = false;
    this._lastCleanupTime = 0;
    this._cleanupIntervalMs = 5 * 60 * 1000; // Throttle: cleanup at most every 5 minutes
    logger.info('SessionService constructor called');
  }

  /**
   * Inject the session-store connector (the composition root does this
   * before init). The port shape is checked here, at the injection point.
   * @param {Object} connector - the arangodb session-store adapter
   */
  setSessionStore(connector) {
    assertPort(connector, 'session-store', SESSION_STORE_METHODS);
    this.sessionStore = connector;
  }

  async init() {
    if (this.initialized) {
      logger.debug('SessionService already initialized, skipping');
      return;
    }
    try {
      this.db = await dbService.getConnection('default');

      this.sessions = this.db.collection('sessions');
      if (!this.sessionStore) {
        throw new Error('SessionService: session-store connector was not injected');
      }
      this.userSessions = this.db.collection('userSessions');

      this.initialized = true;
      logger.info(`SessionService initialized successfully with expiration time: ${this.sessionExpirationTime}ms`);
    } catch (error) {
      logger.error(`Error initializing SessionService: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  async createSession(userId, userKey, deviceInfo = {}, ipAddress = '') {
    try {
      logger.info(`Creating session for user ${userId}`);

      const basicSessionDoc = {
        userId,
        startTime: new Date().toISOString(),
        active: true
      };

      logger.info(`Creating session document for user ${userId}`);
      const session = await this.sessions.save(basicSessionDoc);
      const sessionId = session._key;
      logger.info(`Session created with auto-generated key: ${sessionId}`);

      const updateData = {};

      if (deviceInfo && typeof deviceInfo === 'object' && Object.keys(deviceInfo).length > 0) {
        updateData.deviceInfo = deviceInfo;
      }

      if (ipAddress && typeof ipAddress === 'string') {
        updateData.ipAddress = ipAddress;
      }

      if (Object.keys(updateData).length > 0) {
        logger.info(`Updating session ${sessionId} with additional data: ${JSON.stringify(updateData)}`);
        await this.sessions.update(sessionId, updateData);
      }

      try {
        logger.info(`Creating edge between user ${userId} and session ${sessionId}`);
        await this.userSessions.save({
          _from: `users/${userKey}`,
          _to: `sessions/${sessionId}`,
          createdAt: new Date().toISOString()
        });
        logger.info(`Edge created successfully between user ${userId} and session ${sessionId}`);
      } catch (error) {
        logger.error(`Error creating user-session edge for user ${userId}: ${error.message}`, { stack: error.stack });
      }

      const fullSession = await this.sessions.document(sessionId);
      logger.info(`Session created successfully: ${sessionId} for user ${userId}`);
      return fullSession;
    } catch (error) {
      logger.error(`Error creating session for user ${userId}: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  async getActiveSession(userId, { legacyKey = null } = {}) {
    try {
      logger.info(`Fetching active session for user ${userId}`);

      const session = await this.sessionStore.findActiveSession(userId, { legacyKey });

      if (!session) {
        logger.info(`No active session found for user ${userId}`);
        return null;
      }

      const sessionStartTime = new Date(session.startTime).getTime();
      const lastActive = session.lastActiveTime ? new Date(session.lastActiveTime).getTime() : sessionStartTime;
      const currentTime = new Date().getTime();

      if (currentTime - lastActive > this.sessionExpirationTime) {
        logger.info(`Session ${session._key} for user ${userId} has expired`);
        await this.endSession(session._key);
        return null;
      }

      logger.info(`Active session retrieved successfully: ${session._key} for user ${userId}`);
      return session;
    } catch (error) {
      logger.error(`Error getting active session for user ${userId}: ${error.message}`, { stack: error.stack });
      return null;
    }
  }

  async getOrCreateSession(userId, userKey, deviceInfo = {}, ipAddress = '') {
    try {
      logger.info(`Getting or creating session for user ${userId}`);

      // Lazy cleanup: purge expired sessions on each access (throttled, no cron required)
      const now = Date.now();
      if (now - this._lastCleanupTime > this._cleanupIntervalMs) {
        this._lastCleanupTime = now;
        this.cleanupExpiredSessions().catch((err) => {
          logger.warn(`Background session cleanup failed: ${err.message}`);
        });
      }

      const activeSession = await this.getActiveSession(userId, { legacyKey: userKey });

      if (activeSession) {
        logger.info(`Returning existing active session: ${activeSession._key} for user ${userId}`);
        return activeSession;
      }

      logger.info(`No active session found, creating new session for user ${userId}`);
      const newSession = await this.createSession(userId, userKey, deviceInfo, ipAddress);
      logger.info(`Session retrieved or created successfully: ${newSession._key} for user ${userId}`);
      return newSession;
    } catch (error) {
      logger.error(`Error getting or creating session for user ${userId}: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  async endSession(sessionId) {
    try {
      logger.info(`Ending session ${sessionId}`);
      const { session: ended, changed } = await this.sessionStore.endSession(sessionId);
      if (!changed) {
        logger.info(`Session ${sessionId} is already inactive, no update needed`);
        return ended;
      }
      // Post-update verification by RE-READ, as before: a write the database
      // reports as successful but that left the session active (lost write,
      // concurrent reactivation) must not pass silently.
      try {
        const verified = await this.sessionStore.findSession(sessionId);
        if (verified && verified.active) logger.warn(`Session ${sessionId} is still active after update`);
        else logger.info(`Session ended successfully: ${sessionId}`);
      } catch {
        // getSession already logged the failure; ending the session stands.
      }
      return ended;
    } catch (error) {
      logger.error(`Error ending session ${sessionId}: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  async keepSessionAlive(sessionId) {
    try {
      logger.info(`Keeping session ${sessionId} alive`);

      const updatedSession = await this.sessions.update(
        sessionId,
        {
          lastActiveTime: new Date().toISOString()
        },
        { returnNew: true }
      );

      logger.info(`Session kept alive successfully: ${sessionId}`);
      return updatedSession.new;
    } catch (error) {
      logger.error(`Error keeping session ${sessionId} alive: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  async getUserSessions(userId, { legacyKey = null, activeOnly = false } = {}) {
    try {
      logger.info(`Fetching sessions for user ${userId}${activeOnly ? ' (active only)' : ''}`);
      const sessions = await this.sessionStore.findUserSessions(userId, { legacyKey, activeOnly });
      logger.info(`User sessions retrieved successfully: ${sessions.length} sessions for user ${userId}`);
      return sessions;
    } catch (error) {
      logger.error(`Error getting sessions for user ${userId}: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  async getSession(sessionId) {
    try {
      logger.info(`Fetching session ${sessionId}`);

      const session = await this.sessions.document(sessionId);
      logger.info(`Session retrieved successfully: ${sessionId}`);
      return session;
    } catch (error) {
      logger.error(`Error getting session ${sessionId}: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  async cleanupExpiredSessions() {
    try {
      logger.info('Starting cleanup of expired sessions');

      const expirationTime = new Date(Date.now() - this.sessionExpirationTime).toISOString();

      const expiredSessions = await this.sessionStore.findExpiredSessions(expirationTime, 100);

      let endedCount = 0;
      let edgesRemoved = 0;
      for (const session of expiredSessions) {
        // Remove orphaned edges before ending session
        edgesRemoved += await this._removeSessionEdges(session._id);
        await this.endSession(session._key);
        endedCount++;
      }

      logger.info(
        `Expired sessions cleanup completed: ${expiredSessions.length} found, ${endedCount} ended, ${edgesRemoved} edges removed`
      );
      return {
        expiredSessionsFound: expiredSessions.length,
        sessionsEnded: endedCount,
        edgesRemoved
      };
    } catch (error) {
      logger.error(`Error cleaning up expired sessions: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  async _removeSessionEdges(sessionId) {
    let removed = 0;
    try {
      removed += await this.sessionStore.removeUserSessionLinks(sessionId);
    } catch (error) {
      logger.warn(`Failed to clean userSessions edges for ${sessionId}: ${error.message}`);
    }
    try {
      removed += await this.sessionStore.removeSessionQueryLinks(sessionId);
    } catch (error) {
      logger.warn(`Failed to clean sessionQueries edges for ${sessionId}: ${error.message}`);
    }
    return removed;
  }
<<<<<<< HEAD
=======

  async getSessionStats(startDate, endDate) {
    try {
      logger.info(`Fetching session statistics from ${startDate} to ${endDate}`);

      const stats = await this.sessionStore.sessionStatistics(startDate, endDate);
      logger.info(`Session statistics retrieved successfully: ${JSON.stringify(stats)}`);
      return stats;
    } catch (error) {
      logger.error(`Error getting session statistics: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }
>>>>>>> origin/main
}

// Singleton instance
const instance = new SessionService();
module.exports = instance;
