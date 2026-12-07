// The log-read capability the admin surface needs: query the log store.
//
// @typedef {Object} LogQuery
// @property {string} q - the LogSQL expression
// @property {string} start - ISO timestamp (inclusive)
// @property {string} end - ISO timestamp (inclusive)
// @property {number} limit
// @property {number} offset
//
// @typedef {Object} LogReader
// @property {(query: LogQuery) => Promise<{logs: Array, total: number, limit: number, offset: number}>} query
// @property {(query: LogQuery) => Promise<number>} count
//
// Implemented by the victorialogs connector; injected by the host (the logs
// service's setVictoriaLogsClient seam today).
module.exports = {};
