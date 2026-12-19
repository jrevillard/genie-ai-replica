'use strict';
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
});
