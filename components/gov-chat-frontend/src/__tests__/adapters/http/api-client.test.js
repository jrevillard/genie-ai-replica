'use strict';

import { createApiClient } from '@/adapters/http/api-client';
import { joinEndpoint, resolveApiBaseUrl } from '@/adapters/http/base-url';
import { assertApiClient } from '@/ports/api-client';

function fakeAxios() {
  return {
    get: jest.fn().mockResolvedValue({ data: {}, status: 200 }),
    post: jest.fn().mockResolvedValue({ data: {}, status: 200 }),
    put: jest.fn().mockResolvedValue({ data: {}, status: 200 }),
    patch: jest.fn().mockResolvedValue({ data: {}, status: 200 }),
    delete: jest.fn().mockResolvedValue({ data: {}, status: 200 })
  };
}

describe('api-client adapter', () => {
  let axiosInstance;
  let apiClient;

  beforeEach(() => {
    axiosInstance = fakeAxios();
    apiClient = createApiClient({ axiosInstance, baseUrl: 'https://api.example.com/api' });
  });

  it('reads a resource with the query bag as params', async () => {
    await apiClient.read('users', { locale: 'en' });

    expect(axiosInstance.get).toHaveBeenCalledWith('https://api.example.com/api/users', {
      params: { locale: 'en' }
    });
  });

  it('reads with the {params} form and keeps transport options', async () => {
    await apiClient.read('users', { params: { locale: 'fr' } }, { timeout: 15000 });

    expect(axiosInstance.get).toHaveBeenCalledWith('https://api.example.com/api/users', {
      timeout: 15000,
      params: { locale: 'fr' }
    });
  });

  it('lets the options slot carry params, over the query bag', async () => {
    await apiClient.read('users', { locale: 'en' }, { params: { page: 2 }, silent: true });

    expect(axiosInstance.get).toHaveBeenCalledWith('https://api.example.com/api/users', {
      params: { page: 2 },
      silent: true
    });
  });

  it('lets the options slot carry params over the {params} form too', async () => {
    await apiClient.read('users', { params: { a: 1 } }, { params: { b: 2 } });

    expect(axiosInstance.get).toHaveBeenCalledWith('https://api.example.com/api/users', {
      params: { b: 2 }
    });
  });

  it('forwards a falsy options.params verbatim instead of falling to the query bag', async () => {
    await apiClient.read('users', { locale: 'en' }, { params: '' });

    expect(axiosInstance.get).toHaveBeenCalledWith('https://api.example.com/api/users', {
      params: ''
    });
  });

  it('falls through to the query bag when the options slot carries no params', async () => {
    await apiClient.read('users', { locale: 'en' }, {});

    expect(axiosInstance.get).toHaveBeenCalledWith('https://api.example.com/api/users', {
      params: { locale: 'en' }
    });
  });

  it('degrades an explicit null query to no params', async () => {
    await apiClient.read('users', null);

    expect(axiosInstance.get).toHaveBeenCalledWith('https://api.example.com/api/users', {
      params: null
    });
  });

  it('lets the options slot carry params even when the query bag is null', async () => {
    await apiClient.read('users', null, { params: { page: 2 } });

    expect(axiosInstance.get).toHaveBeenCalledWith('https://api.example.com/api/users', {
      params: { page: 2 }
    });
  });

  it('creates a resource at the base URL', async () => {
    await apiClient.create('queries', { text: 'hi' }, { headers: { 'X-Test': '1' } });

    expect(axiosInstance.post).toHaveBeenCalledWith(
      'https://api.example.com/api/queries',
      { text: 'hi' },
      { headers: { 'X-Test': '1' } }
    );
  });

  it('replaces, amends and removes a resource', async () => {
    await apiClient.replace('users/1', { name: 'A' });
    await apiClient.amend('users/1', { name: 'B' });
    await apiClient.remove('users/1', { silent: true });

    expect(axiosInstance.put).toHaveBeenCalledWith('https://api.example.com/api/users/1', { name: 'A' }, {});
    expect(axiosInstance.patch).toHaveBeenCalledWith('https://api.example.com/api/users/1', { name: 'B' }, {});
    expect(axiosInstance.delete).toHaveBeenCalledWith('https://api.example.com/api/users/1', { silent: true });
  });

  it('builds a link URL for a path the browser follows itself', () => {
    expect(apiClient.urlFor('/files/123/preview')).toBe('https://api.example.com/api/files/123/preview');
  });
});

describe('base URL resolution', () => {
  const originalConfig = window.APP_CONFIG;
  const originalEnv = process.env.VUE_APP_API_URL;

  afterEach(() => {
    window.APP_CONFIG = originalConfig;
    if (originalEnv === undefined) {
      delete process.env.VUE_APP_API_URL;
    } else {
      process.env.VUE_APP_API_URL = originalEnv;
    }
  });

  it('reads the runtime configuration first', () => {
    window.APP_CONFIG = { apiUrl: 'https://runtime.example/api' };
    process.env.VUE_APP_API_URL = 'https://build.example/api';

    expect(resolveApiBaseUrl()).toBe('https://runtime.example/api');
  });

  it('falls back to the build-time variable', () => {
    window.APP_CONFIG = {};
    process.env.VUE_APP_API_URL = 'https://build.example/api';

    expect(resolveApiBaseUrl()).toBe('https://build.example/api');
  });

  it('keeps the dev-server default when nothing is configured', () => {
    window.APP_CONFIG = {};
    delete process.env.VUE_APP_API_URL;

    expect(resolveApiBaseUrl()).toBe('http://localhost:3000/api');
  });

  it('joins endpoints tolerating slashes on either side', () => {
    expect(joinEndpoint('https://api.example/api', 'users')).toBe('https://api.example/api/users');
    expect(joinEndpoint('https://api.example/api/', '/users')).toBe('https://api.example/api/users');
    expect(joinEndpoint('https://api.example/api', '')).toBe('https://api.example/api');
  });
});

describe('assertApiClient', () => {
  it('returns the connector when every capability is present', () => {
    const client = { read: jest.fn(), create: jest.fn() };

    expect(assertApiClient(client, ['read', 'create'])).toBe(client);
  });

  it.each([
    ['a client missing a method', { read: jest.fn() }, 'amend'],
    ['no client at all', undefined, 'read']
  ])('names the missing capability in a TypeError for %s', (_, client, missing) => {
    expect(() => assertApiClient(client, ['read', 'amend'])).toThrow(
      new TypeError(`The injected api client is missing the "${missing}" capability`)
    );
  });
});
