'use strict';
<<<<<<< HEAD
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suite for the service-token transport (#2899). Pins the wire
// shapes the domain's retry-once and failover contracts ride on: the
// client-credentials mint body, the 5-second timeout (NOT the shared 10 s),
// the skip-verify agent only on https endpoints when the deployment asks
// for it, the missing-token refusal, and the verb routing of request().
const { createTokenTransport } = require('../../src/adapters/http/token-transport');

function makeDeps(env = {}) {
  const axiosImpl = { post: jest.fn(), get: jest.fn(), put: jest.fn(), delete: jest.fn(), patch: jest.fn() };
  const httpsAgentFactory = jest.fn((opts) => ({ agent: true, ...opts }));
  return { axiosImpl, httpsAgentFactory, deps: { axiosImpl, env, httpsAgentFactory } };
}

describe('adapters/http token-transport', () => {
  test('mintAt posts the client_credentials form with the injected env creds and a 5s timeout', async () => {
    const { axiosImpl, deps } = makeDeps({ KC_OKF_SERVER_CLIENT_ID: 'cid', KC_OKF_SERVER_CLIENT_SECRET: 'sec' });
    axiosImpl.post.mockResolvedValue({ data: { access_token: 'tok', expires_in: 300 } });
    const port = createTokenTransport(deps);
    const out = await port.mintAt('http://kc:8080/realms/genie/protocol/openid-connect/token');
    expect(out.access_token).toBe('tok');
    const [url, body, config] = axiosImpl.post.mock.calls[0];
    expect(url).toBe('http://kc:8080/realms/genie/protocol/openid-connect/token');
    expect(config.timeout).toBe(5000);
    expect(body.get('grant_type')).toBe('client_credentials');
    expect(body.get('client_id')).toBe('cid');
    expect(body.get('client_secret')).toBe('sec');
  });

  test('mintAt refuses a payload without access_token', async () => {
    const { axiosImpl, deps } = makeDeps({});
    axiosImpl.post.mockResolvedValue({ data: { error: 'invalid_grant' } });
    const port = createTokenTransport(deps);
    await expect(port.mintAt('http://kc/token')).rejects.toThrow('response missing access_token');
  });

  test('the skip-verify agent rides ONLY an https endpoint when the env asks', async () => {
    const { axiosImpl, httpsAgentFactory, deps } = makeDeps({ KEYCLOAK_SSL_SKIP_VERIFY: '1' });
    axiosImpl.post.mockResolvedValue({ data: { access_token: 't' } });
    const port = createTokenTransport(deps);
    await port.mintAt('https://kc.example/realms/genie/token');
    expect(httpsAgentFactory).toHaveBeenCalledWith({ rejectUnauthorized: false });
    // plain http never builds an agent
    httpsAgentFactory.mockClear();
    await port.mintAt('http://kc/token');
    expect(httpsAgentFactory).not.toHaveBeenCalled();
  });

  test('request routes the verbs: get/delete carry the opts, the writing verbs carry the body', async () => {
    const { axiosImpl, deps } = makeDeps({});
    const port = createTokenTransport(deps);
    await port.request('get', 'http://x/1', { body: 'ignored' }, { headers: {} });
    expect(axiosImpl.get).toHaveBeenCalledWith('http://x/1', { headers: {} });
    await port.request('delete', 'http://x/1', null, { q: 1 });
    expect(axiosImpl.delete).toHaveBeenCalledWith('http://x/1', { q: 1 });
    await port.request('post', 'http://x/1', { a: 1 }, { t: 2 });
    expect(axiosImpl.post).toHaveBeenCalledWith('http://x/1', { a: 1 }, { t: 2 });
  });
=======
// The service-token transport: the 5s mint timeout, the TLS skip-verify
// escape hatches, the credential defaults, and the verb dispatch.
const { createTokenTransport } = require('../../src/adapters/http/token-transport');

function fakeAxios(data = { access_token: 'tok' }) {
  const calls = [];
  const record =
    (name) =>
    async (...args) => {
      calls.push({ name, args });
      return { data };
    };
  return { calls, post: record('post'), get: record('get'), patch: record('patch'), delete: record('delete') };
}

test('mintAt posts client_credentials with the env credentials and a 5s timeout', async () => {
  const axiosImpl = fakeAxios();
  const t = createTokenTransport({
    axiosImpl,
    env: { KC_OKF_SERVER_CLIENT_ID: 'cid', KC_OKF_SERVER_CLIENT_SECRET: 'sec' },
    httpsAgentFactory: () => ({})
  });
  await expect(t.mintAt('http://kc/token')).resolves.toEqual({ access_token: 'tok' });
  const [{ args }] = axiosImpl.calls;
  expect(args[0]).toBe('http://kc/token');
  expect(args[1].get('client_id')).toBe('cid');
  expect(args[1].get('client_secret')).toBe('sec');
  expect(args[1].get('grant_type')).toBe('client_credentials');
  expect(args[2]).toEqual({ timeout: 5000 });
});

test('the credential defaults are okf-server / empty', async () => {
  const axiosImpl = fakeAxios();
  const t = createTokenTransport({ axiosImpl, env: {}, httpsAgentFactory: () => ({}) });
  await t.mintAt('http://kc/token');
  const [{ args }] = axiosImpl.calls;
  expect(args[1].get('client_id')).toBe('okf-server');
  expect(args[1].get('client_secret')).toBe('');
});

test('an https endpoint honours BOTH skip-verify hatches - and only over https', async () => {
  const mk = (env) => {
    const axiosImpl = fakeAxios();
    const factory = jest.fn(() => ({ agent: true }));
    const t = createTokenTransport({ axiosImpl, env, httpsAgentFactory: factory });
    return { axiosImpl, factory, t };
  };
  for (const env of [{ NODE_TLS_REJECT_UNAUTHORIZED: '0' }, { KEYCLOAK_SSL_SKIP_VERIFY: '1' }]) {
    const { axiosImpl, factory, t } = mk(env);
    await t.mintAt('https://kc/token');
    expect(factory).toHaveBeenCalledWith({ rejectUnauthorized: false });
    expect(axiosImpl.calls[0].args[2].httpsAgent).toEqual({ agent: true });
  }
  // plain http never gets an agent, even with the hatch set
  const { axiosImpl, factory, t } = mk({ KEYCLOAK_SSL_SKIP_VERIFY: '1' });
  await t.mintAt('http://kc/token');
  expect(factory).not.toHaveBeenCalled();
  expect(axiosImpl.calls[0].args[2].httpsAgent).toBeUndefined();
  // https without a hatch: no agent either
  const plain = mk({});
  await plain.t.mintAt('https://kc/token');
  expect(plain.factory).not.toHaveBeenCalled();
});

test('a mint response without access_token is a loud error', async () => {
  const t = createTokenTransport({
    axiosImpl: fakeAxios({}),
    env: {},
    httpsAgentFactory: () => ({})
  });
  await expect(t.mintAt('http://kc/token')).rejects.toThrow('response missing access_token');
});

test('request dispatches get/delete as (url, opts) and the others as (url, body, opts)', async () => {
  const axiosImpl = fakeAxios();
  const t = createTokenTransport({ axiosImpl, env: {}, httpsAgentFactory: () => ({}) });
  await t.request('get', 'u1', undefined, { o: 1 });
  await t.request('delete', 'u2', undefined, { o: 2 });
  await t.request('patch', 'u3', { b: 3 }, { o: 3 });
  await t.request('post', 'u4', { b: 4 }, { o: 4 });
  expect(axiosImpl.calls).toEqual([
    { name: 'get', args: ['u1', { o: 1 }] },
    { name: 'delete', args: ['u2', { o: 2 }] },
    { name: 'patch', args: ['u3', { b: 3 }, { o: 3 }] },
    { name: 'post', args: ['u4', { b: 4 }, { o: 4 }] }
  ]);
>>>>>>> origin/main
});
