// Composition of the http adapters: the instance and the base URL are wired
// once here, and consumers receive the resulting api client.
import { createAxiosInstance } from './axios-instance';
import { resolveApiBaseUrl } from './base-url';
import { createApiClient } from './api-client';

const apiClient = createApiClient({
  axiosInstance: createAxiosInstance(),
  baseUrl: resolveApiBaseUrl()
});

export default apiClient;
