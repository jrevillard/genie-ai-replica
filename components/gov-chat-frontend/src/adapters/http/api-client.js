// The connector of the api-client port: turns the consumer's resource verbs
// into axios calls on the configured instance, resolving endpoints against
// the API base URL.
import { joinEndpoint } from './base-url';

/**
 * @param {{axiosInstance: import('axios').AxiosInstance, baseUrl: string}} dependencies
 * @returns {import('../../ports/api-client').ApiClient}
 */
export function createApiClient({ axiosInstance, baseUrl }) {
  return {
    read(endpoint, query = {}, options = {}) {
      return axiosInstance.get(joinEndpoint(baseUrl, endpoint), {
        ...options,
        // The options slot's own `params` wins (the spread order must not
        // silently discard it); without one, the query bag rides as params
        // (bare bag or the `{params}` form the port documents).
        params: options.params ?? (query?.params || query)
      });
    },

    create(endpoint, payload = {}, options = {}) {
      return axiosInstance.post(joinEndpoint(baseUrl, endpoint), payload, options);
    },

    replace(endpoint, payload = {}, options = {}) {
      return axiosInstance.put(joinEndpoint(baseUrl, endpoint), payload, options);
    },

    amend(endpoint, patch = {}, options = {}) {
      return axiosInstance.patch(joinEndpoint(baseUrl, endpoint), patch, options);
    },

    remove(endpoint, options = {}) {
      return axiosInstance.delete(joinEndpoint(baseUrl, endpoint), options);
    },

    urlFor(path) {
      // Same joining rule as every request: a link must not differ from the
      // URL the request would have used.
      return joinEndpoint(baseUrl, path);
    }
  };
}
