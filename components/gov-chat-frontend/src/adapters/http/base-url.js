// Where the API lives. Cloud-native deployments inject it at runtime through
// window.APP_CONFIG; the build-time variable is the local-development
// fallback and the last resort keeps the dev server working with no config.

/**
 * @returns {string} The API base URL, without a trailing slash guarantee.
 */
export function resolveApiBaseUrl() {
  return window.APP_CONFIG?.apiUrl || process.env.VUE_APP_API_URL || 'http://localhost:3000/api';
}

/**
 * Join an endpoint onto the base URL, tolerating a leading slash on the
 * endpoint and a missing trailing slash on the base.
 *
 * @param {string} baseUrl
 * @param {string} endpoint
 * @returns {string}
 */
export function joinEndpoint(baseUrl, endpoint) {
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint.substring(1) : endpoint;
  let base = baseUrl;
  if (!base.endsWith('/') && cleanEndpoint) {
    base += '/';
  }
  return `${base}${cleanEndpoint}`;
}
