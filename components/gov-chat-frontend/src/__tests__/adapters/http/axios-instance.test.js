'use strict';

// The http adapter's own contract, driven through the instance it builds:
// the interceptors registered on the axios instance are the only surface a
// caller has, so the tests invoke the handlers the instance carries instead
// of reaching into the module's internals.

const mockSigninSilent = jest.fn();
const mockLogin = jest.fn();
const mockGetAccessToken = jest.fn();
const mockGetUser = jest.fn();

jest.mock('@/services/keycloakAuthService', () => ({
  __esModule: true,
  default: {
    signinSilent: (...args) => mockSigninSilent(...args),
    login: (...args) => mockLogin(...args),
    getAccessToken: (...args) => mockGetAccessToken(...args),
    getUser: (...args) => mockGetUser(...args)
  }
}));

jest.mock('@/services/notificationService', () => ({
  __esModule: true,
  default: {
    error: jest.fn(),
    success: jest.fn(),
    info: jest.fn(),
    warning: jest.fn(),
    show: jest.fn()
  }
}));

// The instance is callable (it is the retry target the response interceptor
// closes over) and carries the two interceptor registries.
const mockAxiosInstance = jest.fn();
mockAxiosInstance.defaults = { headers: { common: {} } };
mockAxiosInstance.interceptors = {
  request: { use: jest.fn() },
  response: { use: jest.fn() }
};

jest.mock('axios', () => ({
  __esModule: true,
  default: { create: jest.fn(() => mockAxiosInstance) }
}));

<<<<<<< HEAD
import { createAxiosInstance, httpErrorStatus, httpErrorBody } from '@/adapters/http/axios-instance';
=======
import { createAxiosInstance } from '@/adapters/http/axios-instance';
>>>>>>> origin/main
import notificationService from '@/services/notificationService';

function createErrorResponse(status, data = {}, config = { headers: {} }) {
  const error = new Error(`Request failed with status code ${status}`);
  error.response = {
    status,
    statusText: status === 401 ? 'Unauthorized' : 'Error',
    data
  };
  error.config = config;
  return error;
}

function createEnvelopeError(status, data = {}) {
  const error = new Error(`Request failed with status code ${status}`);
  error.status = status;
  error.statusText = status === 401 ? 'Unauthorized' : 'Bad Gateway';
  error.data = data;
  return error;
}

