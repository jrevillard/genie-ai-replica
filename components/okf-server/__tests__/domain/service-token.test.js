// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Seam tests for the service-token client factory
// (src/domain/service-token/client.js). The mint/cache/failover behaviour,
// the 401-retry verbs and the egress guard are covered through the shim by
// __tests__/service-token.test.js + __tests__/egress-ingress-contract.test.js;
// these pin the two factory contracts nothing else covers: the UNCONFIGURED
// path (no client secret → null + the ONE-TIME warning naming the env vars —
// a second call must not re-warn), and the endpoint-candidate list's exact
// precedence/dedup/normalisation shape (#1636: PUBLIC first, container-local
// failover, the browser alias LAST, the compose default as the floor).

const { createServiceTokenClient } = require('../../src/domain/service-token/client');

function makeDeps(overrides = {}) {
  const deps = {
    env: {
      KC_OKF_SERVER_CLIENT_ID: 'okf-server',
      KC_OKF_SERVER_CLIENT_SECRET: 'secret',
      KEYCLOAK_REALM: 'genie'
    },
    config: () => ({ documentRepository: { url: 'http://docrepo' }, dataprep: { url: 'http://dataprep' } }),
    logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
    createMinter: jest.fn(() => ({ getToken: jest.fn(async () => 'tok'), invalidate: jest.fn() })),
    transport: {
      mintAt: jest.fn(async () => ({ access_token: 'tok' })),
      request: jest.fn()
    }
  };
  return { ...deps, ...overrides };
}

describe('service-token client factory', () => {
  test('UNCONFIGURED: no client secret → getServiceToken resolves null', async () => {
    const deps = makeDeps({ env: { KC_OKF_SERVER_CLIENT_ID: 'okf-server' } });
    const client = createServiceTokenClient(deps);
    await expect(client.getServiceToken()).resolves.toBeNull();
    expect(deps.createMinter).not.toHaveBeenCalled();
  });

  test('UNCONFIGURED: the warning names the env vars and fires ONCE (the memo)', async () => {
    const deps = makeDeps({ env: { KC_OKF_SERVER_CLIENT_ID: 'okf-server' } });
    const client = createServiceTokenClient(deps);
    await client.getServiceToken();
    await client.getServiceToken();
    await client.getServiceToken();
    expect(deps.logger.warn).toHaveBeenCalledTimes(1);
    expect(String(deps.logger.warn.mock.calls[0][0])).toContain('KC_OKF_SERVER_CLIENT_SECRET');
    expect(String(deps.logger.warn.mock.calls[0][0])).toContain('KC_OKF_SERVER_CLIENT_ID');
  });

  test('endpoint candidates: PUBLIC-issuer precedence, dedup, trailing-slash strip, default floor (#1636)', () => {
    const deps = makeDeps({
      env: {
        KEYCLOAK_URL: 'https://kc.example/',
        KEYCLOAK_INTERNAL_URL: 'https://kc.example/', // duplicate after the slash strip
        KEYCLOAK_PUBLIC_URL: 'https://browser.example',
        KC_OKF_SERVER_CLIENT_ID: 'okf-server',
        KC_OKF_SERVER_CLIENT_SECRET: 's'
      }
    });
    const client = createServiceTokenClient(deps);
    const eps = client.tokenEndpointCandidates();
    // the compose default is the UNCONDITIONAL floor — always present
    expect(eps).toEqual([
      'https://kc.example/realms/genie/protocol/openid-connect/token',
      'https://browser.example/realms/genie/protocol/openid-connect/token',
      'http://keycloak:8080/realms/genie/protocol/openid-connect/token'
    ]);
    // tokenEndpoint() is the documented FIRST candidate
    expect(client.tokenEndpoint()).toBe(eps[0]);
  });

  test('endpoint candidates: the compose default floors an empty env', () => {
    const client = createServiceTokenClient(makeDeps({ env: {} }));
    expect(client.tokenEndpointCandidates()).toEqual([
      'http://keycloak:8080/realms/genie/protocol/openid-connect/token'
    ]);
  });

  test('tokenEndpointCandidates honors KEYCLOAK_REALM', () => {
    const deps = makeDeps({
      env: { KEYCLOAK_REALM: 'other', KC_OKF_SERVER_CLIENT_ID: 'x', KC_OKF_SERVER_CLIENT_SECRET: 's' }
    });
    const client = createServiceTokenClient(deps);
    expect(client.tokenEndpointCandidates()[0]).toContain('/realms/other/');
  });
});
