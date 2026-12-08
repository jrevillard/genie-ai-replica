// The OKF connector of the retrieval-config port: one GET on the OKF base.
// The base URL and the timeout are configuration the caller resolves; the
// adapter's factory receives them so the env parsing stays in one owner.
const axios = require('axios');

/**
 * @param {{baseUrl: string, timeoutMs: number}} settings
 * @returns {{fetchJson: (path: string, bearerHeader: string) => Promise<Object>}}
 */
function createRetrievalConfigConnector({ baseUrl, timeoutMs }) {
  const base = String(baseUrl).replace(/\/+$/, '');
  return {
    /**
     * @param {string} path - relative path, never an absolute URL
     * @param {string} bearerHeader - the caller's Authorization header
     * @returns {Promise<Object>} the parsed JSON body
     */
    async fetchJson(path, bearerHeader) {
      const res = await axios.get(`${base}${path}`, {
        headers: { Authorization: bearerHeader },
        timeout: timeoutMs
      });
      return res.data;
    }
  };
}

module.exports = { createRetrievalConfigConnector };
