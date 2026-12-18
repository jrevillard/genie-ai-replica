import { assertApiClient } from '../ports/api-client';
import httpApiClient from '../adapters/http';

const apiClient = assertApiClient(httpApiClient, ['create']);

export default {
  /**
   * Fetch weather data for a location
   * @param {Object} locationData - Location data { latitude, longitude, userId }
   * @returns {Promise<Object>} Weather data
   */
  async getWeather(locationData) {
    try {
      const response = await apiClient.create('weather', {
        latitude: locationData.latitude,
        longitude: locationData.longitude,
        userId: locationData.userId
      });
      return response.data;
    } catch (error) {
      console.error('Error fetching weather:', error);
      throw error;
    }
  }
};
