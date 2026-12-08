// The generic HTTP capability: reach a URL and get the answer back.
// Used by services that probe or inspect the deployment's own endpoints
// (security scanning, header checks); a service that talks to ONE known
// counterparty deserves its own port instead (llm-chat, retrieval-config…).
//
// @typedef {Object} HttpResponse
// @property {number} status
// @property {Object} headers
// @property {*} data
//
// @typedef {Object} HttpClient
// @property {(url: string, options?: Object) => Promise<HttpResponse>} get
// @property {(url: string, body?: *, options?: Object) => Promise<HttpResponse>} post
// @property {(options: Object) => Promise<HttpResponse>} request
//
// Implemented by the axios connector; injected by the host.
module.exports = {};
