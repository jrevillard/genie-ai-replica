// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Seam tests for the access-holders factory (src/domain/access/holders.js).
// The memo behaviour (hit, invalidation, merge shapes, per-level isolation,
// the in-flight race) is covered through the shim by
<<<<<<< HEAD
// __tests__/access-holders-service.test.js; these pin the factory contracts
=======
// __tests__/access-holders-composition.test.js; these pin the factory contracts
>>>>>>> origin/main
// nothing else covers: the HOLDERS_TTL_MS EXPIRY (an entry aged past the 30s
// safety net makes the next read go LIVE again — the mechanism that bounds a
// grant made OUTSIDE this server), and the export surface. pruneExpired is
// memory-hygiene (it bounds the Map, not answers): an all-stale bucket and a
// TTL-missed bucket are indistinguishable through the 6-name surface, so its
// recompute path is covered by the expiry test and its deletion effect is
// internal.

const { createAccessHolders } = require('../../src/domain/access/holders');

function makeDeps(overrides = {}) {
  const deps = {
    directory: {
      usersWithAttribute: jest.fn(async () => [{ id: 'u-1', username: 'ann' }]),
      roleMembers: jest.fn(async () => ({ users: [], groups: [], roleExists: true }))
    },
    logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
    clockNow: () => 1_000_000
  };
  return { ...deps, ...overrides };
}

const REPO = { repo_id: 'r-1' };

describe('access-holders factory', () => {
  test('exposes the surface the callers consume', () => {
    const svc = createAccessHolders(makeDeps());
    for (const name of [
      'holdersFor',
      'holdersAtLevel',
      'invalidate',
      'LEVELS',
      'HOLDERS_TTL_MS',
      '_resetHoldersCache'
    ]) {
      expect(svc[name]).toBeDefined();
    }
    expect(svc.HOLDERS_TTL_MS).toBe(30_000);
    expect(svc.LEVELS).toEqual(['read', 'admin']);
  });

  test('a memo entry AGES OUT past the TTL: the next read recomputes LIVE', async () => {
    const deps = makeDeps();
    let now = 1_000_000;
    deps.clockNow = () => now;
    const svc = createAccessHolders(deps);
    await svc.holdersFor(REPO); // computes both levels (4 directory calls)
    const afterFirst = deps.directory.usersWithAttribute.mock.calls.length;
    expect(afterFirst).toBeGreaterThan(0);
    // inside the TTL: the second read costs NOTHING
    await svc.holdersFor(REPO);
    expect(deps.directory.usersWithAttribute.mock.calls.length).toBe(afterFirst);
    // age past the 30s safety net: the entry is gone
    now += 30_000 + 1;
    await svc.holdersFor(REPO);
    expect(deps.directory.usersWithAttribute.mock.calls.length).toBe(afterFirst * 2);
  });
});
