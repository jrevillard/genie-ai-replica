// The axios connector: owns the transport's vocabulary (an axios instance,
// its interceptors, its error shape) so nothing above sees it. The request
// interceptor stamps the access token; the response interceptor normalizes
// failures and runs the one 401 recovery (silent refresh, one retry, then a
// session check before bouncing to login).
import axios from 'axios';
import keycloakAuthService from '../../services/keycloakAuthService';
import notificationService from '../../services/notificationService';

/**
 * Fallback messages when the backend's error response carries no message.
 * A plain module has no access to vue-i18n, so these are hardcoded; the
 * locale files document the same semantics for the Vue-side error pages.
 */
const DEFAULT_MESSAGES = {
  tokenExpired: 'Your session has expired. Please log in again.',
  tokenInvalid: 'Your session is invalid. Please log in again.',
  insufficientRoles: 'You lack required permissions. Contact your administrator.',
  serviceUnavailable: 'Authentication service is temporarily unavailable. Please try again later.',
  provisioningFailed: 'A system error occurred. Please try again later.',
  default: 'An error occurred'
};

/**
 * Parse the standardized backend error response { error, message, details }
 * into { code, message }. The details field is never carried over.
 *
 * @param {Object} errorResponse
 * @returns {{code: string, message: string}}
 */
function parseAuthError(errorResponse) {
  if (!errorResponse || typeof errorResponse !== 'object') {
    return {
      code: 'UNKNOWN_ERROR',
      message: DEFAULT_MESSAGES.default
    };
  }

  const code = errorResponse.error || 'UNKNOWN_ERROR';
  let message = errorResponse.message;

  if (!message) {
    switch (code) {
      case 'TOKEN_EXPIRED':
        message = DEFAULT_MESSAGES.tokenExpired;
        break;
      case 'TOKEN_INVALID':
        message = DEFAULT_MESSAGES.tokenInvalid;
        break;
      case 'INSUFFICIENT_ROLES':
        message = DEFAULT_MESSAGES.insufficientRoles;
        break;
      case 'AUTH_SERVICE_UNAVAILABLE':
        message = DEFAULT_MESSAGES.serviceUnavailable;
        break;
      case 'PROVISIONING_FAILED':
        message = DEFAULT_MESSAGES.provisioningFailed;
        break;
      default:
        message = DEFAULT_MESSAGES.default;
    }
  }

  return { code, message };
}

<<<<<<< HEAD
/**
 * The HTTP status of a rejection, whichever shape it carries: this adapter's
 * own envelope ({status, data, ...}) or a raw axios error
 * ({response: {status, data}}). ONE place for the two shapes.
 *
 * @param {*} err - A rejection of either shape
 * @returns {number|null} The status, or null when neither shape carries one
 *   (null, not undefined: a switch on it stays exhaustive, and a caller that
 *   compares with === never mistakes an absent status for a real one)
 */
export function httpErrorStatus(err) {
  if (!err || typeof err !== 'object') return null;
  const status = err.status ?? err.response?.status;
  return typeof status === 'number' ? status : null;
}

/**
 * The error body of a rejection, whichever shape it carries.
 * @param {*} err - A rejection of either shape
 * @returns {*} The body, or null when neither shape carries one
 */
export function httpErrorBody(err) {
  if (!err || typeof err !== 'object') return null;
  return err.data ?? err.response?.data ?? null;
}

=======
>>>>>>> origin/main
function addAccessToken(config) {
  const token = keycloakAuthService.getAccessToken();
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
}

function logRequestError(error) {
  console.error('Request error:', error);
  return Promise.reject(error);
}

/**
 * The response error interceptor. A 401 gets one silent refresh and one
 * retry; anything else (or a retried 401) is normalized to the
 * {status, statusText, data, message} envelope callers read, and announced
 * unless the request opted out with {silent: true}.
 *
 * @param {Error} error
 * @param {Function} retry - The axios instance, called with the original config.
 * @returns {Promise}
 */
