'use strict';
// The Keycloak Admin transport against a REAL HTTP server (real fetch, real
// sockets) - the bearer injection, the URL composition, the JSON body and the
// ONE refresh retry on a 401. No ArangoDB, so the suite runs everywhere; the
// minter is injected (its own contract is covered elsewhere).
const http = require('node:http');
const { createKeycloakAdmin } = require('../../src/adapters/http/keycloak-admin');

jest.setTimeout(30_000);

let server;
let baseUrl;
let requests;
let responder;

beforeAll(
  () =>
    new Promise((resolve) => {
      server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
          const { status, payload } = responder(requests.length);
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(payload === undefined ? '' : JSON.stringify(payload));
        });
      });
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    })
);
afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  requests = [];
  responder = () => ({ status: 200, payload: { ok: true } });
});

function makeAdmin() {
  let token = 'tok-1';
  const minter = {
    getToken: async () => token,
    invalidate: jest.fn(() => {
      token = 'tok-2';
    })
  };
  const createMinter = jest.fn(() => minter);
  const admin = createKeycloakAdmin({
    fetchImpl: fetch,
    createMinter,
    logger: { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} },
    consts: { keycloakUrl: baseUrl, keycloakRealm: 'test-realm', clientId: 'cid', clientSecret: 'sec' }
  });
  return { admin, minter, createMinter };
}

test('call composes the admin URL, injects the bearer and passes the body through', async () => {
  const { admin } = makeAdmin();
  const res = await admin.call('GET', '/users');
  expect(res.ok).toBe(true);
  expect(requests[0]).toMatchObject({ method: 'GET', url: '/admin/realms/test-realm/users', auth: 'Bearer tok-1' });
  expect(requests[0].body).toBe('');

  await admin.call('POST', '/users', { name: 'n' });
  expect(requests[1].method).toBe('POST');
  expect(JSON.parse(requests[1].body)).toEqual({ name: 'n' });
});

test('a 401 invalidates the cache and retries ONCE with a fresh token', async () => {
  responder = (n) => (n === 1 ? { status: 401 } : { status: 200, payload: { retried: true } });
  const { admin, minter } = makeAdmin();
  const res = await admin.call('GET', '/x');
  expect(res.ok).toBe(true);
  expect(res.status).toBe(200);
  expect(minter.invalidate).toHaveBeenCalledTimes(1);
  expect(requests.map((r) => r.auth)).toEqual(['Bearer tok-1', 'Bearer tok-2']);

  // an always-401 server sees exactly TWO requests: never a loop
  requests = [];
  responder = () => ({ status: 401 });
  const { admin: admin2 } = makeAdmin();
  await expect(admin2.call('GET', '/x')).resolves.toMatchObject({ ok: false, status: 401 });
  expect(requests).toHaveLength(2);
});

test('a non-ok status is returned, not thrown', async () => {
  responder = () => ({ status: 403, payload: { error: 'forbidden' } });
  const { admin } = makeAdmin();
  const res = await admin.call('GET', '/x');
  expect(res).toMatchObject({ ok: false, status: 403 });
  await expect(res.text()).resolves.toContain('forbidden');
});

test('invalidateTokenCache is a no-op before first use and invalidates after', async () => {
  const { admin, minter } = makeAdmin();
  admin.invalidateTokenCache(); // no minter yet: no throw
  expect(minter.invalidate).not.toHaveBeenCalled();
  await admin.call('GET', '/x');
  admin.invalidateTokenCache();
  expect(minter.invalidate).toHaveBeenCalledTimes(1);
});

test('a token failure is the 502 route contract', async () => {
  const admin = createKeycloakAdmin({
    fetchImpl: fetch,
    createMinter: () => ({ getToken: async () => Promise.reject(new Error('no endpoint')), invalidate: () => {} }),
    logger: { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} },
    consts: { keycloakUrl: baseUrl, keycloakRealm: 'r' }
  });
  await expect(admin.call('GET', '/x')).rejects.toMatchObject({ statusCode: 502 });
  expect(requests).toHaveLength(0);
});
