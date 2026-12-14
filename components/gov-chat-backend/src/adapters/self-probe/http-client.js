// The connector of the http-client port: probes the deployment's own URLs
// with axios, which owns the transport options the callers must not see.
const axios = require('axios');

/**
 * @param {string} url
 * @param {{method?: string, headers?: Object, tolerateStatus?: boolean}} [options]
 * @returns {Promise<{status: number, headers: Object, data: *}>}
 */
async function probe(url, { method = 'get', headers, tolerateStatus = false } = {}) {
  // A header-inspection probe wants the answer, whatever its status.
  const config = {
    headers,
    ...(tolerateStatus ? { validateStatus: () => true } : {})
  };
  // The function form is axios.request: the tests stub `axios` itself.
  const response =
    method.toLowerCase() === 'get' ? await axios.get(url, config) : await axios({ method, url, ...config });
  return { status: response.status, headers: response.headers, data: response.data };
}

module.exports = { probe };