async function handleResponseError(error, retry) {
  if (error.response) {
    const status = error.response.status;
    const { statusText } = error.response;
    const originalRequest = error.config;

    // A SERVER-SIDE failure on the retry (502/504/timeout/network) is NOT a
    // dead session: only a 401 on the retried request may escalate to a
    // redirect, and even then the stored user is checked first, so a live
    // session is never discarded.
    if (status === 401 && !originalRequest._retryCount) {
      originalRequest._retryCount = 1;

      try {
        const refreshedUser = await keycloakAuthService.signinSilent();

        if (refreshedUser?.access_token) {
          originalRequest.headers.Authorization = `Bearer ${refreshedUser.access_token}`;
          try {
            return await retry(originalRequest);
          } catch (retryError) {
            // The retried request re-enters this interceptor: a second 401
            // skips the refresh branch (._retryCount is set) and comes back
            // normalized to the {status, ...} envelope, which carries NO
<<<<<<< HEAD
            // .response. The shared two-shape read (this module's own
            // helper), or a retried 401 looks like a server-side problem.
            const retryStatus = httpErrorStatus(retryError);
=======
            // .response. Read the status from both shapes, or a retried 401
            // looks like a server-side problem.
            const retryStatus = retryError.response ? retryError.response.status : (retryError.status ?? null);
>>>>>>> origin/main
            if (retryStatus !== 401) {
              return Promise.reject(retryError);
            }
          }
        }
      } catch (refreshError) {
        console.error('[ApiClient] Token refresh failed:', refreshError.message);
      }

      // No usable refreshed token, or the retry came back 401: the only two
      // cases where the session may genuinely be gone. Check the stored user
      // before discarding it; the whole escalation is guarded so a
      // storage/session failure cannot replace the 401 rejection below.
      try {
        const user = await keycloakAuthService.getUser();
        if (!user || user.expired) {
          if (typeof window !== 'undefined') {
            await keycloakAuthService.login();
          }
        }
      } catch (escalationError) {
        console.error('[ApiClient] Session escalation failed:', escalationError.message);
      }

      return Promise.reject({
        status,
        statusText,
        data: error.response.data,
        message: error.response.data?.message || 'Unauthorized access'
      });
    }

    const errorData = {
      status,
      statusText,
      data: error.response.data,
      message: error.response.data?.message || 'An error occurred'
    };

    const parsedError = parseAuthError(error.response.data);

    // 401 redirects to login, so only non-401 errors announce themselves.
    // {silent: true} skips both the toast and the console line: the caller
    // owns the outcome (probe-style lookups where a 404 is expected).
<<<<<<< HEAD
    // #2728 - {silentStatuses: [404]} scopes that silence to the statuses the
    // caller EXPECTS: a probe that treats a 404 as "not there yet" must not
    // also mute the 500 that says the probe itself is broken. `silent: true`
    // still wins when both are passed (the blanket form).
    const silentStatuses = error.config?.silentStatuses;
    const silenced = !!error.config?.silent || (Array.isArray(silentStatuses) && silentStatuses.includes(status));
    if (!silenced) {
=======
    if (!error.config?.silent) {
>>>>>>> origin/main
      notificationService.error(parsedError.message);
      console.error('API response error:', {
        status,
        statusText,
        message: parsedError.message
      });
    }

    return Promise.reject(errorData);
  } else if (error.request) {
    console.error('Network error - no response received:', error.request);
    return Promise.reject({
      status: 0,
      message: 'Network error. Please check your connection.'
    });
  } else {
    console.error('Request setup error:', error.message);
    return Promise.reject({
      message: 'Error preparing the request: ' + error.message
    });
  }
}

/**
 * @returns {import('axios').AxiosInstance} An instance wired with the auth
 * and error interceptors, ready to carry the API client's requests.
 */
export function createAxiosInstance() {
  const instance = axios.create();

  instance.defaults.headers.common['Content-Type'] = 'application/json';

  instance.interceptors.request.use(addAccessToken, logRequestError);
  instance.interceptors.response.use(
    (response) => response,
    (error) => handleResponseError(error, instance)
  );

  return instance;
}
