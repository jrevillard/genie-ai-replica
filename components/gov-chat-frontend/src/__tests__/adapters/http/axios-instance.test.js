'use strict';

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

const mockAxiosInstance = {
  defaults: { headers: { common: {} } },
  interceptors: {
    request: { use: jest.fn() },
    response: { use: jest.fn() }
  }
};

jest.mock('axios', () => ({
  __esModule: true,
  default: { create: jest.fn(() => mockAxiosInstance) }
}));

import { createAxiosInstance, handleResponseError, parseAuthError } from '@/adapters/http/axios-instance';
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
  it('registers the auth and error interceptors and the JSON content type', () => {
    const instance = createAxiosInstance();

    expect(instance).toBe(mockAxiosInstance);
    expect(mockAxiosInstance.defaults.headers.common['Content-Type']).toBe('application/json');
    expect(mockAxiosInstance.interceptors.request.use).toHaveBeenCalledTimes(1);
    expect(mockAxiosInstance.interceptors.response.use).toHaveBeenCalledTimes(1);
  });

  describe('request interceptor', () => {
    let addAccessToken;

    beforeEach(() => {
      jest.clearAllMocks();
      createAxiosInstance();
      addAccessToken = mockAxiosInstance.interceptors.request.use.mock.calls[0][0];
    });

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
});

describe('handleResponseError', () => {
  let retry;

  beforeEach(() => {
    jest.clearAllMocks();
    retry = jest.fn().mockResolvedValue({ data: { success: true } });
  });

  it('refreshes the token once on a 401 and retries with it', async () => {
    mockSigninSilent.mockResolvedValue({ access_token: 'refreshed-token' });
    const originalRequest = { headers: {} };

    const result = await handleResponseError(createErrorResponse(401, {}, originalRequest), retry);

    expect(mockSigninSilent).toHaveBeenCalledTimes(1);
    expect(originalRequest.headers.Authorization).toBe('Bearer refreshed-token');
    expect(retry).toHaveBeenCalledWith(originalRequest);
    expect(result.data).toEqual({ success: true });
  });

  it('does not retry more than once', async () => {
    const error = createErrorResponse(401, {}, { headers: {}, _retryCount: 1 });

    await expect(handleResponseError(error, retry)).rejects.toMatchObject({ status: 401 });
    expect(mockSigninSilent).not.toHaveBeenCalled();
  });

  it('escalates when the retry rejects with an envelope-shaped 401', async () => {
    mockGetUser.mockResolvedValue(null);
    mockSigninSilent.mockResolvedValue({ access_token: 'refreshed-token' });
    retry.mockRejectedValueOnce(createEnvelopeError(401, { message: 'session expired' }));

    await expect(handleResponseError(createErrorResponse(401, { message: 'first 401' }), retry)).rejects.toMatchObject({
      status: 401
    });

    expect(mockGetUser).toHaveBeenCalledTimes(1);
    expect(mockLogin).toHaveBeenCalled();
  });

  it('surfaces an envelope-shaped 502 retry verbatim without escalating', async () => {
    mockSigninSilent.mockResolvedValue({ access_token: 'refreshed-token' });
    const gatewayBlip = createEnvelopeError(502, { message: 'gateway blip' });
    retry.mockRejectedValueOnce(gatewayBlip);

    await expect(handleResponseError(createErrorResponse(401), retry)).rejects.toBe(gatewayBlip);

    expect(mockGetUser).not.toHaveBeenCalled();
    expect(mockLogin).not.toHaveBeenCalled();
  });

  it('logs in when the refresh yields no token and the stored session is gone', async () => {
    mockSigninSilent.mockResolvedValue(null);
    mockGetUser.mockResolvedValue({ expired: true });

    await expect(handleResponseError(createErrorResponse(401), retry)).rejects.toMatchObject({ status: 401 });

    expect(mockLogin).toHaveBeenCalled();
  });

  it('keeps the 401 envelope when the escalation itself fails', async () => {
    mockSigninSilent.mockResolvedValue(null);
    mockGetUser.mockRejectedValue(new Error('storage unavailable'));

    await expect(
      handleResponseError(createErrorResponse(401, { message: 'session expired' }), retry)
    ).rejects.toMatchObject({
      status: 401,
      statusText: 'Unauthorized',
      data: { message: 'session expired' }
    });
  });

  it('does not refresh on a non-401 error', async () => {
    await expect(
      handleResponseError(createErrorResponse(403, { error: 'INSUFFICIENT_ROLES' }), retry)
    ).rejects.toBeDefined();

    expect(mockSigninSilent).not.toHaveBeenCalled();
    expect(mockLogin).not.toHaveBeenCalled();
  });

  it('rejects a network failure with the status-0 envelope', async () => {
    const error = new Error('Network Error');
    error.request = {};

    await expect(handleResponseError(error, retry)).rejects.toEqual({
      status: 0,
      message: 'Network error. Please check your connection.'
    });
  });
});