describe('createAxiosInstance', () => {
  let addAccessToken;
  let handleResponseError;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSigninSilent.mockReset();
    mockLogin.mockReset();
    mockGetAccessToken.mockReset();
    mockGetUser.mockReset();
    mockAxiosInstance.mockReset();

    createAxiosInstance();
    addAccessToken = mockAxiosInstance.interceptors.request.use.mock.calls[0][0];
    handleResponseError = mockAxiosInstance.interceptors.response.use.mock.calls[0][1];
  });

  it('registers the auth and error interceptors and the JSON content type', () => {
    const instance = createAxiosInstance();

    expect(instance).toBe(mockAxiosInstance);
    expect(mockAxiosInstance.defaults.headers.common['Content-Type']).toBe('application/json');
    expect(mockAxiosInstance.interceptors.request.use).toHaveBeenCalledTimes(2);
    expect(mockAxiosInstance.interceptors.response.use).toHaveBeenCalledTimes(2);
  });

  describe('request interceptor', () => {
    it('adds the Bearer token from the auth service', () => {
      mockGetAccessToken.mockReturnValue('test-token-123');

      const config = { headers: {} };
      addAccessToken(config);

      expect(config.headers.Authorization).toBe('Bearer test-token-123');
    });

    it('leaves the header absent when there is no token', () => {
      mockGetAccessToken.mockReturnValue(null);

      const config = { headers: {} };
      addAccessToken(config);

      expect(config.headers.Authorization).toBeUndefined();
    });

    it('preserves existing headers', () => {
      mockGetAccessToken.mockReturnValue('test-token');

      const config = { headers: { 'Existing-Header': 'value' } };
      addAccessToken(config);

      expect(config.headers['Existing-Header']).toBe('value');
      expect(config.headers.Authorization).toBe('Bearer test-token');
    });
  });

  describe('response interceptor', () => {
    it('refreshes the token once on a 401 and retries with it', async () => {
      mockSigninSilent.mockResolvedValue({ access_token: 'refreshed-token' });
      mockAxiosInstance.mockResolvedValue({ data: { success: true } });
      const originalRequest = { headers: {} };

      const result = await handleResponseError(createErrorResponse(401, {}, originalRequest));

      expect(mockSigninSilent).toHaveBeenCalledTimes(1);
      expect(originalRequest.headers.Authorization).toBe('Bearer refreshed-token');
      expect(mockAxiosInstance).toHaveBeenCalledWith(originalRequest);
      expect(result.data).toEqual({ success: true });
    });

    it('does not retry more than once', async () => {
      const error = createErrorResponse(401, {}, { headers: {}, _retryCount: 1 });

      await expect(handleResponseError(error)).rejects.toMatchObject({ status: 401 });
      expect(mockSigninSilent).not.toHaveBeenCalled();
    });

    it('keeps the session when the silent refresh throws', async () => {
      mockSigninSilent.mockRejectedValue(new Error('refresh exploded'));
      mockGetUser.mockResolvedValue({ expired: false });

      await expect(handleResponseError(createErrorResponse(401))).rejects.toMatchObject({ status: 401 });

      expect(mockLogin).not.toHaveBeenCalled();
    });

    it('escalates when the retry rejects with an envelope-shaped 401', async () => {
      mockGetUser.mockResolvedValue(null);
      mockSigninSilent.mockResolvedValue({ access_token: 'refreshed-token' });
      mockAxiosInstance.mockRejectedValueOnce(createEnvelopeError(401, { message: 'session expired' }));

      await expect(handleResponseError(createErrorResponse(401, { message: 'first 401' }))).rejects.toMatchObject({
        status: 401
      });

      expect(mockGetUser).toHaveBeenCalledTimes(1);
      expect(mockLogin).toHaveBeenCalled();
    });

    it('surfaces an envelope-shaped 502 retry verbatim without escalating', async () => {
      mockSigninSilent.mockResolvedValue({ access_token: 'refreshed-token' });
      const gatewayBlip = createEnvelopeError(502, { message: 'gateway blip' });
      mockAxiosInstance.mockRejectedValueOnce(gatewayBlip);

      await expect(handleResponseError(createErrorResponse(401))).rejects.toBe(gatewayBlip);

      expect(mockGetUser).not.toHaveBeenCalled();
      expect(mockLogin).not.toHaveBeenCalled();
    });

    it('logs in when the refresh yields no token and the stored session is gone', async () => {
      mockSigninSilent.mockResolvedValue(null);
      mockGetUser.mockResolvedValue({ expired: true });

      await expect(handleResponseError(createErrorResponse(401))).rejects.toMatchObject({ status: 401 });

      expect(mockLogin).toHaveBeenCalled();
    });

    it('keeps the 401 envelope when the escalation itself fails', async () => {
      mockSigninSilent.mockResolvedValue(null);
      mockGetUser.mockRejectedValue(new Error('storage unavailable'));

      await expect(handleResponseError(createErrorResponse(401, { message: 'session expired' }))).rejects.toMatchObject(
        {
          status: 401,
          statusText: 'Unauthorized',
          data: { message: 'session expired' }
        }
      );
    });

    it('does not refresh on a non-401 error', async () => {
      await expect(
        handleResponseError(createErrorResponse(403, { error: 'INSUFFICIENT_ROLES' }))
      ).rejects.toBeDefined();

      expect(mockSigninSilent).not.toHaveBeenCalled();
      expect(mockLogin).not.toHaveBeenCalled();
    });

    it('rejects a network failure with the status-0 envelope', async () => {
      const error = new Error('Network Error');
      error.request = {};

      await expect(handleResponseError(error)).rejects.toEqual({
        status: 0,
        message: 'Network error. Please check your connection.'
      });
    });

    it('does not toast a 401', async () => {
      mockSigninSilent.mockResolvedValue(null);
      mockGetUser.mockResolvedValue({ expired: false });

      await expect(handleResponseError(createErrorResponse(401, { message: 'expired' }))).rejects.toMatchObject({
        status: 401
      });

      expect(notificationService.error).not.toHaveBeenCalled();
    });
  });

  describe('error notifications', () => {
    it('announces the backend message for a non-401 error', async () => {
      await expect(
        handleResponseError(createErrorResponse(404, { message: 'Crawl job not found' }))
      ).rejects.toBeDefined();

      expect(notificationService.error).toHaveBeenCalledWith('Crawl job not found');
    });

    it('stays silent when the caller asked for it', async () => {
      const error = createErrorResponse(404, { message: 'Crawl job not found' }, { silent: true });

      await expect(handleResponseError(error)).rejects.toBeDefined();

      expect(notificationService.error).not.toHaveBeenCalled();
    });

    it('never exposes the details field', async () => {
      await expect(
        handleResponseError(
          createErrorResponse(403, {
            error: 'FORBIDDEN',
            message: 'Access denied',
            details: { internalTrace: 'stack' }
          })
        )
      ).rejects.toBeDefined();

      expect(notificationService.error).toHaveBeenCalled();
      for (const [message] of notificationService.error.mock.calls) {
        expect(message).not.toContain('internalTrace');
        expect(message).not.toContain('stack');
      }
    });

    it.each([
      [{ error: 'TOKEN_INVALID', message: 'Invalid token signature' }, 'Invalid token signature'],
      [{ error: 'TOKEN_EXPIRED', message: 'Token has expired' }, 'Token has expired'],
      [{ error: 'FORBIDDEN', message: 'Access denied' }, 'Access denied'],
      [{ error: 'INSUFFICIENT_ROLES', message: 'You lack required permissions' }, 'You lack required permissions'],
      [{ error: 'AUTH_SERVICE_UNAVAILABLE', message: 'Auth service unavailable' }, 'Auth service unavailable'],
      [{ error: 'PROVISIONING_FAILED', message: 'User provisioning failed' }, 'User provisioning failed'],
      [{ foo: 'bar' }, 'An error occurred'],
      [null, 'An error occurred'],
      [{ message: 'Some error' }, 'Some error'],
      [{ error: 'TOKEN_INVALID' }, 'Your session is invalid. Please log in again.']
    ])('maps %j onto %j', async (errorResponse, expectedMessage) => {
      await expect(handleResponseError(createErrorResponse(403, errorResponse))).rejects.toBeDefined();

      expect(notificationService.error).toHaveBeenCalledWith(expectedMessage);
    });
  });
});
<<<<<<< HEAD

