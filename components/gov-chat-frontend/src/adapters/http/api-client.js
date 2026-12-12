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
        params: query.params || query
      });
    },

    create(endpoint, payload = {}, options = {}, withBaseUrl = true) {
      const url = withBaseUrl ? joinEndpoint(baseUrl, endpoint) : endpoint;
      return axiosInstance.post(url, payload, options);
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
      return `${baseUrl}${path}`;
    }
  };
}
