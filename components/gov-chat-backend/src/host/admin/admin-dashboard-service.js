const { logger, dbService, parsePositiveInt, formatSize } = require('../../../shared-lib');
const os = require('os');
const fs = require('fs').promises;
const path = require('path');
const { assertPort } = require('../../domain/port-check');

const USER_DIRECTORY_METHODS = ['countUsers', 'countNewUsersInLastMonth', 'listRecentlyUpdatedUsers', 'searchUsers'];

<<<<<<< HEAD
// The connector shape list, ONE home: the constructor (deps optional) and
// setConnectors (the injection point, all required) walk the same pairs, so
// the two paths cannot drift.
const CONNECTOR_ASSERTS = [
  ['collectionUsage', 'collection-usage', ['summarizeCollectionUsage']],
  ['activeUsers', 'active-users', ['countUniqueActiveUsers', 'countActiveUsersInLastDay']],
  ['userDirectory', 'user-directory', USER_DIRECTORY_METHODS],
  ['analyticsStore', 'analytics-store', ['findMonthlyRecord', 'saveRecord', 'averageResponseTime']],
  ['logReader', 'log-reader', ['getClient']]
];

=======
>>>>>>> origin/main
// #1151: ONE fleet list for every VL service.name filter — verified against
// docker-compose.yaml’s service BLOCK names (what the fluentd label forwards
// when no OTel SDK sets service.name, ENABLE_OBSERVABILITY=0) plus the
// SDK-side names (genieai-*). Prefix wildcards ONLY where the block names
// carry the prefix (chatqna-xeon-*, dataprep-arango-*, vllm-*); bare block
// names otherwise (embedding and textgen are exact — “embedding-*” matches
// nothing). One-shots (*-init, *-config, certbot) deliberately excluded.
const VL_FLEET_SERVICES =
  'backend OR document-repository OR genieai-* OR reranker OR chatqna-* OR dataprep-* OR retriever-* OR frontend OR okf-server OR pii-service OR ragas-service OR clamav OR arango-vector-db OR redis-cache OR embedding OR textgen OR tei OR tei_reranker OR vllm-* OR translation OR guardrail OR keycloak OR kong OR postgres OR nginx OR otel-collector OR victoriametrics OR victorialogs OR victoriatraces OR tempo-proxy OR grafana';

class AdminDashboardService {
  constructor({
    collectionUsage = null,
    activeUsers = null,
    userDirectory = null,
    analyticsStore = null,
    logReader = null
  } = {}) {
    this.db = null;
    this.initialized = false;
    // The connectors are injected by the composition root (main.js):
    // setConnectors at boot, or the constructor's deps. Shape-checked at
    // the injection point.
    this.collectionUsage = collectionUsage;
    this.activeUsers = activeUsers;
    this.userDirectory = userDirectory;
    this.analyticsStore = analyticsStore;
    this.logReader = logReader;
<<<<<<< HEAD
    for (const [key, port, methods] of CONNECTOR_ASSERTS) {
      if (this[key]) assertPort(this[key], port, methods);
    }
=======
    if (this.collectionUsage) assertPort(this.collectionUsage, 'collection-usage', ['summarizeCollectionUsage']);
    if (this.activeUsers)
      assertPort(this.activeUsers, 'active-users', ['countUniqueActiveUsers', 'countActiveUsersInLastDay']);
    if (this.userDirectory) assertPort(this.userDirectory, 'user-directory', USER_DIRECTORY_METHODS);
    if (this.analyticsStore)
      assertPort(this.analyticsStore, 'analytics-store', ['findMonthlyRecord', 'saveRecord', 'averageResponseTime']);
    if (this.logReader) assertPort(this.logReader, 'log-reader', ['getClient']);
>>>>>>> origin/main
    this.resourceUsageMonitor = new ResourceUsageMonitor();
    this.logsService = null;
    this.securityScanService = null;
  }

  /**
   * Inject the arangodb/victorialogs connectors (the composition root does this).
   * @param {Object} deps
   */
  setConnectors({ collectionUsage, activeUsers, userDirectory, analyticsStore, logReader }) {
<<<<<<< HEAD
    const deps = { collectionUsage, activeUsers, userDirectory, analyticsStore, logReader };
    for (const [key, port, methods] of CONNECTOR_ASSERTS) {
      assertPort(deps[key], port, methods);
    }
=======
    assertPort(collectionUsage, 'collection-usage', ['summarizeCollectionUsage']);
    assertPort(activeUsers, 'active-users', ['countUniqueActiveUsers', 'countActiveUsersInLastDay']);
    assertPort(userDirectory, 'user-directory', USER_DIRECTORY_METHODS);
    assertPort(analyticsStore, 'analytics-store', ['findMonthlyRecord', 'saveRecord', 'averageResponseTime']);
    assertPort(logReader, 'log-reader', ['getClient']);
>>>>>>> origin/main
    this.collectionUsage = collectionUsage;
    this.activeUsers = activeUsers;
    this.userDirectory = userDirectory;
    this.analyticsStore = analyticsStore;
    this.logReader = logReader;
  }

  setLogsService(logsService) {
    this.logsService = logsService;
    logger.debug('LogsService set in AdminDashboardService');
  }

  setSecurityScanService(securityScanService) {
    this.securityScanService = securityScanService;
    logger.debug('SecurityScanService set in AdminDashboardService');
  }