describe('the scoped silence (#2728)', () => {
  let handleResponseError;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSigninSilent.mockReset();
    mockGetAccessToken.mockReset();
    mockGetUser.mockReset();
    mockAxiosInstance.mockReset();
    createAxiosInstance();
    handleResponseError = mockAxiosInstance.interceptors.response.use.mock.calls[0][1];
  });

  it('silences only the statuses named in silentStatuses', async () => {
    await expect(
      handleResponseError(createErrorResponse(404, { message: 'gone' }, { silentStatuses: [404] }))
    ).rejects.toBeDefined();
    expect(notificationService.error).not.toHaveBeenCalled();

    await expect(
      handleResponseError(createErrorResponse(500, { message: 'broken' }, { silentStatuses: [404] }))
    ).rejects.toBeDefined();
    expect(notificationService.error).toHaveBeenCalledWith('broken');
  });

  it('silent: true still silences every status when both options are passed', async () => {
    await expect(
      handleResponseError(createErrorResponse(500, { message: 'broken' }, { silent: true, silentStatuses: [404] }))
    ).rejects.toBeDefined();
    expect(notificationService.error).not.toHaveBeenCalled();
  });
});

describe('httpErrorStatus / httpErrorBody', () => {
  it('reads the status and body from the adapter envelope', () => {
    expect(httpErrorStatus({ status: 404, data: { a: 1 } })).toBe(404);
    expect(httpErrorBody({ status: 404, data: { a: 1 } })).toEqual({ a: 1 });
  });

  it('reads the status and body from a raw axios error', () => {
    expect(httpErrorStatus({ response: { status: 502, data: 'x' } })).toBe(502);
    expect(httpErrorBody({ response: { status: 502, data: 'x' } })).toBe('x');
  });

  it('prefers the envelope when a rejection carries both shapes', () => {
    expect(httpErrorStatus({ status: 404, response: { status: 500 } })).toBe(404);
  });

  it('returns null (not undefined, not 0) when no status is present', () => {
    expect(httpErrorStatus({})).toBeNull();
    expect(httpErrorStatus(null)).toBeNull();
  });

  it('keeps status 0 (network error) as a real status', () => {
    expect(httpErrorStatus({ status: 0 })).toBe(0);
  });

  it('returns null body when none is present', () => {
    expect(httpErrorBody({ status: 404 })).toBeNull();
  });
});
=======
>>>>>>> origin/main
