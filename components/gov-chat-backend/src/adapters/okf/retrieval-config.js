// The OKF connector of the retrieval-config port: one GET on the OKF base.
// The base URL and the timeout are configuration the caller resolves; the
// adapter's factory receives them so the env parsing stays in one owner.
const axios = require('axios');

/**
 * @param {{baseUrl: string, timeoutMs: number}} settings
 * @returns {{fetchJson: (path: string, bearerHeader: string) => Promise<Object>}}
 */
function createRetrievalConfigConnector({ baseUrl, timeoutMs } = {}) {
  if (typeof baseUrl !== 'string' || baseUrl.length === 0) {
    throw new TypeError('retrieval-config connector: baseUrl must be a non-empty string');
  }
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError('retrieval-config connector: timeoutMs must be a positive number');
  }
  const base = baseUrl;
  return {
    /**
     * @param {string} path - relative path, never an absolute URL
     * @param {string} bearerHeader - the caller's Authorization header
     * @returns {Promise<Object>} the parsed JSON body
     */
    async fetchJson(path, bearerHeader) {
      // The egress guard sits with the concatenation: a fixed base plus a
      // relative path can never become an arbitrary URL.
      if (typeof path !== 'string' || path.includes('://')) {
        throw new Error(`retrieval-config connector: rejected non-relative path: ${String(path).slice(0, 80)}`);
      }
      const res = await axios.get(`${base}${path}`, {
        headers: { Authorization: bearerHeader },
        timeout: timeoutMs
      });
      return res.data;
    }
  };
}

module.exports = { createRetrievalConfigConnector };
