// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Seam tests for the keycloak-access factory
// (src/domain/keycloak-access/service.js). The negative-cache behaviour
// (hit / grant-invalidation / partial-404 / in-flight race) is covered
// through the shim by __tests__/keycloak-access-unit.test.js; these pin
// the factory contracts nothing else covers: the TTL EXPIRY path (a
// negative entry ages out and the next lookup goes LIVE again — the
// session-TTL bound that lets a role created OUTSIDE this server be
// picked up), and the full export surface the callers consume.

const { createKeycloakAccess } = require('../../src/domain/keycloak-access/service');

const CONSTS = {
  keycloakUrl: 'https://kc.example',
  keycloakRealm: 'genie',
  clientId: 'genie-proxy-client',
  clientSecret: 'secret'
};

function makeDeps(overrides = {}) {
  const deps = {
<<<<<<< HEAD
    // The FULL keycloak-admin port (#2903: the domain asserts PORT_MEMBERS,
    // which the port file owns — invalidateTokenCache is the guarded
    // invalidation hand the service calls, service.js's negative-cache
    // grant path).
=======
>>>>>>> origin/main
    admin: {
      call: jest.fn(async () => ({ ok: false, status: 404, text: async () => 'not found' })),
      invalidateTokenCache: jest.fn()
    },
    logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
    consts: CONSTS,
    clockNow: () => 1_000_000
  };
  return { ...deps, ...overrides };
}

describe('keycloak-access factory', () => {
  test('exposes the full surface the callers consume', () => {
    const svc = createKeycloakAccess(makeDeps());
    for (const name of [
      'isConfigured',
      'findUserByUsername',
      'searchUsers',
      'searchGroups',
      'countUsers',
      'usersMatching',
      'usersWithAttribute',
      'ensureRole',
      'groupRealmRoles',
      'groupMembers',
      'ensureGroup',
      'findGroupByName',
      'setGroupRole',
      'roleMembers',
      'userScopes',
      'setUserScopes',
      '_clearTokenCache',
      '_resetRoleCache',
      'MISSING_ROLE_TTL_MS'
    ]) {
      expect(svc[name]).toBeDefined();
    }
    expect(svc.MISSING_ROLE_TTL_MS).toBe(30 * 60 * 1000);
  });

  test('a negative entry AGES OUT: after the session TTL the lookup goes LIVE again', async () => {
    const deps = makeDeps();
    let now = 1_000_000;
    const svc = createKeycloakAccess({ ...deps, clockNow: () => now });
    // seed: both member listings 404 → the role is negative-cached
    await svc.roleMembers('okf:t:r-1:read');
    const callsAfterSeed = deps.admin.call.mock.calls.length;
    expect(callsAfterSeed).toBeGreaterThan(0);
    // inside the TTL: answered from the cache, NO admin calls
    await svc.roleMembers('okf:t:r-1:read');
    expect(deps.admin.call.mock.calls.length).toBe(callsAfterSeed);
    // age past the 30-minute session TTL: the cache entry is gone
    now += 30 * 60 * 1000 + 1;
    await svc.roleMembers('okf:t:r-1:read');
    expect(deps.admin.call.mock.calls.length).toBeGreaterThan(callsAfterSeed);
    // and still-404 legs re-cache the fact
    await svc.roleMembers('okf:t:r-1:read');
    expect(deps.admin.call.mock.calls.length).toBe(callsAfterSeed * 2);
  });

  test('isConfigured reads the injected consts (all four present)', () => {
    expect(createKeycloakAccess(makeDeps()).isConfigured()).toBe(true);
    expect(createKeycloakAccess(makeDeps({ consts: { ...CONSTS, clientSecret: '' } })).isConfigured()).toBe(false);
    expect(createKeycloakAccess(makeDeps({ consts: { ...CONSTS, keycloakUrl: undefined } })).isConfigured()).toBe(
      false
    );
  });
});
