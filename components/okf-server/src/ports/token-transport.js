'use strict';

// The token-transport port — the two I/O hands of the service-token
// hexagon's transport half: mintAt (the token endpoint call, failover and
// error shaping owned by the minter) and request (the raw HTTP call the
// authedAxios verbs' inner leg rides). Errors on request REJECT — the
// domain inspects 401s for the retry-once contract. Implementations live
// under src/adapters/http/ (axios today); the domain receives the
// transport through createServiceTokenClient(deps) and asserts its shape
// with assertPort at construction.

// mintAt(opts) → the parsed token payload (access_token or throw).
// request(method, url, body, opts) → the raw HTTP response.

// #2903 — the port-member convention: ONE home (this file) for the member list
// assertPort checks; the domain and the adapter both import it.
const PORT_MEMBERS = ['mintAt', 'request'];

module.exports = { PORT_MEMBERS };
