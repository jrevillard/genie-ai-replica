// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Coverage for access-controller's aggregation and grant/revoke shapes that
// the routes suite (Story 6-1c) does not reach: holder merging across
// levels, the role-never-created 404 continues, grant-by-search worker
// failures, the KEYCLOAK_FORBIDDEN translation and the restriction toggle.

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../services/audit-service', () => ({ writeAudit: jest.fn().mockResolvedValue(null) }));
jest.mock('../services/producer-service', () => ({
  // D4: only the propagation surface is touched by this controller; mocking
  // keeps the suite off producer-service's heavy require chain.
  propagateRestrictedToSources: jest.fn(async (repo_id, restricted) => ({
    repo_id,
    restricted,
    patched: [],
    failed: [],
    gone: [],
    total: 0
  }))
}));
jest.mock('../services/keycloak-access-service', () => ({
  isConfigured: jest.fn(() => true),
  usersWithAttribute: jest.fn(async () => []),
  roleMembers: jest.fn(async () => ({ users: [], groups: [] })),
  searchUsers: jest.fn(async () => []),
  countUsers: jest.fn(async () => 0),
  findUserByUsername: jest.fn(),
  usersMatching: jest.fn(async () => []),
  userScopes: jest.fn(() => []),
  setUserScopes: jest.fn(),
  ensureRole: jest.fn(),
  ensureGroup: jest.fn(),
  findGroupByName: jest.fn(),
  setGroupRole: jest.fn()
}));

const mockDb = require('../shared-lib/db-connection-service').__mockDb;
const { createDriver } = require('./helpers/controller-driver');
const kc = require('../services/keycloak-access-service');
const holdersService = require('../services/access-holders-service');
const controller = require('../controllers/access-controller');

const REPO = 'acc-0000-0000-0000-000000000001';
const notFound = () => {
  const e = new Error('Could not find role');
  e.statusCode = 404;
  return e;
};

// The req/res/next driver is the shared controller-driver helper (#2413) —
// the pasted plain-closure copy this suite used to carry is retired; the
// shared jest.fn res mock is assertion-compatible (the suite reads
// res.statusCode / res.body).
const { drive } = createDriver({
  params: { repo_id: REPO },
  user: { preferred_username: 'alice' },
  extra: { ip: '1.2.3.4' },
  okfIsSuperAdmin: true
});

beforeEach(async () => {
  jest.clearAllMocks();
  mockDb._reset();
  // #2192 — the holders memo is module-level state (the TTL governs in
  // production); a suite must drop it so one test cannot read another
  // test's answer.
  holdersService._resetHoldersCache();
  kc.isConfigured.mockReturnValue(true);
  await mockDb.collection('okf_repositories').save({ repo_id: REPO, name: 'R' });
});

describe('access-controller.getAccess — server-side holder aggregation', () => {
  test('a user holding BOTH levels is ONE row with both; groups merge the same way', async () => {
    kc.usersWithAttribute.mockImplementation(async (scope) =>
      scope.endsWith(':admin') ? [{ id: 'u9', username: 'admin-user' }] : [{ id: 'u9', username: 'admin-user' }]
    );
    kc.roleMembers.mockImplementation(async (scope) =>
      scope.endsWith(':admin')
        ? { users: [], groups: [{ id: 'g1', name: 'curators' }] }
        : { users: [{ id: 'u9', username: 'admin-user' }], groups: [{ id: 'g1', name: 'curators' }] }
    );
    const { res } = await drive(controller.getAccess);
    expect(res.statusCode).toBe(200);
    const userRow = res.body.user_holders.find((h) => h.user_id === 'u9');
    expect(userRow.levels.sort()).toEqual(['admin', 'read']); // attribute + role legs merged
    const groupRow = res.body.group_holders.find((h) => h.group_id === 'g1');
    expect(groupRow.levels.sort()).toEqual(['admin', 'read']);
  });

  test('a role that was never created is EMPTY members on BOTH legs, not an error', async () => {
    // clearAllMocks does NOT drop implementations set by earlier tests —
    // reset the attribute search back to its empty default explicitly.
    kc.usersWithAttribute.mockReset().mockResolvedValue([]);
    kc.roleMembers.mockReset().mockRejectedValue(notFound());
    const { res, next } = await drive(controller.getAccess);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.body.user_holders).toEqual([]);
    expect(res.body.group_holders).toEqual([]);
  });

  test('an unconfigured facility reports the panel read model with no holders', async () => {
    kc.isConfigured.mockReturnValue(false);
    const { res } = await drive(controller.getAccess);
    expect(res.statusCode).toBe(200);
    expect(res.body.user_holders).toEqual([]);
    expect(kc.usersWithAttribute).not.toHaveBeenCalled();
  });

  test('a missing repo is a 404 AccessError', async () => {
    const { res, next } = await drive(controller.getAccess, { params: { repo_id: 'ghost' } });
    expect(res.statusCode).toBe(0);
    expect(next).toHaveBeenCalledWith(expect.objectMatching ? expect.anything() : expect.anything());
    expect(next.mock.calls[0][0]).toMatchObject({ code: 'REPO_NOT_FOUND', status: 404 });
  });
});

