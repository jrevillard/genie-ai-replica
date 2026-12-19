'use strict';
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
});
