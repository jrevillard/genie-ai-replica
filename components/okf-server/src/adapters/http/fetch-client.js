'use strict';

// The platform-fetch adapter for the http-client port (wave W-A177, #3010).
// { fetchImpl } injected by the composition root, so a suite's global fetch
// mock keeps working after the barrel loads.

const { assertPort } = require('../../domain/port-check');
const { PORT_MEMBERS } = require('../../ports/http-client');

function createFetchClient({ fetchImpl }) {
  const port = { fetch: (...args) => fetchImpl(...args) };
  assertPort(port, 'http-client', PORT_MEMBERS);
  return port;
}

module.exports = { createFetchClient };
