// services/databasOperationsService.js
import { assertApiClient } from '../ports/api-client';
import httpApiClient from '../adapters/http';

const apiClient = assertApiClient(httpApiClient, ['create', 'read']);

/**
 * Service for database management operations
 * Provides methods to interact with database-related endpoints
 */
export default {
  /**
   * Create a database backup
   *
   * @returns {Promise} API response with backup details
   */
  async backupDatabase() {
    try {
      return await apiClient.create('/database/backup');
    } catch (error) {
      console.error('Error backing up database:', error);
      throw error;
    }
  },

  /**
   * Optimize the database
   * Performs operations like compacting collections
   *
   * @returns {Promise} API response with optimization results
   */
  async optimizeDatabase() {
    try {
      return await apiClient.create('/database/optimize');
    } catch (error) {
      console.error('Error optimizing database:', error);
      throw error;
    }
  },

  /**
   * Get database statistics
   *
   * @returns {Promise} API response with database statistics
   */
  async getDatabaseStats() {
    try {
      return await apiClient.read('/admin/database/stats');
    } catch (error) {
      console.error('Error getting database stats:', error);
      throw error;
    }
  }
};
