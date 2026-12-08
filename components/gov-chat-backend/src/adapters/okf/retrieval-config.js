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
  const baseOrigin = new URL(base).origin; // fixed at factory time
  return {
    /**
     * @param {string} path - relative path, never an absolute URL
     * @param {string} bearerHeader - the caller's Authorization header
     * @returns {Promise<Object>} the parsed JSON body
     */
    async fetchJson(path, bearerHeader) {
      // The egress guard sits with the concatenation: the composed URL must
      // keep the configured origin ('@host' or '//host' would rewrite it).
      let url = null;
      try {
        url = new URL(path, base.endsWith('/') ? base : `${base}/`);
      } catch {
        // a non-string path never parses
      }
      if (!url || url.origin !== baseOrigin) {
        throw new Error(`retrieval-config connector: rejected non-relative path: ${String(path).slice(0, 80)}`);
      }
      const res = await axios.get(url.href, {
        headers: { Authorization: bearerHeader },
        timeout: timeoutMs
      });
      return res.data;
    }
  };
}

module.exports = { createRetrievalConfigConnector };
