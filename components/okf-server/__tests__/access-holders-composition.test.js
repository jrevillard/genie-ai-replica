// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2192 — the ACCESS HOLDERS: one computation of "who holds this
// repository's access", shared by the panel's read, the summary and the two
// pickers' searches.
//
// Measured 2026-11-26: every AccessPanel mount fired ~12 Keycloak admin
// calls in one second — the panel's read, its group search and its user
// search each asked the same question, and each asked it again through a
// different door. The memo means the second and third asking cost NOTHING.

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../src/domain/keycloak-access/service', () => ({
  createKeycloakAccess: () => ({
    isConfigured: jest.fn(() => true),
    usersWithAttribute: jest.fn(async () => []),
    roleMembers: jest.fn(async () => ({ users: [], groups: [], roleExists: true }))
  })
}));

const kc = require('../src/host/composition').keycloakAccess;
const { createAccessHolders } = require('../src/domain/access/holders');
const { logger } = require('../shared-lib/logger');
const holdersService = createAccessHolders({
  directory: { usersWithAttribute: kc.usersWithAttribute, roleMembers: kc.roleMembers },
  logger
});
const holders = holdersService;

const REPO = { repo_id: 'r-1', name: 'R' };

describe('access-holders composed fresh from the barrel doctrine (#2192)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    holders._resetHoldersCache();
    kc.usersWithAttribute.mockResolvedValue([]);
    kc.roleMembers.mockResolvedValue({ users: [], groups: [], roleExists: true });
  });

  it('asks Keycloak ONCE for the whole computation — the second read is free', async () => {
    const first = await holders.holdersFor(REPO);
    const callsAfterFirst = kc.usersWithAttribute.mock.calls.length + kc.roleMembers.mock.calls.length;
    expect(callsAfterFirst).toBe(4); // 2 levels x (attribute search + role members)

    const second = await holders.holdersFor(REPO);
    expect(kc.usersWithAttribute.mock.calls.length + kc.roleMembers.mock.calls.length).toBe(callsAfterFirst);
    expect(second).toEqual(first); // the same answer, not a recomputation
  });

  it('a write invalidates the memo — a grant shows up at once', async () => {
    await holders.holdersFor(REPO);
    const callsAfterFirst = kc.usersWithAttribute.mock.calls.length;
    holders.invalidate(REPO.repo_id);
    await holders.holdersFor(REPO);
    expect(kc.usersWithAttribute.mock.calls.length).toBe(callsAfterFirst + 2);
  });

  // #2498 — the cross-replica invalidation: a grant served by ANOTHER
  // replica bumps the repository's ACCESS VERSION, and every cache entry
  // computed under the older version answers nothing. The version is the
  // shared fact; the memo and the negative role cache both read it.
  it('#2498 — a version change makes the memo recompute (a grant on another replica)', async () => {
    const repoV1 = { repo_id: 'r-1', name: 'R', access_version: 'v1' };
    await holders.holdersFor(repoV1);
    const callsAfterFirst = kc.usersWithAttribute.mock.calls.length;
    // Same repository, bumped version — the answer may have changed.
    const repoV2 = { repo_id: 'r-1', name: 'R', access_version: 'v2' };
    await holders.holdersFor(repoV2);
    expect(kc.usersWithAttribute.mock.calls.length).toBe(callsAfterFirst + 2);
    // The role lookup carries the version, so the negative role cache
    // answers only for the version it was computed under.
    expect(kc.roleMembers).toHaveBeenLastCalledWith('okf:t:r-1:admin', { version: 'v2' });
  });

  it('#2498 — the SAME version is served from the memo (no recomputation)', async () => {
    const repoV1 = { repo_id: 'r-1', name: 'R', access_version: 'v1' };
    await holders.holdersFor(repoV1);
    const callsAfterFirst = kc.usersWithAttribute.mock.calls.length;
    await holders.holdersFor(repoV1);
    expect(kc.usersWithAttribute.mock.calls.length).toBe(callsAfterFirst);
  });

  it('#2498 — the PICKER recomputes when the version moves (it feeds has_access)', async () => {
    const repoV1 = { repo_id: 'r-1', name: 'R', access_version: 'v1' };
    await holders.holdersAtLevel(repoV1, 'read');
    const callsAfterFirst = kc.usersWithAttribute.mock.calls.length;
    // The same version: the memo answers.
    await holders.holdersAtLevel(repoV1, 'read');
    expect(kc.usersWithAttribute.mock.calls.length).toBe(callsAfterFirst);
    // A bumped version: the answer may have changed, so it is recomputed.
    const repoV2 = { repo_id: 'r-1', name: 'R', access_version: 'v2' };
    await holders.holdersAtLevel(repoV2, 'read');
    expect(kc.usersWithAttribute.mock.calls.length).toBe(callsAfterFirst + 1);
  });

  it('a user holding BOTH levels is ONE row carrying both', async () => {
    kc.usersWithAttribute.mockResolvedValue([{ id: 'u9', username: 'admin-user' }]);
    kc.roleMembers.mockResolvedValue({ users: [], groups: [], roleExists: true });
    const value = await holders.holdersFor(REPO);
    const row = value.user_holders.find((h) => h.user_id === 'u9');
    expect(row.levels.sort()).toEqual(['admin', 'read']);
    expect(row.via).toBe('user');
  });

  it('a group grant is a group holder; a direct role assignment is a user holder', async () => {
    kc.usersWithAttribute.mockResolvedValue([]);
    kc.roleMembers.mockResolvedValue({
      users: [{ id: 'u1', username: 'via-role' }],
      groups: [{ id: 'g1', name: 'curators' }],
      roleExists: true
    });
    const value = await holders.holdersFor(REPO);
    expect(value.group_holders[0]).toMatchObject({ group_id: 'g1', name: 'curators' });
    expect(value.user_holders[0]).toMatchObject({ user_id: 'u1', username: 'via-role', via: 'role' });
  });

  it('the ROLE STATE says which of the repository roles exist yet', async () => {
    kc.roleMembers.mockImplementation(async (scope) =>
      scope.endsWith(':admin')
        ? { users: [], groups: [], roleExists: false }
        : { users: [], groups: [], roleExists: true }
    );
    const value = await holders.holdersFor(REPO);
    expect(value.role_state['okf:t:r-1:read']).toBe('present');
    expect(value.role_state['okf:t:r-1:admin']).toBe('missing');
  });

  it('a role that was never created is EMPTY members, not an error', async () => {
    kc.roleMembers.mockRejectedValue(Object.assign(new Error('not found'), { statusCode: 404 }));
    const value = await holders.holdersFor(REPO);
    expect(value.user_holders).toEqual([]);
    expect(value.group_holders).toEqual([]);
  });

  it('a NON-404 failure is NOT swallowed', async () => {
    kc.roleMembers.mockRejectedValue(Object.assign(new Error('boom'), { statusCode: 502 }));
    await expect(holders.holdersFor(REPO)).rejects.toMatchObject({ statusCode: 502 });
  });

  it('one level’s holders are the attribute grants PLUS the direct role assignments', async () => {
    kc.usersWithAttribute.mockResolvedValue([{ id: 'u1', username: 'attr' }]);
    kc.roleMembers.mockResolvedValue({ users: [{ id: 'u2', username: 'role' }], groups: [], roleExists: true });
    const read = await holders.holdersAtLevel(REPO, 'read');
    expect(read.users.map((u) => u.id).sort()).toEqual(['u1', 'u2']);
  });

  // #2192 review round — the blast radius of the pickers.
  //
  // The memo is PER LEVEL, because the pickers only ever need the READ
  // level: before the memo the pickers touched `okf:t:<repo>:read` alone,
  // and a failure in the ADMIN level must not take the picker down with
  // it (and must not cost the picker an extra round-trip).
  it('one level’s holders do NOT cost the other level', async () => {
    await holders.holdersAtLevel(REPO, 'read');
    const scopes = kc.roleMembers.mock.calls.map((c) => c[0]);
    expect(scopes).toEqual(['okf:t:r-1:read']);
    expect(kc.usersWithAttribute.mock.calls.map((c) => c[0])).toEqual(['okf:t:r-1:read']);
  });

  it('a failure in the ADMIN level does not break the READ level the picker needs', async () => {
    kc.roleMembers.mockImplementation(async (scope) => {
      if (scope.endsWith(':admin')) throw Object.assign(new Error('boom'), { statusCode: 502 });
      return { users: [{ id: 'u1', username: 'reader' }], groups: [], roleExists: true };
    });
    const read = await holders.holdersAtLevel(REPO, 'read');
    expect(read.users.map((u) => u.id)).toEqual(['u1']);
  });

  // #2192 review round — the read model must not change shape. The old
  // inline computation resolved every level's ATTRIBUTE holders before any
  // role holder, so a user holding one level by attribute and the other by
  // a direct role assignment was reported as via 'user' (and the panel
  // renders via 'role' as a "direct role" pill).
  it('a holder of ANY level by attribute is via user — the old read model’s shape', async () => {
    kc.usersWithAttribute.mockImplementation(async (scope) =>
      scope.endsWith(':admin') ? [{ id: 'u1', username: 'mixed' }] : []
    );
    kc.roleMembers.mockImplementation(async (scope) =>
      scope.endsWith(':read')
        ? { users: [{ id: 'u1', username: 'mixed' }], groups: [], roleExists: true }
        : { users: [], groups: [], roleExists: true }
    );
    const value = await holders.holdersFor(REPO);
    const row = value.user_holders.find((h) => h.user_id === 'u1');
    expect(row.via).toBe('user');
    expect(row.levels).toEqual(['admin', 'read']);
  });

  // #2192 review round — the memo must not retain Keycloak's whole user
  // representation (email, name, attributes) in process memory: the answer
  // lives in a cache, and the response only ever carried the id and the
  // username.
  it('the memo keeps the minimal user shape, not the whole Keycloak representation', async () => {
    kc.usersWithAttribute.mockResolvedValue([
      { id: 'u1', username: 'alice', email: 'alice@example.org', attributes: { okf_scopes: ['x'] } }
    ]);
    const value = await holders.holdersFor(REPO);
    expect(value.levels.read.users[0]).toEqual({ id: 'u1', username: 'alice' });
    expect(value.user_holders[0]).toEqual({
      user_id: 'u1',
      username: 'alice',
      levels: ['read', 'admin'],
      via: 'user'
    });
  });

  // #2192 review round — the invalidation race. A write that lands while a
  // computation is in flight must not be overwritten by the pre-write
  // answer the computation finishes with.
  it('a write landing DURING a computation is not overwritten by the stale answer', async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let phase = 0;
    kc.usersWithAttribute.mockImplementation(async (scope) => {
      if (!scope.endsWith(':read')) return [];
      if (phase === 0) {
        await gate;
        return [{ id: 'u1', username: 'before-the-grant' }];
      }
      return [{ id: 'u2', username: 'after-the-grant' }];
    });
    const pending = holders.holdersFor(REPO);
    // The grant lands while the computation is in flight.
    holders.invalidate(REPO.repo_id);
    release();
    await pending;

    // The next asking recomputes — the pre-grant answer was never cached.
    phase = 1;
    const after = await holders.holdersFor(REPO);
    expect(after.user_holders.map((h) => h.username)).toEqual(['after-the-grant']);
  });
});
