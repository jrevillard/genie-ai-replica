// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The READ-PATH self-heal (#2554).
//
// A pod that dies mid-run leaves its conversion record non-terminal: the
// Studio's Building card keeps spinning on a conversion that no worker
// owns. The sweep closes such a strand — but on its own tick, and only
// while this process holds no conversion at all, so the card can sit on a
// strand for a whole freshness window (and on a busy pod for as long as
// that conversion runs).
//
// The read path closes it on the read that FINDS it, under the sweep's own
// rule: the record is not terminal, this process does not hold the
// repository, and the lease does not protect it (absent, incomplete, or
// aged past the freshness window). A fresh lease — this process's or a
// peer's — belongs to a live holder and the record is left alone.

jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return {
    getConnection: jest.fn(() => Promise.resolve(mockDb)),
    getDb: jest.fn(() => Promise.resolve(mockDb)),
    __mockDb: mockDb
  };
});
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn((_n, fn) => fn({ setAttribute: jest.fn() }))
}));

const REPOS = 'okf_repositories';

/**
 * Program the mock's query dispatch — the statements are DISPATCHED ON and
 * their effects applied: the mock answers the question the statement asks.
 *
 * @param {object} mockDb the shared Arango mock
 */
function programQuery(mockDb) {
  mockDb.query.mockImplementation(async (aql, bind) => {
    const text = String(aql || '');
    const repos = (mockDb._stores && mockDb._stores[REPOS]) || {};

    // The read-path close: ONE repository, the record the read found (its
    // own token), and the lease that does not protect it.
    if (/MERGE\(doc\.conversion, @failure\)/.test(text)) {
      const repo = repos[bind.repo_id];
      if (!repo) return { all: async () => [] };
      const conv = repo.conversion;
      if (!conv || conv.started_at !== bind.startedAt) return { all: async () => [] };
      if ((bind.terminal || []).includes(conv.status)) return { all: async () => [] };
      const lease = repo.conversion_liveness;
      // A FRESH lease protects the record — whoever holds it.
      if (lease && lease.at && lease.instance && !(lease.at <= bind.staleBefore)) {
        return { all: async () => [] };
      }
      repo.conversion = { ...conv, ...bind.failure };
      return { all: async () => [1] };
    }

    // The lease statements (the slot's stamp, its release, the renewal) —
    // modelled, so a test that reserves a conversion sees a lease.
    if (/conversion_liveness: null/.test(text)) {
      const repo = repos[bind.repo_id];
      if (repo && repo.conversion_liveness && repo.conversion_liveness.instance === bind.instance) {
        repo.conversion_liveness = null;
      }
      return { all: async () => [1] };
    }
    if (/conversion_liveness: \{/.test(text)) {
      const repo = repos[bind.repo_id];
      if (repo) repo.conversion_liveness = { instance: bind.instance, at: bind.at };
      return { all: async () => [1] };
    }
    if (/_key IN @repos/.test(text)) {
      for (const repoId of bind.repos || []) {
        const repo = repos[repoId];
        if (repo) repo.conversion_liveness = { instance: bind.instance, at: bind.at };
      }
      return { all: async () => [] };
    }

    return { all: async () => [] };
  });
}

/** Build an isolated module world around the server. */
async function withServer() {
  jest.resetModules();
  const dbService = require('../shared-lib/db-connection-service');
  const mockDb = dbService.__mockDb;
  mockDb._reset();
  programQuery(mockDb);
  dbService.getConnection.mockResolvedValue(mockDb);
  dbService.getDb.mockResolvedValue(mockDb);
  const fresh = require('../services/crawl-conversion-service');
  return { fresh, mockDb };
}

/**
 * Seed a repository document with a conversion record and a lease.
 *
 * @param {object} mockDb the shared Arango mock
 * @param {string} repoId
 * @param {object} conversion the conversion record
 * @param {object|null} [lease] the conversion lease (null = no lease)
 */
function seedRepo(mockDb, repoId, conversion, lease = null) {
  const repos = mockDb._stores[REPOS] || (mockDb._stores[REPOS] = {});
  repos[repoId] = { _key: repoId, repo_id: repoId, conversion, conversion_liveness: lease };
  return repos[repoId];
}

/** A lease whose holder stopped renewing it. */
function staleLease() {
  return { instance: 'dead-replica-host', at: new Date(Date.now() - 10 * 60 * 1000).toISOString() };
}

/** A lease a live holder still renews. */
function freshLease() {
  return { instance: 'other-replica-host', at: new Date().toISOString() };
}

describe('the read-path self-heal (#2554)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.resetModules();
  });

  it('closes a conversion record whose holder stopped renewing its lease', async () => {
    const { fresh, mockDb } = await withServer();
    const doc = seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' }, staleLease());

    await fresh.healStrandedConversions([doc]);

    expect(doc.conversion.status).toBe('failed');
    expect(doc.conversion.stage).toBe('failed');
    expect(doc.conversion.code).toBe('CONVERSION_FAILED');
    expect(doc.conversion.summary).toBeNull();
    expect(doc.conversion.error).toMatch(/interrupted/);
    // The record in the store carries the same outcome.
    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('failed');
  });

  it('leaves a conversion a LIVE holder owns alone (a fresh lease, whoever holds it)', async () => {
    const { fresh, mockDb } = await withServer();
    const doc = seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' }, freshLease());

    await fresh.healStrandedConversions([doc]);

    expect(doc.conversion.status).toBe('queued');
    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('queued');
  });

  it("leaves a conversion THIS PROCESS holds alone (the sweep's gate, per record)", async () => {
    // The sweep never reaps while this process converts; the read path
    // applies the same rule to the repository it is asked about.
    const { fresh, mockDb } = await withServer();
    const doc = seedRepo(mockDb, 'r1', { status: 'running', started_at: 'T1' }, staleLease());
    fresh.reserveConversion('r1');

    await fresh.healStrandedConversions([doc]);

    expect(doc.conversion.status).toBe('running');
    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('running');
  });

  it('does not close a record a NEWER run owns (the token moved under the read)', async () => {
    // A run that started after the read owns the record now: the close is
    // scoped to the record the read found.
    const { fresh, mockDb } = await withServer();
    seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T2' }, staleLease());
    // What the read found: the record of the run that is gone.
    const doc = {
      _key: 'r1',
      repo_id: 'r1',
      conversion: { status: 'queued', started_at: 'T1' },
      conversion_liveness: staleLease()
    };

    await fresh.healStrandedConversions([doc]);

    expect(doc.conversion.status).toBe('queued');
    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('queued');
  });

  it('leaves a record whose lease is MISSING alone (a peer replica runs it unleased, #2605)', async () => {
    // The reservation does not travel across replicas: replica B's run on a
    // repository replica A holds is refused its stamp and runs UNLEASED. When
    // A's run ends, its release clears the lease — so the record is
    // non-terminal with NO lease while B is still converting it. A missing
    // lease does not say the holder died: the read path must not close that
    // record (the sweep reaps those, as it did before).
    const { fresh, mockDb } = await withServer();
    const doc = seedRepo(mockDb, 'r1', { status: 'adding', started_at: 'T1' }, null);

    await fresh.healStrandedConversions([doc]);

    expect(doc.conversion.status).toBe('adding');
    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('adding');
  });

  it('a TERMINAL record is never touched', async () => {
    const { fresh, mockDb } = await withServer();
    const doc = seedRepo(mockDb, 'r1', { status: 'done', started_at: 'T1' }, staleLease());

    await fresh.healStrandedConversions([doc]);

    expect(doc.conversion.status).toBe('done');
    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('done');
  });

  it('the repository READ closes the strand it finds (the card flips on the read)', async () => {
    // The read path is the one the Studio's Building card polls.
    const { mockDb } = await withServer();
    seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' }, staleLease());
    const repoService = require('../services/repository-service');

    const repo = await repoService.getById('r1', { lean: true });

    expect(repo.conversion.status).toBe('failed');
    expect(repo.conversion.code).toBe('CONVERSION_FAILED');
    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('failed');
    // The lease is internal — it never leaves the server.
    expect(repo.conversion_liveness).toBeUndefined();
  });
});
