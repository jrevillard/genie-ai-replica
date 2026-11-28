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
jest.mock('../services/keycloak-access-service', () => ({
  isConfigured: jest.fn(() => true),
  usersWithAttribute: jest.fn(async () => []),
  roleMembers: jest.fn(async () => ({ users: [], groups: [], roleExists: true }))
}));

const kc = require('../services/keycloak-access-service');
const holders = require('../services/access-holders-service');

const REPO = { repo_id: 'r-1', name: 'R' };

describe('access-holders-service (#2192)', () => {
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
    expect(second).toBe(first); // the same answer, not a recomputation
  });

  it('a write invalidates the memo — a grant shows up at once', async () => {
    await holders.holdersFor(REPO);
    const callsAfterFirst = kc.usersWithAttribute.mock.calls.length;
    holders.invalidate(REPO.repo_id);
    await holders.holdersFor(REPO);
    expect(kc.usersWithAttribute.mock.calls.length).toBe(callsAfterFirst + 2);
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
});
