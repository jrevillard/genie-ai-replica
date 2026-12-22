// The retrieval-config capability the query domain needs: ask the OKF server
// what graphs a caller may retrieve from.
//
// @typedef {Object} RetrievalConfigSource
// @property {(path: string, bearerHeader: string) => Promise<Object>} fetchJson
//   GETs a RELATIVE path on the configured OKF base with the caller's bearer,
//   and resolves the parsed JSON body. Rejects on transport or status errors.
//
// Implemented by the okf connector; injected by the caller.
const PORT_MEMBERS = Object.freeze(['fetchJson']);

module.exports = { PORT_MEMBERS };
