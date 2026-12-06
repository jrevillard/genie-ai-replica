'use strict';

// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2369 — the BFF's service-token minter for the agent leg
// (client_credentials for the dedicated backend-agent-client, cached).
// Red-green: FAILS before services/agent-service-token.js exists.

jest.mock('axios');
const axios = require('axios');
axios.post = jest.fn();

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
}));

const { getServiceToken, isConfigured, _resetForTesting } = require('../../services/agent-service-token');

describe('agent-service-token (the BFF→agent /v1/runs leg, #2369)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    _resetForTesting();
    delete process.env.KC_AGENT_CLIENT_ID;
    process.env.KC_AGENT_CLIENT_SECRET = 'test-agent-secret';
    delete process.env.KEYCLOAK_INTERNAL_URL;
    delete process.env.KEYCLOAK_PUBLIC_URL;
    delete process.env.KEYCLOAK_URL;
  });
  afterEach(() => {
    delete process.env.KC_AGENT_CLIENT_ID;
    delete process.env.KC_AGENT_CLIENT_SECRET;
    delete process.env.KEYCLOAK_INTERNAL_URL;
    delete process.env.KEYCLOAK_PUBLIC_URL;
    delete process.env.KEYCLOAK_URL;
  });

  test('mints client_credentials for backend-agent-client against the realm token endpoint', async () => {
    axios.post.mockResolvedValue({ data: { access_token: 'tok-1', expires_in: 300 } });
    const t = await getServiceToken();
    expect(t).toBe('tok-1');
    expect(axios.post).toHaveBeenCalledWith(
      expect.stringContaining('/realms/genie/protocol/openid-connect/token'),
      expect.any(URLSearchParams),
      expect.any(Object)
    );
    const body = axios.post.mock.calls[0][1];
    expect(body.get('grant_type')).toBe('client_credentials');
    expect(body.get('client_id')).toBe('backend-agent-client'); // the code default — no env needed
    expect(body.get('client_secret')).toBe('test-agent-secret');
  });

  test('caches: a second call within the expiry does NOT re-mint', async () => {
    axios.post.mockResolvedValue({ data: { access_token: 'tok-2', expires_in: 3600 } });
    await getServiceToken();
    await getServiceToken();
    expect(axios.post).toHaveBeenCalledTimes(1);
  });

  // #1636 (mint-first-public): the mint host stamps iss and the agent
  // service's validator accepts the deployment's issuer SET — the public
  // KEYCLOAK_URL mints first, the container-local internal host is the
  // failover (the okf-server minter's shape, mirrored).
  test('mints via the PUBLIC KEYCLOAK_URL first — internal is the FAILOVER (#1636)', async () => {
    process.env.KEYCLOAK_URL = 'https://192.168.18.16/auth';
    process.env.KEYCLOAK_INTERNAL_URL = 'http://keycloak:8080';
    axios.post.mockImplementation((url) =>
      url.startsWith('https://192.168.18.16/auth')
        ? Promise.reject(new Error('dead public route'))
        : Promise.resolve({ data: { access_token: 't-internal', expires_in: 3600 } })
    );
    const t = await getServiceToken();
    expect(t).toBe('t-internal');
    const urls = axios.post.mock.calls.map((c) => c[0]);
    expect(urls.filter((u) => u.includes('192.168.18.16')).length).toBe(1); // one dead public try
    expect(urls.some((u) => u.includes('http://keycloak:8080/realms/genie'))).toBe(true); // internal mints
  });

  test('unconfigured: no secret → null WITHOUT minting, one loud warning names the env (#2369 fail-closed downstream)', async () => {
    delete process.env.KC_AGENT_CLIENT_SECRET;
    const { logger } = require('../../../shared/lib/logger');
    expect(await getServiceToken()).toBeNull();
    expect(axios.post).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(/KC_AGENT_CLIENT_SECRET/);
    // once, not per call
    await getServiceToken();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  test('configured: isConfigured() reflects the secret, mint failure surfaces a clear error (no silent null)', async () => {
    expect(isConfigured()).toBe(true);
    delete process.env.KC_AGENT_CLIENT_SECRET;
    expect(isConfigured()).toBe(false);
    _resetForTesting();
    process.env.KC_AGENT_CLIENT_SECRET = 'test-agent-secret';
    axios.post.mockRejectedValue(new Error('401 invalid_client'));
    await expect(getServiceToken()).rejects.toThrow(/token/i);
  });
});
