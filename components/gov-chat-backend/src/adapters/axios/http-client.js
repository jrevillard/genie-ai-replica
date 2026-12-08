// The axios connector of the http-client port: a pass-through, so callers
// keep axios' own option vocabulary (timeout, validateStatus, headers…).
const axios = require('axios');

module.exports = {
  get: (url, options) => axios.get(url, options),
  post: (url, body, options) => axios.post(url, body, options),
  request: (options) => axios(options)
};