describe('access-controller.getAccessUsers — the grant picker directory', () => {
  test('has_access merges attribute holders with role members; empty query has no total', async () => {
    kc.usersWithAttribute.mockResolvedValueOnce([{ id: 'u1', username: 'holder' }]);
    kc.roleMembers.mockResolvedValueOnce({ users: [{ id: 'u2', username: 'via-role' }], groups: [] });
    kc.searchUsers.mockResolvedValueOnce([
      { id: 'u1', username: 'holder' },
      { id: 'u3', username: 'plain' }
    ]);
    const { res } = await drive(controller.getAccessUsers, { query: { q: 'hol' } });
    expect(res.statusCode).toBe(200);
    expect(res.body.total_matching).toBe(0); // countUsers mocked 0
    const byName = Object.fromEntries(res.body.users.map((u) => [u.username, u.has_access]));
    expect(byName).toEqual({ holder: true, plain: false });
  });

  test('a never-created read role contributes no holders; empty q keeps total_matching null', async () => {
    kc.roleMembers.mockRejectedValue(notFound());
    const { res } = await drive(controller.getAccessUsers, { query: {} });
    expect(res.statusCode).toBe(200);
    expect(res.body.total_matching).toBeNull();
    expect(kc.countUsers).not.toHaveBeenCalled();
  });
});

describe('access-controller.putAccess — the restriction toggle (6-1c)', () => {
  const producerService = require('../services/producer-service');
  const { writeAudit } = require('../services/audit-service');

  test('merges restricted into the existing ACL and audits', async () => {
    const { res } = await drive(controller.putAccess, { body: { restricted: true } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ ok: true, restricted: true });
    const [, patch] = mockDb.collection('okf_repositories').update.mock.calls[0];
    expect(patch.acl).toMatchObject({ restricted: true });
  });

  test('D4: the toggle re-propagates the snapshot onto the repo’s source files', async () => {
    producerService.propagateRestrictedToSources.mockResolvedValueOnce({
      repo_id: REPO,
      restricted: true,
      patched: ['f1', 'f2'],
      failed: [],
      gone: [],
      total: 2
    });
    const { res } = await drive(controller.putAccess, { body: { restricted: true } });
    expect(res.statusCode).toBe(200);
    expect(producerService.propagateRestrictedToSources).toHaveBeenCalledWith(REPO, true);
    expect(res.body.propagation).toMatchObject({ patched: 2, failed: 0, gone: 0, total: 2 });
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'repo.access.restrict',
        repo_id: REPO,
        details: expect.objectContaining({
          restricted: true,
          propagation: { patched: 2, failed: 0, gone: 0, total: 2 }
        })
      })
    );
  });

  test('D4: a PARTIAL propagation failure is visible in the audit but never fails the toggle', async () => {
    producerService.propagateRestrictedToSources.mockResolvedValueOnce({
      repo_id: REPO,
      restricted: true,
      patched: ['f1'],
      failed: [{ file_id: 'f2', error: 'doc-repo down' }],
      gone: [],
      total: 2
    });
    const { res } = await drive(controller.putAccess, { body: { restricted: true } });
    expect(res.statusCode).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.propagation).toMatchObject({ patched: 1, failed: 1 });
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({ propagation: { patched: 1, failed: 1, gone: 0, total: 2 } })
      })
    );
  });

  test('D4: a propagation CRASH is swallowed — the toggle still succeeds', async () => {
    producerService.propagateRestrictedToSources.mockRejectedValueOnce(new Error('boom'));
    const { res, next } = await drive(controller.putAccess, { body: { restricted: false } });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  test('restricted is required', async () => {
    const { res, next } = await drive(controller.putAccess, { body: {} });
    expect(res.statusCode).toBe(0);
    expect(next).toHaveBeenCalled();
  });
});