  async init() {
    if (this.initialized) {
      logger.debug('AdminDashboardService already initialized, skipping');
      return;
    }
    try {
      this.db = await dbService.getConnection('default');

      this.initialized = true;
      logger.info('AdminDashboardService database initialized');
    } catch (error) {
      logger.error(`Error initializing AdminDashboardService: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  /**
   * Manually refresh resource usage
   * @returns {Promise<Object>} Current resource usage
   */
  async refreshResourceUsage() {
    return await this.resourceUsageMonitor.getResourceUsage();
  }

  /**
   * Get system health statistics
   * @returns {Promise<Object>} System health metrics
   */
  async getSystemHealth() {
    if (!this.db) {
      throw new Error('Database not initialized. Call init() first.');
    }
    logger.info('Getting system health metrics');

    try {
      let activeUsersValue = 0;
      // `null` means "not computable" — VictoriaLogs was unreachable or
      // answered a body the adapter could not read. It is deliberately
      // NOT 0: a zero error rate is a real, meaningful reading, and
      // flattening "we don't know" into it renders a green tile for a day
      // nobody measured. The admin panel shows a dash for null.
      let errorRate = null;
      let systemUptime = 0;
      // A trend is a comparison between two measurements. When either
      // side is missing there is nothing to compare, and the honest
      // answer is `null` — the admin panel then renders no trend at all.
      // Coercing that to 0 told the operator "unchanged" about a period
      // nobody measured, which is the same class of lie as reporting an
      // uncomputable error rate as 0.00%.
      let uptimeTrend = null;
      let activeUsersTrend = null;
      let responseTimeTrend = null;
      let errorRateTrend = null;

      const now = new Date();
      const oneDayAgo = new Date(now);
      oneDayAgo.setDate(now.getDate() - 1);
      const oneMonthAgo = new Date(now);
      oneMonthAgo.setDate(now.getDate() - 30);
      const twoMonthsAgo = new Date(now);
      twoMonthsAgo.setDate(now.getDate() - 60);
      const startDate = oneDayAgo.toISOString();
      const oneMonthAgoDate = oneMonthAgo.toISOString();
      const twoMonthsAgoDate = twoMonthsAgo.toISOString();
      logger.debug(
        `Date ranges: now=${now.toISOString()}, oneDayAgo=${startDate}, oneMonthAgo=${oneMonthAgoDate}, twoMonthsAgo=${twoMonthsAgoDate}`
      );

      const totalTimeSeconds = 30 * 24 * 60 * 60;
      const currentUptimeSeconds = os.uptime();
      let totalDowntimeSeconds = 0;
      if (currentUptimeSeconds < totalTimeSeconds) {
        const downtimePerRebootSeconds = 5 * 60;
        totalDowntimeSeconds = downtimePerRebootSeconds;
        logger.debug(
          `System rebooted ${currentUptimeSeconds} seconds ago; assuming ${downtimePerRebootSeconds} seconds of downtime`
        );
      } else {
        logger.debug('System has been up for more than 30 days; assuming no downtime in the last 30 days');
      }

      systemUptime = (((totalTimeSeconds - totalDowntimeSeconds) / totalTimeSeconds) * 100).toFixed(2);
      logger.debug(
        `System Uptime Calculation: totalTimeSeconds=${totalTimeSeconds}, currentUptimeSeconds=${currentUptimeSeconds}, totalDowntimeSeconds=${totalDowntimeSeconds}, systemUptime=${systemUptime}%`
      );

      // Route the error-rate window through `_yesterdayRange()` so the
      // error-rate tile, both debugYesterdayLogs paths and the log list
      // resolve "yesterday" through the same LOCAL calendar day. The
      // previous inline UTC-day window sat two hours off the list on a
      // UTC+2 host, and six hours in El Salvador.
      const { start: yesterdayStartIso, end: yesterdayEndIso } = this._yesterdayRange();
      logger.debug(`Error Rate window: start=${yesterdayStartIso}, end=${yesterdayEndIso}`);
      // The error-rate read is its own async unit so it can join the parallel
      // batch below while keeping its fail-soft contract: a VictoriaLogs
      // outage leaves errorRate null (the admin panel shows a dash) and never
      // 503s the whole /api/admin/system-health payload.
      const readErrorRate = async () => {
        try {
          const counts = await (
            await this._getVlClient()
          ).hits({
            // ONE fleet list (#1151): every VL service.name filter shares
            // VL_FLEET_SERVICES, so this tile and the log reader agree.
            q: `service.name:(${VL_FLEET_SERVICES})`,
            field: 'severity_text',
            start: yesterdayStartIso,
            end: yesterdayEndIso
          });
          const totalLogs = Object.values(counts).reduce((a, b) => a + b, 0);
          const errorLogs = (counts.ERROR || counts.error || counts.FATAL || counts.fatal || 0) >>> 0;
          const rate = totalLogs > 0 ? Number(((errorLogs / totalLogs) * 100).toFixed(2)) : 0;
          logger.debug(
            `Error Rate Calculation (VL): totalLogs=${totalLogs}, errorLogs=${errorLogs}, errorRate=${rate}%`
          );
          return rate;
        } catch (vlErr) {
          // errorRate stays null. The caller still gets a well-formed
          // response - this tile is one derived metric and must not 503 the
          // whole /api/admin/system-health payload - but the value is
          // reported as unavailable rather than as a clean 0.00%. The warn
          // line is the operator's signal; the null is what the operator's
          // screen shows.
          logger.warn(`Error-rate metric unavailable from VictoriaLogs: ${vlErr.message}`);
          return null;
        }
      };

      // The AQL and the collection name belong to the analytics-store
      // connector; the window and the trend policy stay here.
      // The previous CALENDAR month: the record's identity is its month's
      // start, so a rolling 30-day window can miss it after a short month.
      const thisMonthStartIso = this._periodStart(now, 'monthly');
      const prevMonthStart = new Date(thisMonthStartIso);
      prevMonthStart.setUTCMonth(prevMonthStart.getUTCMonth() - 1);

      // Independent reads, one round-trip: the VL error rate, current and
      // previous MAU, the previous-month snapshot, both response-time windows
      // and the resource usage. The two analytics writes stay AFTER, in the
      // block that consumes these results.
      logger.debug('Fetching system health reads in parallel');
      const [
        errorRateValue,
        mauValue,
        lastMonthAnalytics,
        previousMau,
        queriesStats,
        lastMonthQueriesStats,
        resourceUsage
      ] = await Promise.all([
        readErrorRate(),
        this.activeUsers.countUniqueActiveUsers(oneMonthAgoDate),
        this.analyticsStore.findMonthlyRecord(prevMonthStart.toISOString(), thisMonthStartIso),
        this.activeUsers.countUniqueActiveUsers(twoMonthsAgoDate, oneMonthAgoDate),
        this.analyticsStore.averageResponseTime(startDate),
        this.analyticsStore.averageResponseTime(twoMonthsAgoDate, oneMonthAgoDate),
        this.resourceUsageMonitor.getResourceUsage()
      ]);

      errorRate = errorRateValue;
      activeUsersValue = mauValue;
      logger.debug(`Unique Monthly Active Users (MAUs): ${activeUsersValue}`);
      logger.debug(`Last month's analytics data: ${JSON.stringify(lastMonthAnalytics)}`);
      logger.debug(`Previous MAUs (from ${twoMonthsAgoDate} to ${oneMonthAgoDate}): ${previousMau}`);
      logger.debug(`Queries stats (in milliseconds): avgTime=${queriesStats.avgTime}, count=${queriesStats.count}`);
      logger.debug(`Resource Usage: ${JSON.stringify(resourceUsage)}`);

      // Numeric projection of the tile value, ONCE, after the VL read
      // has had its say. Everything downstream (analytics writes, the
      // month-over-month trend, the response payload) reads this rather
      // than re-running parseFloat on a value that may be null —
      // `parseFloat(null)` is NaN, and a NaN persisted into the
      // analytics collection poisons every later read of it.
      const errorRateNumber = errorRate === null ? null : Number(errorRate);

      uptimeTrend = lastMonthAnalytics ? (parseFloat(systemUptime) - lastMonthAnalytics.uptime).toFixed(2) : null;
      logger.debug(
        `Uptime Trend Calculation: currentUptime=${systemUptime}, lastMonthUptime=${lastMonthAnalytics?.uptime || 0}, uptimeTrend=${uptimeTrend}%`
      );

      logger.debug('Storing current uptime in analytics collection');
      await this.storeAnalyticsData({
        period: 'monthly',
        startDate: thisMonthStartIso,
        uptime: parseFloat(systemUptime),
        uniqueUsers: activeUsersValue,
        // A day we could not measure is stored as null, not as 0 —
        // otherwise the next read cannot tell it from a clean day.
        errorRate: errorRateNumber
      });

      // A zero baseline is a measurement: the percent change is undefined
      // there, so it is reported as no trend. (The connector collapses an
      // absent measurement to 0, so the two zeros stay indistinguishable
      // here -- the explicit test documents the intent, not an observable.)
      activeUsersTrend =
        previousMau != null && previousMau !== 0
          ? (((activeUsersValue - previousMau) / previousMau) * 100).toFixed(2)
          : null;
      logger.debug(
        `MAUs Trend Calculation: currentMAUs=${activeUsersValue}, previousMAUs=${previousMau}, activeUsersTrend=${activeUsersTrend}%`
      );

      // Both windows are read in the SAME stored unit (milliseconds).
      const lastMonthAvgTime = lastMonthQueriesStats.avgTime;
      responseTimeTrend =
        lastMonthAvgTime != null && lastMonthAvgTime !== 0
          ? (((queriesStats.avgTime - lastMonthAvgTime) / lastMonthAvgTime) * 100).toFixed(2)
          : null;
      logger.debug(
        `Response Time Trend Calculation: currentAvgTime=${queriesStats.avgTime}, lastMonthAvgTime=${lastMonthAvgTime}, responseTimeTrend=${responseTimeTrend}%`
      );

      // Same record as the uptime trend above: the monthly snapshot is the
      // latest record of the window, so its errorRate is the one the old
      // separate query returned. The window holds one record, not two reads.
      const lastMonthErrorRate = lastMonthAnalytics?.errorRate ?? null;
      logger.debug(`Last month's error rate: ${lastMonthErrorRate}`);

      errorRateTrend =
        lastMonthErrorRate !== null && errorRateNumber !== null
          ? (errorRateNumber - lastMonthErrorRate).toFixed(2)
          : null;
      logger.debug(
        `Error Rate Trend Calculation: currentErrorRate=${errorRate}, lastMonthErrorRate=${lastMonthErrorRate}, errorRateTrend=${errorRateTrend}%`
      );

      logger.debug('Updating analytics with error rate');
      await this.storeAnalyticsData({
        period: 'daily',
        startDate: this._periodStart(now, 'daily'),
        uptime: parseFloat(systemUptime),
        uniqueUsers: activeUsersValue,
        // A day we could not measure is stored as null, not as 0 —
        // otherwise the next read cannot tell it from a clean day.
        errorRate: errorRateNumber
      });

      logger.debug('Determining health status of services');
      const healthServices = [
        { id: 'apiServices', name: 'API Services', status: resourceUsage.cpu < 80 ? 'good' : 'warning' },
        { id: 'database', name: 'Database', status: 'good' },
        { id: 'cache', name: 'Cache', status: 'good' },
        { id: 'storage', name: 'Storage', status: resourceUsage.storage < 90 ? 'good' : 'warning' },
        { id: 'messageQueue', name: 'Message Queue', status: 'good' },
        { id: 'externalApi', name: 'External API', status: 'good' }
      ];
      logger.debug(`Health Services: ${JSON.stringify(healthServices)}`);

      const response = {
        metrics: {
          systemUptime: parseFloat(systemUptime),
          avgResponseTime: Math.round(queriesStats.avgTime),
          errorRate: errorRateNumber,
          monthlyActiveUsers: activeUsersValue
        },
        trends: {
          // `parseFloat(null)` is NaN, which would reach the panel as the
          // string "NaN". These are nullable by design — see the
          // declaration above — so they pass through as null.
          uptime: uptimeTrend === null ? null : Number(uptimeTrend),
          responseTime: responseTimeTrend === null ? null : Number(responseTimeTrend),
          errorRate: errorRateTrend === null ? null : Number(errorRateTrend),
          activeUsers: activeUsersTrend === null ? null : Number(activeUsersTrend)
        },
        resourceUsage,
        healthServices
      };
      logger.debug(`Final response: ${JSON.stringify(response)}`);

      return response;
    } catch (error) {
      logger.error(`Error in getSystemHealth: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  /**
   * The UTC boundary of the period a snapshot belongs to: the identity of a
   * record is (period, boundary), so a poll within the same period updates
   * the same row instead of adding one every 30 seconds. UTC on purpose (a
   * key must not depend on the host's timezone); legacy rows from before the
   * boundary identity stay as history and are never matched again.
   * @param {Date} when
   * @param {string} period
   * @returns {string} an ISO timestamp
   */
  _periodStart(when, period) {
    if (period !== 'monthly' && period !== 'daily') {
      // A new period needs its boundary decided, not silently a day.
      throw new Error(`Unknown analytics period: ${period}`);
    }
    const d = new Date(when);
    d.setUTCHours(0, 0, 0, 0);
    if (period === 'monthly') d.setUTCDate(1);
    return d.toISOString();
  }

  /**
   * Store analytics data in the database
   * @param {Object} data - Analytics data to store
   */
  async storeAnalyticsData(data) {
    if (!this.db) {
      throw new Error('Database not initialized. Call init() first.');
    }
    try {
      logger.debug(`Storing analytics data: ${JSON.stringify(data)}`);
      // The upsert (identity lookup, then update or insert) is the
      // analytics-store connector's AQL; the service keeps the logging.
      const { updated, key } = await this.analyticsStore.saveRecord(data);
      logger.debug(updated ? `Analytics record updated (key ${key})` : 'Analytics record inserted');
    } catch (error) {
      logger.error(`Error storing analytics data: ${error.message}`);
    }
  }

  /**
   * Get database statistics
   * @returns {Promise<Object>} Database statistics
   */
  async getDatabaseStats() {
    if (!this.db) {
      throw new Error('Database not initialized. Call init() first.');
    }
    logger.info('Getting database statistics');

    try {
      logger.debug('Fetching collection statistics');
      // The arangojs collection API and the driver-shape decode of figures()
      // belong to the collection-usage connector; a collection whose figures
      // are garbage rejects there, naming the collection (issue #1761 — the
      // old flat read summed undefineds into a "NaN GB" database size).
      const usage = await this.collectionUsage.summarizeCollectionUsage();
      const collectionStats = usage.map((collection) => {
        logger.debug(`Collection ${collection.name}: count=${collection.count}, size=${collection.size}`);
        return {
          name: collection.name,
          count: collection.count,
          size: collection.size,
          sizeFormatted: formatSize(collection.size)
        };
      });

      // No total tripwire needed: the connector validated every collection,
      // so the sum of finite non-negatives is one too.
      const totalSize = collectionStats.reduce((sum, coll) => sum + coll.size, 0);
      const formattedSize = formatSize(totalSize);
      logger.debug(`Total database size: ${totalSize} bytes, formatted: ${formattedSize}`);

      const response = {
        databaseSize: formattedSize,
        totalTables: collectionStats.length,
        collections: collectionStats
      };
      logger.debug(`Database stats response: ${JSON.stringify(response)}`);

      return response;
    } catch (error) {
      logger.error(`Error in getDatabaseStats: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  /**
   * Format time ago for display
   * @param {Date} date - Date to format
   * @returns {string} Formatted time ago string
   */
  formatTimeAgo(date) {
    const now = new Date();
    const diffMs = now - date;
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    let result;
    if (diffDays === 0) result = 'Today';
    else if (diffDays === 1) result = '1 day ago';
    else result = `${diffDays} days ago`;
    logger.debug(`Formatting time ago: date=${date}, diffDays=${diffDays}, result=${result}`);
    return result;
  }

  /**
   * Get user statistics
   * @returns {Promise<Object>} User statistics
   */
  async getUserStats() {
    if (!this.db) {
      throw new Error('Database not initialized. Call init() first.');
    }
    logger.info('Getting user statistics');

    try {
<<<<<<< HEAD
      // The five reads share no data dependency: one round-trip each, in
      // parallel, instead of five serialized ones (the same idiom the
      // collection-usage and analytics adapters use).
      const [userCount, activeUsers, monthlyActiveUsers, newUsers, users] = await Promise.all([
        // Total user count.
        this.userDirectory.countUsers(),
        // #146 - "currently active" means a session STARTED today; the count
        // never grows on abandoned sessions (the active-users port owns the AQL).
        this.activeUsers.countActiveUsersInLastDay(),
        // #146 - the Users-Tab tile is labelled MAU: give it the SAME 30-day
        // distinct-user contract the system-health MAU tile uses, instead of
        // letting a daily number wear a monthly label.
        this.activeUsers.countUniqueActiveUsers(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()),
        // New users in the last month.
        this.userDirectory.countNewUsersInLastMonth(),
        // Sample user list (top 10).
        this.userDirectory.listRecentlyUpdatedUsers(10)
      ]);
      logger.debug(
        `User stats: total=${userCount} activeToday=${activeUsers} mau=${monthlyActiveUsers} new=${newUsers}`
      );
=======
      logger.debug('Fetching total user count');
      const userCount = await this.userDirectory.countUsers();
      logger.debug(`Total users: ${userCount}`);

      // #146 - "currently active" means a session STARTED today; the count
      // never grows on abandoned sessions (the active-users port owns the AQL).
      logger.debug('Fetching currently active users (sessions started in the last day)');
      const activeUsers = await this.activeUsers.countActiveUsersInLastDay();
      logger.debug(`Currently active users: ${activeUsers}`);

      // #146 - the Users-Tab tile is labelled MAU: give it the SAME 30-day
      // distinct-user contract the system-health MAU tile uses, instead of
      // letting a daily number wear a monthly label.
      logger.debug('Fetching unique monthly active users (last 30 days)');
      const monthlyActiveUsers = await this.activeUsers.countUniqueActiveUsers(
        new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
      );
      logger.debug(`Unique Monthly Active Users (MAUs): ${monthlyActiveUsers}`);

      logger.debug('Fetching new users in the last month');
      const newUsers = await this.userDirectory.countNewUsersInLastMonth();
      logger.debug(`New users: ${newUsers}`);

      logger.debug('Fetching sample user list (top 10)');
      const users = await this.userDirectory.listRecentlyUpdatedUsers(10);
>>>>>>> origin/main

      const response = {
        totalUsers: userCount,
        activeUsers,
        monthlyActiveUsers,
        newUsers,
        users
      };

      return response;
    } catch (error) {
      logger.error(`Error in getUserStats: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  /**
   * Get system logs
   * @param {Object} options - Log options
   * @param {number} options.limit - Maximum number of logs to return
   * @param {string} options.level - Log level filter
   * @param {string} options.service - Service name filter
   * @param {string} options.dateRange - Date range (today, yesterday, week, month, custom)
   * @param {string} options.startDate - Start date for custom range
   * @param {string} options.endDate - End date for custom range
   * @returns {Promise<Object>} Log data
   */
  async getLogs(options = {}) {
    const { limit = 100, offset = 0, level, service, dateRange = 'today', startDate, endDate, q } = options;
    logger.info(`Getting system logs with options: ${JSON.stringify(options)}`);
    if (!this.logsService || typeof this.logsService.getLogsInRange !== 'function') {
      throw new Error('LogsService is not configured');
    }
    try {
      const envelope = await this.logsService.getLogsInRange({
        dateRange,
        startDate,
        endDate,
        level,
        service,
        limit,
        offset,
        q
      });
      logger.debug(`Logs response: ${JSON.stringify(envelope)}`);
      return envelope;
    } catch (error) {
      logger.error(`Error in getLogs: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  /**
   * Get logs summary by type and service
   * @param {Object} options - Summary options
   * @param {string} options.date - Date to summarize (YYYY-MM-DD)
   * @param {string} options.level - Log level filter
   * @returns {Promise<Object>} Summary data
   */
  async getLogsSummary(options = {}) {
    return this.logsService.getLogsSummary(options);
  }

  /**
   * Debug logs for yesterday to diagnose issues
   * @returns {Promise<Object>} Debug log data
   */
  async debugYesterdayLogs() {
    logger.info('Getting debug logs for yesterday');

    const { start, end } = this._yesterdayRange();
    logger.debug(`Querying VL debug+error logs: start=${start}, end=${end}`);

    let results;
    try {
      results = await (
        await this._getVlClient()
      ).query({
        q: `severity_text:(DEBUG OR ERROR) service.name:(${VL_FLEET_SERVICES})`,
        start,
        end,
        limit: 1000
      });
    } catch (vlErr) {
      // VL outage → typed `VlUnavailableError` (503, body `{error:
      // 'vl_unreachable'}`). Validation / programmer errors propagate
      // unchanged so the route layer keeps its existing 400 / 500
      // semantics. The admin UI renders the degraded banner on the 503
      // envelope, not on a custom envelope field.
      const { LogsService } = require('./logs-service');
      LogsService._vlOrThrow(vlErr);
    }

    // Rows arrive from `VictoriaLogsAdapter._normalizeRow()`, whose shape is
    // `{timestamp, message, stream, fields, date, time, level, service}`.
    // `_time` is a RESERVED field stripped during normalisation, and `time`
    // is the bare `HH:MM:SS` slice of the ISO string — feeding either to
    // `new Date()` yields an Invalid Date and `toISOString()` throws a
    // RangeError that is not a VL error, so it escapes `_vlOrThrow` and
    // surfaces as a bare 500. Everything the raw wire shape carried outside
    // the three reserved keys lives under `fields`.
    const logs = (Array.isArray(results) ? results : []).map((entry) => {
      const fields = entry.fields || {};
      const ts = entry.timestamp || null;
      const tsDate = ts ? new Date(ts) : new Date();
      return {
        date: tsDate.toISOString().split('T')[0],
        time: tsDate.toLocaleTimeString(),
        level: String(entry.level || fields.severity_text || '').toUpperCase(),
        service: entry.service || fields['service.name'] || 'unknown',
        message: entry.message || ''
      };
    });

    // VL returns newest-first and caps at `limit` — a full page means the day
    // very likely holds more rows than this answer shows. Say so, or a wall of
    // morning DEBUG chatter reads as a complete quiet day (#1151).
    const response = { logs, total: logs.length, truncated: logs.length >= 1000 };
    logger.debug(`Debug logs response: ${JSON.stringify(response)}`);
    return response;
  }

  /**
   * Delegates to the log-reader adapter, which owns the MELT client and its
   * single-flight construction (src/adapters/victorialogs/log-reader.js).
   */
  _getVlClient() {
    return this.logReader.getClient();
  }

  /**
   * Yesterday window as ISO strings, delegated to the LogsService
   * singleton so the error-rate tile, both `debugYesterdayLogs` paths and
   * the log list all resolve `yesterday` through ONE definition.
   *
   * That definition is the LOCAL calendar day (midnight → 23:59:59.999
   * local), which is the meaningful one for an operator: "yesterday" on a
   * UTC+2 host is their yesterday. This method previously computed a UTC
   * calendar day inline, so the error-rate tile counted a window offset by
   * the host's UTC offset from the rows the list beside it showed —
   * 2 h in Paris, 6 h in El Salvador. Production containers run UTC so
   * neither matched there; every local dev host east of Greenwich did.
   *
   * @returns {{start: string, end: string}} ISO strings
   */
  _yesterdayRange() {
    const { _defaultStartIso, _defaultEndIso } = require('./logs-service');
    return {
      start: _defaultStartIso('yesterday'),
      end: _defaultEndIso('yesterday')
    };
  }

  /**
   * Backup database
   * @returns {Promise<Object>} Backup result
   */
  async backupDatabase() {
    let backupFile = null;
    let backupCompleted = false;
    if (!this.db) {
      throw new Error('Database not initialized. Call init() first.');
    }
    logger.info('Backing up database');

    try {
      logger.debug('Starting database backup');
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupDir = process.env.BACKUP_DIR || path.join(__dirname, '../backups');
      await fs.mkdir(backupDir, { recursive: true });

      // Streamed per-document (issue #1762): the old export accumulated the
      // ENTIRE database into one object and stringified it whole — the same
      // V8 string-cap failure the sibling /database/backup 500'd on. Same
      // bounded-write contract: per-document stringify, drain backpressure,
      // stream errors fail the backup instead of hanging or crashing.
      const fsStandard = require('fs');
      backupFile = path.join(backupDir, `backup-${timestamp}.json`);
      const writeStream = fsStandard.createWriteStream(backupFile);
      let streamFailure = null;
      writeStream.on('error', (err) => {
        streamFailure = err;
      });
      const writeBounded = (chunk) => {
        if (streamFailure) return Promise.reject(streamFailure);
        return new Promise((resolve, reject) => {
          if (writeStream.write(chunk)) return resolve();
          const onDrain = () => {
            writeStream.off('error', onFail);
            resolve();
          };
          const onFail = (e) => {
            writeStream.off('drain', onDrain);
            reject(e);
          };
          writeStream.once('drain', onDrain);
          writeStream.once('error', onFail);
        });
      };

      // Export all collections using arangojs API (no shell commands needed)
      const collections = await this.db.collections();
      await writeBounded('{');
      const exportedCollections = [];
      let totalDocuments = 0;
      let collectionCount = 0;

      for (const collection of collections) {
        const cursor = await collection.all();
        await writeBounded(`${collectionCount === 0 ? '' : ',\n'}  "${collection.name}": [`);
        let docCount = 0;
        for await (const doc of cursor) {
          await writeBounded(`${docCount === 0 ? '' : ','}${JSON.stringify(doc)}`);
          docCount++;
          totalDocuments++;
        }
        await writeBounded(']');
        collectionCount++;
        exportedCollections.push(collection.name);
        logger.debug(`Exported ${docCount} documents from ${collection.name}`);
      }

      await writeBounded('\n}');
      writeStream.end();
      await new Promise((resolve, reject) => {
        writeStream.on('finish', resolve);
        writeStream.on('error', reject);
      });
      backupCompleted = true;

      logger.debug(`Backup completed: ${totalDocuments} documents across ${collectionCount} collections`);

      const response = {
        status: 'success',
        message: 'Database backup completed successfully',
        backupFile,
        collections: exportedCollections,
        documentCount: totalDocuments
      };
      logger.debug(`Backup response: ${JSON.stringify(response)}`);

      return response;
    } catch (error) {
      logger.error(`Error in backupDatabase: ${error.message}`, { stack: error.stack });
      // A mid-backup failure leaves a partial file on disk — remove it.
      // A failure AFTER the stream finished never destroys the backup.
      if (backupFile && !backupCompleted) {
        try {
          await fs.unlink(backupFile);
          logger.info(`Removed partial backup file: ${backupFile}`);
        } catch (cleanupError) {
          logger.warn(`Could not remove partial backup file: ${cleanupError.message}`);
        }
      }
      throw error;
    }
  }

  /**
   * Optimize database
   * @returns {Promise<Object>} Optimization result
   */
  async optimizeDatabase() {
    if (!this.db) {
      throw new Error('Database not initialized. Call init() first.');
    }
    logger.info('Optimizing database');

    try {
      logger.debug('Starting database optimization');
      const collections = await this.db.collections();
      for (const collection of collections) {
        logger.debug(`Optimizing collection: ${collection.name}`);
        // Simulate optimization (actual implementation depends on ArangoDB setup)
        await collection.figures();
      }

      const timestamp = new Date().toISOString();
      await this.storeAnalyticsData({
        event: 'optimize',
        timestamp
      });

      const response = {
        status: 'success',
        message: 'Database optimized successfully',
        timestamp
      };
      logger.debug(`Optimize response: ${JSON.stringify(response)}`);

      return response;
    } catch (error) {
      logger.error(`Error in optimizeDatabase: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  /**
   * Get security metrics
   * @returns {Promise<Object>} Security metrics
   */
  async getSecurityMetrics() {
    try {
      logger.info('Fetching security metrics');
      if (!this.securityScanService) {
        throw new Error('SecurityScanService not initialized in AdminDashboardService');
      }
      const vulnerabilities = await this.securityScanService.checkLogsForIssues(this.logsService);
      logger.debug(`Security metrics response: ${JSON.stringify(vulnerabilities, null, 2)}`);
      return {
        lastScan: new Date().toISOString(),
        vulnerabilities: {
          critical: vulnerabilities.critical.length,
          medium: vulnerabilities.medium.length,
          low: vulnerabilities.low.length,
          details: [...vulnerabilities.critical, ...vulnerabilities.medium, ...vulnerabilities.low]
        },
        vulnerabilityDetails: vulnerabilities,
        failedLoginDetails: vulnerabilities.low.filter((v) => v.type === 'failed_login'),
        suspiciousDetails: vulnerabilities.critical
      };
    } catch (error) {
      logger.error(`Error fetching security metrics: ${error.message}`, { stack: error.stack });
      return {
        lastScan: 'Never',
        vulnerabilities: { critical: 0, medium: 0, low: 0, details: [] },
        vulnerabilityDetails: { critical: [], medium: [], low: [] },
        failedLoginDetails: [],
        suspiciousDetails: []
      };
    }
  }

  /**
   * Run system diagnostics
   * @returns {Promise<Object>} Diagnostics results
   */
  async runDiagnostics() {
    logger.info('Running system diagnostics');

    try {
      logger.debug('Collecting system information');
      const systemInfo = {
        os: {
          type: os.type(),
          platform: os.platform(),
          release: os.release(),
          uptime: os.uptime()
        },
        memory: {
          total: os.totalmem(),
          free: os.freemem(),
          usage: Math.round((1 - os.freemem() / os.totalmem()) * 100)
        },
        cpu: {
          model: os.cpus()[0].model,
          cores: os.cpus().length,
          loadAvg: os.loadavg()
        },
        process: {
          pid: process.pid,
          uptime: process.uptime(),
          memory: process.memoryUsage()
        }
      };
      logger.debug(`System info: ${JSON.stringify(systemInfo)}`);

      logger.debug('Checking disk space');
      let diskSpace;
      try {
        const stats = await fs.statfs('/');
        const totalGB = Math.round((stats.blocks * stats.bsize) / (1024 * 1024 * 1024));
        const freeGB = Math.round((stats.bavail * stats.bsize) / (1024 * 1024 * 1024));
        const usedPercent = Math.round(((stats.blocks - stats.bavail) / stats.blocks) * 100);
        diskSpace = `Filesystem /: ${totalGB}G total, ${freeGB}G available (${usedPercent}% used)`;
        logger.debug(`Disk space: ${diskSpace}`);
      } catch (error) {
        diskSpace = 'Unable to fetch disk space information';
        logger.error(`Error getting disk space: ${error.message}`);
      }

      logger.debug('Checking network connectivity');
      const networkChecks = [
        { service: 'API Services', status: 'good' },
        { service: 'Database', status: (await this.checkDatabaseHealth()) ? 'good' : 'error' },
        { service: 'Cache', status: 'good' },
        { service: 'External API', status: 'good' }
      ];
      logger.debug(`Network checks: ${JSON.stringify(networkChecks)}`);

      const response = {
        systemInfo,
        diskSpace,
        networkChecks
      };
      logger.debug(`Diagnostics response: ${JSON.stringify(response)}`);

      return response;
    } catch (error) {
      logger.error(`Error in runDiagnostics: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  /**
   * Check database health
   * @returns {Promise<boolean>} Database health status
   */
  async checkDatabaseHealth() {
    if (!this.db) {
      throw new Error('Database not initialized. Call init() first.');
    }
    try {
      logger.debug('Checking database health');
      await this.db.query('RETURN 1');
      logger.debug('Database health check passed');
      return true;
    } catch (error) {
      logger.error(`Database health check failed: ${error.message}`);
      return false;
    }
  }

  /**
   * Search users with filtering
   * @param {Object} options - Search options
   * @param {string} options.term - Search term
   * @param {string} options.field - Field to search (name, email, role, or all)
   * @param {number} options.limit - Maximum number of users to return
   * @param {number} options.offset - Offset for pagination
   * @returns {Promise<Object>} Search results
   */
  async searchUsers(options = {}) {
    if (!this.db) {
      throw new Error('Database not initialized. Call init() first.');
    }
    logger.info(`Searching users with options: ${JSON.stringify(options)}`);

    try {
      const { term = '', field = 'all', limit = 20, offset = 0 } = options;

      // Raw req.query strings reach this service verbatim (admin-routes
      // does no coercion); parseInt alone turns '' or 'abc' into NaN,
      // which serializes to a null LIMIT bind var Arango rejects.
      // parsePositiveInt keeps limit=0 meaningful (a caller asking for
      // zero rows) while defaulting garbage input to 20.
      const parsedLimit = parsePositiveInt(limit, 20, { min: 0, max: 1000 });
      const parsedOffset = parsePositiveInt(offset, 0, { min: 0 });

      // The AQL, the LIKE escaping and the field-specific filter belong to
      // the user-directory connector; LIMIT/OFFSET stay bind vars there.
      const { total: totalCount, users } = await this.userDirectory.searchUsers({
        field,
        term,
        limit: parsedLimit,
        offset: parsedOffset
      });

      logger.debug(`User search found ${totalCount} total matches, returning ${users.length} results`);

      return {
        users,
        total: totalCount,
        limit: parsedLimit,
        offset: parsedOffset
      };
    } catch (error) {
      logger.error(`Error in searchUsers: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }

  /**
   * Search logs with filtering
   * @param {Object} options - Search options
   * @param {string} options.term - Search term
   * @param {string} options.level - Log level filter
   * @param {string} options.service - Service name filter
   * @param {string} options.dateRange - Date range (today, yesterday, week, month, custom)
   * @param {string} options.startDate - Start date for custom range
   * @param {string} options.endDate - End date for custom range
   * @returns {Promise<Object>} Search results
   */
  async searchLogs(options = {}) {
    if (!this.logsService) {
      throw new Error('LogsService not initialized in AdminDashboardService');
    }
    logger.info(
      `AdminDashboardService.searchLogs calling LogsService.searchLogs with options: ${JSON.stringify(options)}`
    );

    try {
      // Call LogsService.searchLogs()
      const result = await this.logsService.searchLogs(options);
      logger.debug(`LogsService.searchLogs returned ${result.logs.length} logs`);
      return result;
    } catch (error) {
      logger.error(`Error in AdminDashboardService.searchLogs: ${error.message}`, { stack: error.stack });
      throw error;
    }
  }
}

class ResourceUsageMonitor {
  constructor() {
    this.cachedUsage = null;
    this.lastUpdated = null;
    this.cacheTimeout = 30000;
  }

  async getCpuUsage() {
    return Math.round((os.loadavg()[0] / os.cpus().length) * 100);
  }

  async getMemoryUsage() {
    return Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 100);
  }

  async getStorageUsage() {
    try {
      const stats = await fs.statfs('/');
      return Math.round(((stats.blocks - stats.bavail) / stats.blocks) * 100);
    } catch (error) {
      logger.error(`Error getting storage usage: ${error.message}`);
      return 50;
    }
  }

  async getNetworkUsage() {
    try {
      const data = await fs.readFile('/proc/net/dev', 'utf8');
      const lines = data.split('\n').slice(2);
      let totalBytes = 0;

      for (const line of lines) {
        if (line.trim()) {
          const parts = line.trim().split(/\s+/);
          const interfaceName = parts[0].replace(':', '');
          if (interfaceName !== 'lo') {
            totalBytes += parseInt(parts[1]) + parseInt(parts[9]);
          }
        }
      }
      return Math.min(Math.round((totalBytes / (1024 * 1024)) % 100), 100);
    } catch (error) {
      // /proc/net/dev unavailable (e.g., Kubernetes with restricted mounts)
      logger.debug(`Network stats unavailable: ${error.message}`);
      return 0;
    }
  }

  async getResourceUsage() {
    const now = Date.now();
    if (!this.cachedUsage || now - this.lastUpdated > this.cacheTimeout) {
      this.cachedUsage = {
        cpu: await this.getCpuUsage(),
        memory: await this.getMemoryUsage(),
        storage: await this.getStorageUsage(),
        network: await this.getNetworkUsage()
      };
      this.lastUpdated = now;
    }
    return this.cachedUsage;
  }
}

// Singleton instance
const instance = new AdminDashboardService();
module.exports = instance;
