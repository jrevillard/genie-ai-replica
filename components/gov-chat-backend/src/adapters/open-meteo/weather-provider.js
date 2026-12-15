// The Open-Meteo connector of the weather-provider port.
const axios = require('axios');

const FIELDS =
  'current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m' +
  '&daily=temperature_2m_max,temperature_2m_min,weather_code&timezone=auto&forecast_days=4';

/**
 * @param {number} latitude
 * @param {number} longitude
 * @returns {Promise<Object>} the Open-Meteo payload
 */
async function fetchForecast(latitude, longitude) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&${FIELDS}`;
  const response = await axios.get(url, { timeout: 4000 });
  return response.data;
}

module.exports = { fetchForecast };