describe('access-controller.grantAccess — the three shapes', () => {
  test('usernames[] grants found users and 404s only when NOTHING was granted', async () => {
    kc.findUserByUsername.mockImplementation(async (u) => (u === 'ghost' ? null : { id: 'u1', username: u }));
    const { res } = await drive(controller.grantAccess, {
      body: { usernames: ['alice', 'ghost'], level: 'admin' }
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ ok: true, granted: ['alice'], missing: ['ghost'], level: 'admin' });
    expect(kc.setUserScopes).toHaveBeenCalledWith({ id: 'u1', username: 'alice' }, ['okf:t:' + REPO + ':admin']);
  });

  test('grant-by-search reports per-user failures without failing the batch', async () => {
    kc.usersMatching.mockResolvedValue([
      { id: 'u1', username: 'ok-one' },
      { id: 'u2', username: 'bad-one' }
    ]);
    kc.userScopes.mockReturnValue([]);
    kc.setUserScopes.mockImplementation(async (user) => {
      if (user.username === 'bad-one') throw new Error('attr write failed');
    });
    const { res } = await drive(controller.grantAccess, { body: { query: 'agri' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ ok: true, granted: 1, failed: ['bad-one'], matched: 2 });
  });

  // #2498 — the ACCESS VERSION: the cross-replica stamp of the access
  // state. A grant bumps it on the repository doc, so every replica's
  // caches (the holders memo, the negative role cache) know the answer
  // moved.
  test('#2498 — a grant bumps the repository ACCESS VERSION', async () => {
    kc.findUserByUsername.mockResolvedValue({ id: 'u1', username: 'alice' });
    // MOVEMENT, not PRESENCE: the other replica's caches compare the
    // version they last saw with the one on the doc, so a stamp that
    // never moves leaves every replica answering with the state before
    // the write. Movement needs TWO versions to compare: the first grant
    // is the baseline, the second the write under test.
    const baseline = await drive(controller.grantAccess, { body: { usernames: ['alice'], level: 'admin' } });
    expect(baseline.res.statusCode).toBe(200);
    const before = (await mockDb.collection('okf_repositories').document(REPO)).access_version;
    const { res } = await drive(controller.grantAccess, { body: { usernames: ['alice'], level: 'admin' } });
    expect(res.statusCode).toBe(200);
    const after = (await mockDb.collection('okf_repositories').document(REPO)).access_version;
    expect(before).toEqual(expect.any(String));
    expect(before.length).toBeGreaterThan(0);
    expect(after).toEqual(expect.any(String));
    expect(after.length).toBeGreaterThan(0);
    expect(after).not.toBe(before);
  });

  test('#2498 — EVERY access write bumps a version that MOVES', async () => {
    kc.findUserByUsername.mockResolvedValue({ id: 'u1', username: 'alice' });
    kc.userScopes.mockReturnValue([]);
    kc.usersMatching.mockResolvedValue([{ id: 'u1', username: 'alice' }]);
    kc.ensureRole.mockResolvedValue({ id: 'role-1', name: 'okf:t:' + REPO + ':read' });
    kc.ensureGroup.mockResolvedValue({ id: 'g1', name: 'curators' });
    kc.findGroupByName.mockResolvedValue({ id: 'g1', name: 'curators' });
    const version = async () => (await mockDb.collection('okf_repositories').document(REPO)).access_version;

    const versions = [];
    await drive(controller.grantAccess, { body: { usernames: ['alice'], level: 'admin' } });
    versions.push(await version());
    await drive(controller.grantAccess, { body: { query: 'agri' } });
    versions.push(await version());
    await drive(controller.revokeAccess, { body: { usernames: ['alice'] } });
    versions.push(await version());
    await drive(controller.grantGroupAccess, { body: { group: 'curators', level: 'read' } });
    versions.push(await version());
    await drive(controller.revokeGroupAccess, { body: { group: 'curators' } });
    versions.push(await version());

    expect(versions.every(Boolean)).toBe(true);
    // Every write MOVES the version: a version that repeated would let the
    // other replica's caches answer with the state before the write.
    expect(new Set(versions).size).toBe(versions.length);
  });

  test('#2498 — a revoke bumps the ACCESS VERSION too', async () => {
    kc.findUserByUsername.mockResolvedValue({ id: 'u1', username: 'alice' });
    kc.userScopes.mockReturnValue(['okf:t:' + REPO + ':admin']);
    // The baseline is the version the GRANT left behind: comparing
    // against a repository that carries no version yet (undefined) would
    // be satisfied by a stamp that never moves.
    const baseline = await drive(controller.grantAccess, { body: { usernames: ['alice'], level: 'admin' } });
    expect(baseline.res.statusCode).toBe(200);
    const before = (await mockDb.collection('okf_repositories').document(REPO)).access_version;
    const { res } = await drive(controller.revokeAccess, { body: { usernames: ['alice'] } });
    expect(res.statusCode).toBe(200);
    const after = (await mockDb.collection('okf_repositories').document(REPO)).access_version;
    expect(before).toEqual(expect.any(String));
    expect(before.length).toBeGreaterThan(0);
    expect(after).toEqual(expect.any(String));
    expect(after.length).toBeGreaterThan(0);
    expect(after).not.toBe(before);
  });

  test('an unconfigured facility is a 503 ACCESS_CONTROL_UNCONFIGURED', async () => {
    kc.isConfigured.mockReturnValue(false);
    const { res, next } = await drive(controller.grantAccess, { body: { usernames: ['a'] } });
    expect(res.statusCode).toBe(0);
    expect(next.mock.calls[0][0]).toMatchObject({ code: 'ACCESS_CONTROL_UNCONFIGURED', status: 503 });
  });
});

describe('access-controller.revokeAccess — scope-stripping', () => {
  test('removes only THIS repo’s scopes; unknown users land in missing', async () => {
    kc.findUserByUsername.mockImplementation(async (u) => (u === 'ghost' ? null : { id: 'u1', username: u }));
    kc.userScopes.mockReturnValue(['okf:t:' + REPO + ':read', 'okf:t:other-repo:read', 'unrelated']);
    const { res } = await drive(controller.revokeAccess, { body: { usernames: ['alice', 'ghost'] } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ ok: true, revoked: ['alice'], missing: ['ghost'] });
    expect(kc.setUserScopes).toHaveBeenCalledWith({ id: 'u1', username: 'alice' }, [
      'okf:t:other-repo:read',
      'unrelated'
    ]);
  });
});

describe('access-controller group grants', () => {
  test('a Keycloak 502 on the role/group operation becomes KEYCLOAK_FORBIDDEN', async () => {
    const e = new Error('service account token failed: role create refused');
    e.statusCode = 502;
    kc.ensureRole.mockRejectedValue(e);
    const { res, next } = await drive(controller.grantGroupAccess, { body: { group: 'curators' } });
    expect(res.statusCode).toBe(0);
    expect(next.mock.calls[0][0]).toMatchObject({ code: 'KEYCLOAK_FORBIDDEN', status: 502 });
    expect(next.mock.calls[0][0].message).toContain('realm-management');
  });

  test('revoke-group skips missing roles and groups, removes what it finds (both levels when omitted)', async () => {
    kc.ensureRole.mockImplementation(async (scope) => {
      if (scope.endsWith(':admin')) throw notFound(); // the admin role was never created
      return { id: 'r1', name: scope };
    });
    kc.findGroupByName.mockResolvedValue({ id: 'g1', name: 'curators' });
    const { res } = await drive(controller.revokeGroupAccess, { body: { group: 'curators' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ ok: true, removed: ['read'] }); // admin role never existed
    expect(kc.setGroupRole).toHaveBeenCalledWith(
      { id: 'g1', name: 'curators' },
      { id: 'r1', name: 'okf:t:' + REPO + ':read' }, // the FULL representation the endpoint needs
      false
    );
  });
});

// #2192 — the panel's ONE read. Measured 2026-11-26: every AccessPanel
// mount fired ~12 Keycloak admin calls in one second — the panel's read,
// its group search and its user search each asked the same question, and
// each asked it again through a different door.
describe("access-controller.getAccessSummary — the panel's ONE read (#2192)", () => {
  test('one answer carries the holders, the restriction and the role state', async () => {
    kc.usersWithAttribute.mockResolvedValue([{ id: 'u1', username: 'holder' }]);
    kc.roleMembers.mockResolvedValue({
      users: [],
      groups: [{ id: 'g1', name: 'curators' }],
      roleExists: true
    });
    const { res, next } = await drive(controller.getAccessSummary);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.body.users[0]).toMatchObject({ user_id: 'u1', username: 'holder' });
    expect(res.body.groups[0]).toMatchObject({ group_id: 'g1', name: 'curators' });
    expect(res.body.role_state['okf:t:' + REPO + ':read']).toBe('present');
    expect(res.body.restricted).toBe(false);
    expect(res.body.configured).toBe(true);
  });

  test('the summary and the read share ONE computation — the second asks Keycloak nothing', async () => {
    await drive(controller.getAccess);
    const calls = kc.usersWithAttribute.mock.calls.length + kc.roleMembers.mock.calls.length;
    await drive(controller.getAccessSummary);
    expect(kc.usersWithAttribute.mock.calls.length + kc.roleMembers.mock.calls.length).toBe(calls);
  });

  test('a grant invalidates the holders — the next read asks Keycloak again', async () => {
    await drive(controller.getAccess);
    const calls = kc.usersWithAttribute.mock.calls.length;
    kc.findUserByUsername.mockResolvedValue({ id: 'u1', username: 'new-holder', attributes: {} });
    await drive(controller.grantAccess, { body: { username: 'new-holder' } });
    await drive(controller.getAccess);
    expect(kc.usersWithAttribute.mock.calls.length).toBe(calls + 2); // the memo was dropped
  });

  test('an unconfigured facility reports the summary with no holders', async () => {
    kc.isConfigured.mockReturnValue(false);
    const { res } = await drive(controller.getAccessSummary);
    expect(res.statusCode).toBe(200);
    expect(res.body.users).toEqual([]);
    expect(res.body.groups).toEqual([]);
    expect(kc.usersWithAttribute).not.toHaveBeenCalled();
  });

  // #2192 review round — EVERY write that changes the holders must drop the
  // memo. A write that forgot to would leave the panel showing a revoked
  // grant for a whole TTL.
  test('a REVOKE invalidates the holders — the next read asks Keycloak again', async () => {
    await drive(controller.getAccess);
    const calls = kc.usersWithAttribute.mock.calls.length;
    kc.findUserByUsername.mockResolvedValue({ id: 'u1', username: 'holder', attributes: {} });
    kc.userScopes.mockReturnValue(['okf:t:' + REPO + ':read']);
    await drive(controller.revokeAccess, { body: { usernames: ['holder'] } });
    await drive(controller.getAccess);
    expect(kc.usersWithAttribute.mock.calls.length).toBe(calls + 2); // the memo was dropped
  });

  test('a GROUP GRANT invalidates the holders — the next read asks Keycloak again', async () => {
    await drive(controller.getAccess);
    const calls = kc.usersWithAttribute.mock.calls.length;
    kc.ensureRole.mockResolvedValue({ id: 'r1', name: 'okf:t:' + REPO + ':read' });
    kc.ensureGroup.mockResolvedValue({ id: 'g1', name: 'curators' });
    kc.findGroupByName.mockResolvedValue({ id: 'g1', name: 'curators' });
    await drive(controller.grantGroupAccess, { body: { group: 'curators' } });
    await drive(controller.getAccess);
    expect(kc.usersWithAttribute.mock.calls.length).toBe(calls + 2); // the memo was dropped
  });

  test('a GROUP REVOKE invalidates the holders — the next read asks Keycloak again', async () => {
    await drive(controller.getAccess);
    const calls = kc.usersWithAttribute.mock.calls.length;
    kc.ensureRole.mockResolvedValue({ id: 'r1', name: 'okf:t:' + REPO + ':read' });
    kc.findGroupByName.mockResolvedValue({ id: 'g1', name: 'curators' });
    await drive(controller.revokeGroupAccess, { body: { group: 'curators' } });
    await drive(controller.getAccess);
    expect(kc.usersWithAttribute.mock.calls.length).toBe(calls + 2); // the memo was dropped
  });
});
