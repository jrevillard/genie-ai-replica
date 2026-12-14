// src/services/adminDashboardService.js
import { assertApiClient } from '../ports/api-client';
import httpApiClient from '../adapters/http';

const apiClient = assertApiClient(httpApiClient, ['create', 'read']);

/**
 * Service for managing admin dashboard data
 * Provides methods to interact with dashboard-related endpoints
 */
const adminDashboardService = {
  /**
   * Get system health overview data
   * @returns {Promise} System health metrics
   */
  async getSystemHealth() {
    try {
      const response = await apiClient.read('/admin/system-health');
      // The backend now provides all necessary metrics directly.
      // The faulty, redundant client-side logic has been removed to fix the error.
      return response.data;
    } catch (error) {
      console.error('[AdminDashboardService] Error fetching system health:', error.message, error.stack);
      throw error;
    }
  },

  /**
   * Get latest system logs
   * @param {Object} options - Log filtering options
   * @param {Number} options.limit - Maximum number of logs to return
   * @param {String} options.level - Log level filter
   * @param {String} options.service - Service name filter
   * @returns {Promise} Array of log entries
   */
  async getLogs(options = {}) {
    try {
      return await apiClient.read('admin/logs', { params: options });
    } catch (error) {
      console.error('Error fetching logs:', error);
      throw error;
    }
  },

  /**
   * Get user statistics and user list
   * @param {Object} options - User filtering options
   * @returns {Promise} User statistics and list
   */
  async getUserStats(options = {}) {
    try {
      const response = await apiClient.read('admin/user-stats', { params: options });
      return response.data;
    } catch (error) {
      console.error('Error fetching user stats:', error, {
        message: error.message,
        response: error.response
          ? {
              status: error.response.status,
              data: error.response.data
            }
          : null
      });
      throw error;
    }
  },

  /**
   * Get security metrics
   * @returns {Promise} Security statistics and metrics
   */
  async getSecurityMetrics() {
    try {
      const response = await apiClient.read('admin/security-metrics');
      return response.data;
    } catch (error) {
      console.error('Error fetching security metrics:', error);
      throw error;
    }
  },

  /**
   * Get security scan details
   * @returns {Promise} Security scan details
   * REVIEW H2 (admin-ux): this used to CATCH and return the all-empty
   * "clean bill" shape — which the dashboard renders as "No Vulnerabilities
   * Found / Your system appears to be secure". A FAILED fetch must never
   * read as a clean bill of health; it now propagates and the component
   * renders an explicit error state.
   */
  async getSecurityDetails() {
    try {
      const response = await apiClient.read('/admin/security/last-scan');
      return response.data;
    } catch (error) {
      console.error('[AdminDashboardService] Error fetching security scan details:', error.message, error.stack);
      throw error;
    }
  },

  /**
   * Run system diagnostics
   * @returns {Promise} Diagnostics results
   */
  async runDiagnostics() {
    try {
      // Get the full response
      const response = await apiClient.create('admin/diagnostics');
      // Return only the data payload, as expected by the component
      return response.data;
    } catch (error) {
      console.error('Error running diagnostics:', error);
      throw error;
    }
  },

  /**
   * Run a security scan
   * @returns {Promise} Security scan results
   */
  async runSecurityScan() {
    try {
      const response = await apiClient.create('/admin/security-scan');
      return response.data;
    } catch (error) {
      console.error('[AdminDashboardService] Error running security scan:', error.message, error.stack);
      return {
        success: false,
        data: {
          timestamp: new Date().toISOString(),
          status: 'failed',
          message: `Security scan failed: ${error.message}`
        }
      };
    }
  },

  /**
   * Get logs summary grouped by type and service
   * @param {Object} options - Options for filtering logs
   * @param {string} options.date - Date for which to get logs (YYYY-MM-DD)
   * @returns {Promise} Logs summary data
   */
  async getLogsSummary(options = {}) {
    try {
      // Return the full axios response. AdminDashboard.vue `loadLogsSummary`
      // reads `response.data.errors` / `response.data.warnings` — the canonical
      // wire contract for /admin/* endpoints. Extracting `.data` here was
      // mismatched with the backend wire (pre-MR !343 round-2) and stayed
      // mismatched with the new raw wire (post-fix finding #6b).
      const response = await apiClient.read('/admin/logs/summary', { params: options });
      return response;
    } catch (error) {
      console.error('[AdminDashboardService] Error fetching logs summary:', error.message, error.stack);
      // Fallback envelope matches the SUCCESS axios response shape so
      // callers can read `summary.data.{errors,warnings,services,date,
      // degraded}` uniformly — a previous shape dropped `services`, and on
      // error the admin filter dropdown rendered empty while the success
      // path populated it. The real error is deferred to the toast
      // (handleResponseError in adapters/http/axios-instance already fires
      // notificationService.error); the synthetic envelope keeps the
      // dashboard tile well-formed during a VL outage.
      //
      // No `infos` key: the summary stopped returning one when INFO was
      // dropped from the roll-up, and nothing reads it.
      return {
        data: {
          errors: [],
          warnings: [],
          services: [],
          date: options.date || new Date().toISOString().split('T')[0],
          degraded: true
        }
      };
    }
  },

  /**
   * Search logs with filtering across multiple log files
   * @param {Object} options - Search options
   * @param {string} options.term - Search term
   * @param {string} options.level - Log level filter (ERROR, WARNING, INFO)
   * @param {string} options.service - Service name filter
   * @param {string} options.dateRange - Date range (today, yesterday, week, month, custom)
   * @param {string} options.startDate - Custom start date (YYYY-MM-DD)
   * @param {string} options.endDate - Custom end date (YYYY-MM-DD)
   * @returns {Promise} Search results
   */
  async searchLogs(options = {}) {
    try {
      const dateParams = this.convertDateRangeToParams(options.dateRange, options.startDate, options.endDate);
      const searchParams = {
        ...options,
        ...dateParams,
        includeArchived: true
      };
      const response = await apiClient.read('admin/logs/search', { params: searchParams });
      return response;
    } catch (error) {
      console.error('Error searching logs:', error);
      throw error;
    }
  },

  /**
   * Convert date range option to start and end date parameters
   * @param {string} dateRange - Date range selection
   * @param {string} startDate - Custom start date (for custom range)
   * @param {string} endDate - Custom end date (for custom range)
   * @returns {Object} Object with startDate and endDate
   */
  convertDateRangeToParams(dateRange, customStartDate, customEndDate) {
    const today = new Date();
    let startDate, endDate;

    switch (dateRange) {
      case 'today':
        startDate = this.formatDate(today);
        endDate = this.formatDate(today);
        break;
      case 'yesterday': {
        const yesterday = new Date(today);
        yesterday.setDate(yesterday.getDate() - 1);
        startDate = this.formatDate(yesterday);
        endDate = this.formatDate(yesterday);
        break;
      }
      case 'week': {
        const weekAgo = new Date(today);
        weekAgo.setDate(weekAgo.getDate() - 7);
        startDate = this.formatDate(weekAgo);
        endDate = this.formatDate(today);
        break;
      }
      case 'month': {
        const monthAgo = new Date(today);
        monthAgo.setDate(monthAgo.getDate() - 30);
        startDate = this.formatDate(monthAgo);
        endDate = this.formatDate(today);
        break;
      }
      case 'custom':
        startDate = customStartDate;
        endDate = customEndDate;
        break;
      default:
        startDate = this.formatDate(today);
        endDate = this.formatDate(today);
    }

    return { startDate, endDate };
  },

  /**
   * Format date as YYYY-MM-DD
   * @param {Date} date - Date to format
   * @returns {string} Formatted date
   */
  formatDate(date) {
    return date.toISOString().split('T')[0];
  },

  /**
   * Search users with filtering
   * @param {Object} options - Search options
   * @param {string} options.term - Search term
   * @param {string} options.field - Field to search (name, email, role, or all)
   * @param {number} options.limit - Maximum number of users to return
   * @param {number} options.offset - Offset for pagination
   * @returns {Promise} Search results
   */
  async searchUsers(options = {}) {
    try {
      return await apiClient.read('admin/users/search', { params: options });
    } catch (error) {
      console.error('Error searching users:', error);
      throw error;
    }
  },

  async getQueriesForInspector(options = {}) {
    try {
      const response = await apiClient.read('/admin/queries/inspect', { params: options });
      return response.data;
    } catch (error) {
      console.error('[AdminDashboardService] Error fetching queries for inspector:', error.message);
      throw error;
    }
  },

  async getQueryInspectorDetails(queryId) {
    try {
      const response = await apiClient.read(`/admin/queries/inspect/${queryId}`);
      return response.data;
    } catch (error) {
      console.error('[AdminDashboardService] Error fetching query details:', error.message);
      throw error;
    }
  }
};

export default adminDashboardService;
