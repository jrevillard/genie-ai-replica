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
  const resolvedBase = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  const baseOrigin = resolvedBase.origin; // fixed at factory time
  return {
    /**
     * @param {string} path - relative path, never an absolute URL
     * @param {string} bearerHeader - the caller's Authorization header
     * @returns {Promise<Object>} the parsed JSON body
     */
    async fetchJson(path, bearerHeader) {
      // The path is resolved UNDER the configured base, keeping its path
      // prefix: `new URL('/x', 'https://host/okf')` would resolve to
      // `https://host/x` and drop `/okf`. The leading slashes are stripped so
      // the path stays relative to the base, and a path that would rewrite the
      // origin (an absolute URL, or protocol-relative `//host` / `\\host`) is
      // rejected here rather than normalized into something harmless-looking.
      let url = null;
      if (typeof path === 'string' && !/^[/\\]{2}/.test(path) && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path)) {
        try {
          url = new URL(path.replace(/^\/+/, ''), resolvedBase);
        } catch {
          // a path the URL parser refuses stays null
        }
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
