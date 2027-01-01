// The capability the data-access services need: exchange JSON documents with
// the GENIE.AI API. Named from the consumer's side (read a resource, create
// one, replace it, amend it, remove it) — never from the transport's (get,
// post, request). A JSDoc-only port: it imports nothing concrete.

/**
 * @typedef {Object} ApiResponse
 * @property {*} data - The document the API answered with.
 * @property {number} status - The HTTP status of the answer.
 * @property {Object} headers - The response headers.
 */

/**
 * A connector to the GENIE.AI API.
 *
 * @typedef {Object} ApiClient
 * @property {(endpoint: string, query?: Object | null, options?: Object) => Promise<ApiResponse>} read
 *   Read a resource. `query` is the query-parameter bag (or `{params}`);
 *   `options` carries transport options such as a timeout; an explicit
 *   `options.params` overrides the query bag. A `null` query degrades to no
 *   params, like the omitted case.
 * @property {(endpoint: string, payload?: *, options?: Object) => Promise<ApiResponse>} create
 *   Create a resource (or run a command endpoint) with `payload`.
 * @property {(endpoint: string, payload?: *, options?: Object) => Promise<ApiResponse>} replace
 *   Replace a resource wholesale with `payload`.
 * @property {(endpoint: string, patch?: Object, options?: Object) => Promise<ApiResponse>} amend
 *   Amend part of a resource with `patch`.
 * @property {(endpoint: string, options?: Object) => Promise<ApiResponse>} remove
 *   Remove a resource.
 * @property {(path: string) => string} urlFor
 *   The full URL of a path, for links a browser follows itself (downloads,
 *   previews) instead of a request this client sends.
 */

/**
 * Check that a connector offers the capabilities a consumer uses, and name
 * the first missing one. Consumers call it where the connector enters them,
 * so a wiring mistake fails at construction instead of at the first request.
 *
 * @param {ApiClient} apiClient - The connector handed to the consumer.
 * @param {string[]} capabilities - The `ApiClient` members this consumer calls.
 * @returns {ApiClient} The same connector, for assignment.
 * @throws {TypeError} When a capability is missing.
 */
export function assertApiClient(apiClient, capabilities) {
  for (const capability of capabilities) {
    if (typeof apiClient?.[capability] !== 'function') {
      throw new TypeError(`The injected api client is missing the "${capability}" capability`);
    }
  }
  return apiClient;
}
