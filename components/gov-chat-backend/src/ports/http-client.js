// The capability the security scans need: probe one of the deployment's own
// URLs and read what it answers.
//
// @typedef {Object} ProbeResult
// @property {number} status
// @property {Object} headers
// @property {*} data
//
// @typedef {Object} HttpProbe
// @property {(url: string, options?: {method?: string, headers?: Object, tolerateStatus?: boolean}) => Promise<ProbeResult>} probe
//   GETs (or the given method) the URL. Rejects on transport errors and, unless
//   tolerateStatus, on non-2xx statuses (the caller classifies them); with
//   tolerateStatus any answered status resolves.
//
// Implemented by the axios connector; injected by the caller (today the
// security-scan service's constructor, later the host composition root).
module.exports = {};
