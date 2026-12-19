'use strict';
<<<<<<< HEAD
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suite for the Keycloak Admin transport (#2899). The contract the
// domain rides: the bearer injection on every call, the ONE refresh-retry
// on a 401 (the minter invalidated so the replay mints fresh), the {ok,
// status, text} envelope (HTTP status errors DO NOT reject — reading them
// is the domain's policy), the 502 on a failed mint, and invalidateTokenCache
// reaching the lazily-built minter.
const { createKeycloakAdmin } = require('../../src/adapters/http/keycloak-admin');

const CONSTS = { keycloakUrl: 'https://kc.example', keycloakRealm: 'genie', clientId: 'cid', clientSecret: 'sec' };

function makeDeps() {
  const logger = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
  const minter = { getToken: jest.fn(async () => 'tok-1'), invalidate: jest.fn() };
  const createMinter = jest.fn(() => minter);
  const fetchImpl = jest.fn();
  return {
    logger,
    minter,
    createMinter,
    fetchImpl,
    deps: { fetchImpl, createMinter, logger, consts: CONSTS }
  };
}

function responseOf(status, bodyText) {
  return { ok: status < 400, status, text: async () => bodyText };
}

describe('adapters/http keycloak-admin', () => {
  test('call injects the bearer + JSON headers and answers the {ok, status, text} envelope', async () => {
    const { fetchImpl, deps } = makeDeps();
    fetchImpl.mockResolvedValue(responseOf(200, '{"ok":true}'));
    const port = createKeycloakAdmin(deps);
    const out = await port.call('get', '/users?first=0');
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://kc.example/admin/realms/genie/users?first=0',
      expect.objectContaining({
        method: 'get',
        headers: { Authorization: 'Bearer tok-1', 'Content-Type': 'application/json' }
      })
    );
    expect(out.ok).toBe(true);
    expect(out.status).toBe(200);
    expect(await out.text()).toBe('{"ok":true}');
  });

  test('a body is JSON-serialized onto the request', async () => {
    const { fetchImpl, deps } = makeDeps();
    fetchImpl.mockResolvedValue(responseOf(204, ''));
    const port = createKeycloakAdmin(deps);
    await port.call('put', '/users/abc', { firstName: 'A' });
    const [, options] = fetchImpl.mock.calls[0];
    expect(options.body).toBe(JSON.stringify({ firstName: 'A' }));
    expect(options.method).toBe('put');
  });

  test('a 401 invalidates the minter and retries ONCE with a fresh token', async () => {
    const { fetchImpl, minter, deps } = makeDeps();
    minter.getToken.mockResolvedValueOnce('stale').mockResolvedValueOnce('fresh');
    fetchImpl.mockResolvedValueOnce(responseOf(401, 'expired')).mockResolvedValueOnce(responseOf(200, '{"fine":1}'));
    const port = createKeycloakAdmin(deps);
    const out = await port.call('get', '/groups');
    expect(minter.invalidate).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [, retryOptions] = fetchImpl.mock.calls[1];
    expect(retryOptions.headers.Authorization).toBe('Bearer fresh');
    expect(out.status).toBe(200);
  });

  test('a 401 on the RETRY is answered as-is (no infinite loop)', async () => {
    const { fetchImpl, minter, deps } = makeDeps();
    minter.getToken.mockResolvedValue('always-stale');
    fetchImpl.mockResolvedValue(responseOf(401, 'expired'));
    const port = createKeycloakAdmin(deps);
    const out = await port.call('get', '/groups');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(out.status).toBe(401);
  });

  test('a failed mint surfaces as the historical 502', async () => {
    const { minter, deps } = makeDeps();
    minter.getToken.mockRejectedValue(new Error('all endpoints failed: ECONNREFUSED'));
    const port = createKeycloakAdmin(deps);
    await expect(port.call('get', '/users')).rejects.toMatchObject({
      statusCode: 502,
      message: expect.stringContaining('service account token failed')
    });
  });

  test('invalidateTokenCache reaches the lazily-built minter (no-op before first use)', async () => {
    const { fetchImpl, minter, deps } = makeDeps();
    fetchImpl.mockResolvedValue(responseOf(200, '{}'));
    const port = createKeycloakAdmin(deps);
    port.invalidateTokenCache(); // no minter yet — must not throw or build one
    expect(minter.invalidate).not.toHaveBeenCalled();
    expect(deps.createMinter).not.toHaveBeenCalled();
    await port.call('get', '/x');
    port.invalidateTokenCache();
    expect(minter.invalidate).toHaveBeenCalledTimes(1);
  });
=======
// The Keycloak Admin transport: bearer injection, the reduced response shape,
// the single 401 refresh-retry, the 502 mint failure, and the lazy minter.
const { createKeycloakAdmin } = require('../../src/adapters/http/keycloak-admin');

const CONSTS = { keycloakUrl: 'https://kc', keycloakRealm: 'genie', clientId: 'cid', clientSecret: 'sec' };

function makeMinter(tokens = ['t1', 't2']) {
  let i = 0;
  return {
    getToken: jest.fn(async () => tokens[Math.min(i++, tokens.length - 1)]),
    invalidate: jest.fn()
  };
}

function fakeFetch(responses) {
  const calls = [];
  let i = 0;
  const impl = jest.fn(async (url, options) => {
    calls.push({ url, options });
    const r = responses[Math.min(i++, responses.length - 1)];
    return { ok: r.ok ?? true, status: r.status ?? 200, text: async () => r.body ?? '' };
  });
  return { impl, calls };
}

test('call injects the bearer, serializes the body, and returns the reduced shape', async () => {
  const minter = makeMinter();
  const fetch = fakeFetch([{ ok: true, status: 200, body: '{"a":1}' }]);
  const admin = createKeycloakAdmin({
    fetchImpl: fetch.impl,
    createMinter: () => minter,
    logger: { error: jest.fn() },
    consts: CONSTS
  });
  const res = await admin.call('POST', '/users', { name: 'x' });
  expect(res).toEqual({ ok: true, status: 200, text: expect.any(Function) });
  expect(await res.text()).toBe('{"a":1}');
  const [{ url, options }] = fetch.calls;
  expect(url).toBe('https://kc/admin/realms/genie/users');
  expect(options.headers.Authorization).toBe('Bearer t1');
  expect(options.body).toBe(JSON.stringify({ name: 'x' }));
});

test('a 401 retries ONCE after invalidating the minter, then gives up', async () => {
  const minter = makeMinter();
  const fetch = fakeFetch([{ status: 401 }, { status: 401 }, { status: 200 }]);
  const admin = createKeycloakAdmin({
    fetchImpl: fetch.impl,
    createMinter: () => minter,
    logger: { error: jest.fn() },
    consts: CONSTS
  });
  const res = await admin.call('GET', '/x');
  expect(res.status).toBe(401); // the second 401 is returned, not retried again
  expect(minter.invalidate).toHaveBeenCalledTimes(1);
  expect(fetch.calls).toHaveLength(2);
  expect(fetch.calls[1].options.headers.Authorization).toBe('Bearer t2'); // the replay mints FRESH
});

test('a mint failure is the historical 502, logged', async () => {
  const logger = { error: jest.fn() };
  const admin = createKeycloakAdmin({
    fetchImpl: jest.fn(),
    createMinter: () => ({
      getToken: async () => {
        throw new Error('no endpoint answered');
      },
      invalidate: jest.fn()
    }),
    logger,
    consts: CONSTS
  });
  await expect(admin.call('GET', '/x')).rejects.toMatchObject({ statusCode: 502 });
  expect(logger.error).toHaveBeenCalled();
});

test('the minter is built LAZILY, once, and invalidateTokenCache reaches it', async () => {
  const minter = makeMinter();
  const createMinter = jest.fn(() => minter);
  const admin = createKeycloakAdmin({
    fetchImpl: fakeFetch([{}]).impl,
    createMinter,
    logger: { error: jest.fn() },
    consts: CONSTS
  });
  expect(createMinter).not.toHaveBeenCalled();
  admin.invalidateTokenCache(); // nothing built yet - must not throw
  expect(createMinter).not.toHaveBeenCalled();
  await admin.call('GET', '/x');
  await admin.call('GET', '/x');
  expect(createMinter).toHaveBeenCalledTimes(1);
  admin.invalidateTokenCache();
  expect(minter.invalidate).toHaveBeenCalledTimes(1);
});

test('a null body is not sent, and a 404 is returned (the domain decides)', async () => {
  const fetch = fakeFetch([{ ok: false, status: 404, body: 'not found' }]);
  const admin = createKeycloakAdmin({
    fetchImpl: fetch.impl,
    createMinter: () => makeMinter(),
    logger: { error: jest.fn() },
    consts: CONSTS
  });
  const res = await admin.call('GET', '/missing');
  expect(res.status).toBe(404);
  expect(fetch.calls[0].options.body).toBeUndefined();
>>>>>>> origin/main
});
