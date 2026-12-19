'use strict';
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

  test('the credential defaults are okf-server / empty', async () => {
    const { axiosImpl, deps } = makeDeps({});
    axiosImpl.post.mockResolvedValue({ data: { access_token: 'tok' } });
    const port = createTokenTransport(deps);
    await port.mintAt('http://kc/token');
    const [, body] = axiosImpl.post.mock.calls[0];
    expect(body.get('client_id')).toBe('okf-server');
    expect(body.get('client_secret')).toBe('');
  });

  test('mintAt refuses a payload without access_token', async () => {
    const { axiosImpl, deps } = makeDeps({});
    axiosImpl.post.mockResolvedValue({ data: { error: 'invalid_grant' } });
    const port = createTokenTransport(deps);
    await expect(port.mintAt('http://kc/token')).rejects.toThrow('response missing access_token');
  });

  test('the skip-verify agent rides ONLY an https endpoint when the env asks', async () => {
    for (const env of [{ KEYCLOAK_SSL_SKIP_VERIFY: '1' }, { NODE_TLS_REJECT_UNAUTHORIZED: '0' }]) {
      const { axiosImpl, httpsAgentFactory, deps } = makeDeps(env);
      axiosImpl.post.mockResolvedValue({ data: { access_token: 't' } });
      const port = createTokenTransport(deps);
      await port.mintAt('https://kc.example/realms/genie/token');
      expect(httpsAgentFactory).toHaveBeenCalledWith({ rejectUnauthorized: false });
      expect(axiosImpl.post.mock.calls[0][2].httpsAgent).toEqual({ agent: true, rejectUnauthorized: false });
      // plain http never builds an agent
      httpsAgentFactory.mockClear();
      await port.mintAt('http://kc/token');
      expect(httpsAgentFactory).not.toHaveBeenCalled();
    }
    // https without a hatch: no agent either
    const { axiosImpl, httpsAgentFactory, deps } = makeDeps({});
    axiosImpl.post.mockResolvedValue({ data: { access_token: 't' } });
    const port = createTokenTransport(deps);
    await port.mintAt('https://kc/token');
    expect(httpsAgentFactory).not.toHaveBeenCalled();
    expect(axiosImpl.post.mock.calls[0][2].httpsAgent).toBeUndefined();
  });

  test('request routes the verbs: get/delete carry the opts, the writing verbs carry the body', async () => {
    const { axiosImpl, deps } = makeDeps({});
    const port = createTokenTransport(deps);
    await port.request('get', 'http://x/1', { body: 'ignored' }, { headers: {} });
    expect(axiosImpl.get).toHaveBeenCalledWith('http://x/1', { headers: {} });
    await port.request('delete', 'http://x/1', null, { q: 1 });
    expect(axiosImpl.delete).toHaveBeenCalledWith('http://x/1', { q: 1 });
    await port.request('patch', 'http://x/1', { p: 1 }, { t: 1 });
    expect(axiosImpl.patch).toHaveBeenCalledWith('http://x/1', { p: 1 }, { t: 1 });
    await port.request('post', 'http://x/1', { a: 1 }, { t: 2 });
    expect(axiosImpl.post).toHaveBeenCalledWith('http://x/1', { a: 1 }, { t: 2 });
  });
});