describe('error notifications', () => {
  let retry;

  beforeEach(() => {
    jest.clearAllMocks();
    retry = jest.fn();
  });

  it('announces the backend message for a non-401 error', async () => {
    await expect(
      handleResponseError(createErrorResponse(404, { message: 'Crawl job not found' }), retry)
    ).rejects.toBeDefined();

    expect(notificationService.error).toHaveBeenCalledWith('Crawl job not found');
  });

  it('stays silent when the caller asked for it', async () => {
    const error = createErrorResponse(404, { message: 'Crawl job not found' }, { silent: true });

    await expect(handleResponseError(error, retry)).rejects.toBeDefined();

    expect(notificationService.error).not.toHaveBeenCalled();
  });

  it('never exposes the details field', async () => {
    await expect(
      handleResponseError(
        createErrorResponse(403, { error: 'FORBIDDEN', message: 'Access denied', details: { internalTrace: 'stack' } }),
        retry
      )
    ).rejects.toBeDefined();

    expect(notificationService.error).toHaveBeenCalled();
    for (const [message] of notificationService.error.mock.calls) {
      expect(message).not.toContain('internalTrace');
      expect(message).not.toContain('stack');
    }
  });
});

describe('parseAuthError', () => {
  it.each([
    [
      { error: 'TOKEN_INVALID', message: 'Invalid token signature' },
      { code: 'TOKEN_INVALID', message: 'Invalid token signature' }
    ],
    [
      { error: 'TOKEN_EXPIRED', message: 'Token has expired' },
      { code: 'TOKEN_EXPIRED', message: 'Token has expired' }
    ],
    [
      { error: 'FORBIDDEN', message: 'Access denied' },
      { code: 'FORBIDDEN', message: 'Access denied' }
    ],
    [
      { error: 'INSUFFICIENT_ROLES', message: 'You lack required permissions' },
      { code: 'INSUFFICIENT_ROLES', message: 'You lack required permissions' }
    ],
    [
      { error: 'AUTH_SERVICE_UNAVAILABLE', message: 'Auth service unavailable' },
      { code: 'AUTH_SERVICE_UNAVAILABLE', message: 'Auth service unavailable' }
    ],
    [
      { error: 'PROVISIONING_FAILED', message: 'User provisioning failed' },
      { code: 'PROVISIONING_FAILED', message: 'User provisioning failed' }
    ],
    [{ foo: 'bar' }, { code: 'UNKNOWN_ERROR', message: 'An error occurred' }],
    [null, { code: 'UNKNOWN_ERROR', message: 'An error occurred' }],
    [{ message: 'Some error' }, { code: 'UNKNOWN_ERROR', message: 'Some error' }],
    [{ error: 'TOKEN_INVALID' }, { code: 'TOKEN_INVALID', message: 'Your session is invalid. Please log in again.' }]
  ])('parses %j', (errorResponse, expected) => {
    expect(parseAuthError(errorResponse)).toEqual(expected);
  });

  it('never includes the details field', () => {
    const result = parseAuthError({ error: 'TOKEN_INVALID', message: 'Invalid', details: { sensitive: 'data' } });

    expect(result).not.toHaveProperty('details');
  });
});
