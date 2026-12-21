// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Unit tests for keycloak-access-service's HTTP seam — specifically the
// Keycloak response shapes that broke the grant-group path live (2026-10-17):
// POST /roles and POST /groups return 201 with an EMPTY body, and the old
// jsonOrThrow called r.json() on it ("Unexpected end of JSON input" → 500).

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));

const svc = require('../src/host/composition').keycloakAccess;

const realEnv = { ...process.env };

function respond(status, body) {
  const text = body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text)
  };
}

describe('keycloak-access-service HTTP seam', () => {
  const SCOPE = 'okf:t:r-unit:read';

  beforeEach(() => {
    process.env = { ...realEnv, KEYCLOAK_URL: 'http://kc:8080', KEYCLOAK_REALM: 'genie' };
    global.fetch = jest.fn();
    svc._clearTokenCache(); // module-level cache persists across tests — reset the fetch order
  });
  afterAll(() => {
    process.env = realEnv;
  });

  test('ensureRole survives the empty 201 Keycloak returns for POST /roles', async () => {
    global.fetch
      // token
      .mockResolvedValueOnce(respond(200, { access_token: 'tok' }))
      // role fetch → 404 (first grant for this repo)
      .mockResolvedValueOnce(respond(404, JSON.stringify({ error: 'Could not find role' })))
      // role create → 201 with EMPTY body (the trap)
      .mockResolvedValueOnce(respond(201, null))
      // role re-fetch → full representation
      .mockResolvedValueOnce(respond(200, { id: 'role-1', name: SCOPE }));

    const role = await svc.ensureRole(SCOPE);
    expect(role).toMatchObject({ id: 'role-1', name: SCOPE });
    const createCall = global.fetch.mock.calls[2];
    expect(createCall[1].method).toBe('POST');
    expect(createCall[0]).toContain('/roles');
  });

  test('ensureGroup survives the empty 201 Keycloak returns for POST /groups', async () => {
    global.fetch
      .mockResolvedValueOnce(respond(200, { access_token: 'tok' }))
      // group search → not found
      .mockResolvedValueOnce(respond(200, []))
      // group create → 201 EMPTY body
      .mockResolvedValueOnce(respond(201, null))
      // group re-search → found
      .mockResolvedValueOnce(respond(200, [{ id: 'g1', name: 'curators' }]));

    const grp = await svc.ensureGroup('curators');
    expect(grp).toMatchObject({ id: 'g1', name: 'curators' });
  });

  test('204 mapping writes still resolve to null (revoke path)', async () => {
    global.fetch.mockResolvedValueOnce(respond(200, { access_token: 'tok' })).mockResolvedValueOnce(respond(204, null));
    await expect(
      svc.setGroupRole({ id: 'g1', name: 'curators' }, { id: 'r1', name: SCOPE }, true)
    ).resolves.toBeUndefined();
  });

  // Live 2026-10-24: opening a repo's Access panel whose role was never
  // granted 404s BOTH member listings — the users leg threw and the panel
  // said "An error occurred". A role that does not exist has no members.
  test('roleMembers treats a MISSING role as empty members, not an error', async () => {
    svc._resetRoleCache();
    global.fetch
      .mockResolvedValueOnce(respond(200, { access_token: 'tok' }))
      // role users → 404 (the live failure: "OKF access: role users failed")
      .mockResolvedValueOnce(respond(404, JSON.stringify({ error: 'Could not find role' })))
      // role groups → 404 too
      .mockResolvedValueOnce(respond(404, JSON.stringify({ error: 'Could not find role' })));

    const members = await svc.roleMembers(SCOPE);
    expect(members).toEqual({ users: [], groups: [], roleExists: false });
  });

  // #2192 — the NEGATIVE cache. A role that does not exist yet is a FACT
  // ("no grant ever ran"), not a transient failure: the panel asked Keycloak
  // the same question three times in one second, on every mount (measured
  // 2026-11-26: ~12 admin calls, all 404s, for a repository with no
  // grant yet).
  test('a MISSING role is answered from the negative cache — no second admin call', async () => {
    svc._resetRoleCache();
    global.fetch
      .mockResolvedValueOnce(respond(200, { access_token: 'tok' }))
      .mockResolvedValueOnce(respond(404, JSON.stringify({ error: 'Could not find role' })))
      .mockResolvedValueOnce(respond(404, JSON.stringify({ error: 'Could not find role' })));
    await svc.roleMembers(SCOPE);
    const callsAfterFirst = global.fetch.mock.calls.length;

    // The second ask costs NOTHING: no token, no admin call.
    const again = await svc.roleMembers(SCOPE);
    expect(again).toEqual({ users: [], groups: [], roleExists: false });
    expect(global.fetch.mock.calls.length).toBe(callsAfterFirst);
  });

  // #2498 — the negative entry is bound to the ACCESS VERSION it was
  // computed under: a grant served by ANOTHER replica bumps the version,
  // and the entry of the old version must not answer for the new one.
  test('#2498 — a version change makes the negative cache answer nothing (a grant on another replica)', async () => {
    svc._resetRoleCache();
    global.fetch
      .mockResolvedValueOnce(respond(200, { access_token: 'tok' }))
      .mockResolvedValueOnce(respond(404, JSON.stringify({ error: 'Could not find role' })))
      .mockResolvedValueOnce(respond(404, JSON.stringify({ error: 'Could not find role' })));
    await svc.roleMembers(SCOPE, { version: 'v1' });
    const callsAfterFirst = global.fetch.mock.calls.length;

    // Same version: the negative cache answers (the role really is missing).
    await svc.roleMembers(SCOPE, { version: 'v1' });
    expect(global.fetch.mock.calls.length).toBe(callsAfterFirst);

    // A bumped version: the entry answers nothing — the access state moved,
    // so "no grant ever ran" may be stale. Keycloak is asked again.
    svc._clearTokenCache();
    global.fetch.mockReset();
    global.fetch
      .mockResolvedValueOnce(respond(200, { access_token: 'tok' }))
      .mockResolvedValueOnce(respond(200, [{ id: 'u1', username: 'holder' }]))
      .mockResolvedValueOnce(respond(200, []));
    const members = await svc.roleMembers(SCOPE, { version: 'v2' });
    expect(members.roleExists).toBe(true);
    expect(members.users).toEqual([{ id: 'u1', username: 'holder' }]);
  });

  test('creating the role (a grant) invalidates the negative entry', async () => {
    svc._resetRoleCache();
    // Phase 1 — the role does not exist yet.
    global.fetch.mockReset();
    global.fetch
      .mockResolvedValueOnce(respond(200, { access_token: 'tok' }))
      .mockResolvedValueOnce(respond(404, JSON.stringify({ error: 'Could not find role' })))
      .mockResolvedValueOnce(respond(404, JSON.stringify({ error: 'Could not find role' })));
    await svc.roleMembers(SCOPE);

    // Phase 2 — the grant creates the role. (The token cache is cleared
    // between the phases so each mock sequence is unambiguous.)
    svc._clearTokenCache();
    global.fetch.mockReset();
    global.fetch
      .mockResolvedValueOnce(respond(200, { access_token: 'tok' }))
      .mockResolvedValueOnce(respond(404, JSON.stringify({ error: 'Could not find role' })))
      .mockResolvedValueOnce(respond(201, null))
      .mockResolvedValueOnce(respond(200, { id: 'role-1', name: SCOPE }));
    await svc.ensureRole(SCOPE);

    // Phase 3 — the role exists: the lookup asks Keycloak again, and the
    // negative entry would have hidden the members it just gained.
    svc._clearTokenCache();
    global.fetch.mockReset();
    global.fetch
      .mockResolvedValueOnce(respond(200, { access_token: 'tok' }))
      .mockResolvedValueOnce(respond(200, [{ id: 'u1', username: 'holder' }]))
      .mockResolvedValueOnce(respond(200, []));
    const members = await svc.roleMembers(SCOPE);
    expect(members.roleExists).toBe(true);
    expect(members.users).toEqual([{ id: 'u1', username: 'holder' }]);
  });

  test('roleMembers still surfaces NON-404 failures', async () => {
    svc._resetRoleCache();
    global.fetch
      .mockResolvedValueOnce(respond(200, { access_token: 'tok' }))
      .mockResolvedValueOnce(respond(500, JSON.stringify({ error: 'boom' })));
    await expect(svc.roleMembers(SCOPE)).rejects.toMatchObject({ statusCode: 502 });
  });

  // #2192 review round — the negative cache must cache a FACT, not a
  // partial failure. The two member listings are separate round-trips, and
  // a role created BETWEEN them answers one leg with 404 and the other with
  // 200 — caching that as "the role does not exist" would hide the fresh
  // grant for the whole TTL.
  test('a PARTIAL 404 is NOT negative-cached — the next lookup asks Keycloak again', async () => {
    svc._resetRoleCache();
    global.fetch
      .mockResolvedValueOnce(respond(200, { access_token: 'tok' }))
      // the users leg 404s — the role did not exist a moment ago
      .mockResolvedValueOnce(respond(404, JSON.stringify({ error: 'Could not find role' })))
      // the groups leg answers — the role was created in between
      .mockResolvedValueOnce(respond(200, [{ id: 'g1', name: 'curators' }]));
    const members = await svc.roleMembers(SCOPE);
    expect(members.groups).toEqual([{ id: 'g1', name: 'curators' }]);
    expect(members.roleExists).toBe(false);

    // Nothing was cached: the next lookup goes to Keycloak and finds the
    // role the grant created.
    svc._clearTokenCache();
    global.fetch.mockReset();
    global.fetch
      .mockResolvedValueOnce(respond(200, { access_token: 'tok' }))
      .mockResolvedValueOnce(respond(200, [{ id: 'u1', username: 'holder' }]))
      .mockResolvedValueOnce(respond(200, []));
    const again = await svc.roleMembers(SCOPE);
    expect(again.roleExists).toBe(true);
    expect(again.users).toEqual([{ id: 'u1', username: 'holder' }]);
  });

  // #2192 review round — the same race, from the other side: a grant that
  // lands while the lookup is in flight must not be undone by the lookup's
  // own (older) 404.
  test('a grant landing DURING the lookup is NOT negative-cached', async () => {
    svc._resetRoleCache();
    let created = false;
    let usersLegs = 0;
    let groupsLegs = 0;
    global.fetch = jest.fn(async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('/protocol/openid-connect/token')) return respond(200, { access_token: 'tok' });
      if (u.endsWith(`/roles/${SCOPE}`)) {
        if (!created) {
          created = true;
          return respond(404, JSON.stringify({ error: 'Could not find role' }));
        }
        return respond(200, { id: 'role-1', name: SCOPE });
      }
      if (u.endsWith('/roles') && (opts.method || 'GET') === 'POST') return respond(201, null);
      if (u.includes('/users')) {
        usersLegs += 1;
        if (usersLegs === 1) {
          // The grant lands NOW — it proves the role exists, so the
          // lookup's own 404 must not become a cached fact.
          await svc.ensureRole(SCOPE);
          return respond(404, JSON.stringify({ error: 'Could not find role' }));
        }
        return respond(200, [{ id: 'u1', username: 'holder' }]);
      }
      if (u.includes('/groups')) {
        groupsLegs += 1;
        return groupsLegs === 1 ? respond(404, JSON.stringify({ error: 'Could not find role' })) : respond(200, []);
      }
      return respond(404, JSON.stringify({ error: 'Could not find role' }));
    });

    const members = await svc.roleMembers(SCOPE);
    expect(members.roleExists).toBe(false);

    // The negative entry was NOT written: the next lookup asks Keycloak and
    // finds the role the grant created.
    const again = await svc.roleMembers(SCOPE);
    expect(again.roleExists).toBe(true);
    expect(again.users).toEqual([{ id: 'u1', username: 'holder' }]);
  });
});
