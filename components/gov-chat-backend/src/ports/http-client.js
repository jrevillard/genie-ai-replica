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
// Implemented by the self-probe connector. Today the security-scan service
// requires that connector directly at module load; injection arrives with the
// host composition root.
const PORT_MEMBERS = Object.freeze(['probe']);

module.exports = { PORT_MEMBERS };
