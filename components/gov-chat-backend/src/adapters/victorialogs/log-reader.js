// The VictoriaLogs connector of the log-reader port: it builds the MELT
// client (the shared VictoriaLogs adapter) on first use, single-flight so
// concurrent first callers share one construction. MELT is required INSIDE
// getClient, not at module load: it pulls node-fetch, and suites that stub
// the seam must not trigger that load.
let client = null;
let pending = null;

/**
 * @returns {Promise<Object>} the VictoriaLogsClient
 */
function getClient() {
  if (client) return Promise.resolve(client);
  if (pending) return pending;
  pending = Promise.resolve()
    .then(() => {
      const melt = require('../../../shared-lib/melt');
      if (!melt || !melt.VictoriaLogsClient) {
        throw new Error('VictoriaLogsClient is not available on the MELT seam');
      }
      client = new melt.VictoriaLogsClient({
        // Tests pass skipHealthProbe via NODE_ENV; production lets the
        // adapter probe lazily on the first request.
        skipHealthProbe: process.env.NODE_ENV === 'test'
      });
      pending = null;
      return client;
    })
    .catch((err) => {
      // Reset on rejection so the next call retries (no pod restart).
      pending = null;
      throw err;
    });
  return pending;
}

/**
 * Replace the client (test seam). Null clears it.
 * @param {Object|null} next
 */
function setClient(next) {
  client = next;
  pending = null;
}

// The MELT client itself carries query()/count(); callers get the client
// from getClient() rather than a second copy of its surface here.
module.exports = { getClient, setClient };
