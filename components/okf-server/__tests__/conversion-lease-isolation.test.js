// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The lease write chains, PER REPOSITORY (#2633).
//
// The chain was PROCESS-GLOBAL: every lease write this process issued —
// the slot's stamp, its release and the heartbeat that renews it — went
// through ONE promise chain, so the writes landed in the order they were
// issued. One slow or hung write (an Arango write-write conflict, a query
// running to the client's 60 s request timeout) therefore suspended the
// renewal of EVERY lease in the pod. With the shipped defaults (a 10 s
// beat, a 60 s window) a stall that begins just after a refresh lets the
// leases expire, and a peer replica reaps live work — the failure the
// lease exists to prevent.
//
// The chain is now ONE PER REPOSITORY: a repository's stamp, release and
// renewal keep their order, and another repository's stuck write no longer
// holds them.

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

/** The release of the hung write (set while the write waits). */
let releaseHungWrite = null;

/**
 * The take-over rule, as the mock states it: a FRESH FOREIGN lease is NOT
 * taken over — it belongs to a live peer (the sweep's model, verbatim).
 *
 * @param {object} lease - the lease the document carries
 * @param {object} bind - the statement's bind values
 * @returns {boolean} true when this process may take the lease over
 */
function canTakeOver(lease, bind) {
  if (!lease || !lease.at || !lease.instance) return true;
  if (lease.instance === bind.instance) return true;
  return lease.at <= bind.staleBefore;
}

/**
 * Program the mock's query dispatch — the lease statements are DISPATCHED ON
 * and their effects applied.
 *
 * @param {object} mockDb the shared Arango mock
 * @param {object} [opts]
 * @param {string|null} [opts.hangRepoId] - the repository whose stamp never
 *   lands (the hung write)
 */
function programQuery(mockDb, { hangRepoId = null } = {}) {
  mockDb.query.mockImplementation(async (aql, bind) => {
    const text = String(aql || '');
    const repos = (mockDb._stores && mockDb._stores[REPOS]) || {};

    // The RELEASE: only this process's own lease goes.
    if (/conversion_liveness: null/.test(text)) {
      const repo = repos[bind.repo_id];
      if (repo && repo.conversion_liveness && repo.conversion_liveness.instance === bind.instance) {
        repo.conversion_liveness = null;
      }
      return { all: async () => [1] };
    }

    // The RENEWAL first: its statement carries the same payload shape as
    // the stamp's (`conversion_liveness: { … }`), so a dispatch that looks
    // for the stamp's shape first would swallow it and never renew a
    // lease.
    if (/_key IN @repos/.test(text)) {
      for (const repoId of bind.repos || []) {
        const repo = repos[repoId];
        if (!repo) continue;
        if (canTakeOver(repo.conversion_liveness, bind)) {
          repo.conversion_liveness = { instance: bind.instance, at: bind.at };
        }
      }
      return { all: async () => [] };
    }

    // The STAMP (the claim): a lease this process may take over.
    if (/conversion_liveness: \{/.test(text)) {
      if (hangRepoId && bind.repo_id === hangRepoId) {
        // The write hangs until the test releases it — the hang the
        // isolation is about.
        await new Promise((resolve) => {
          releaseHungWrite = resolve;
        });
      }
      const repo = repos[bind.repo_id];
      if (repo && canTakeOver(repo.conversion_liveness, bind)) {
        repo.conversion_liveness = { instance: bind.instance, at: bind.at };
      }
      return { all: async () => [1] };
    }

    return { all: async () => [] };
  });
}

/** Build an isolated module world around the server. */
async function withServer(opts) {
  jest.resetModules();
  const dbService = require('../shared-lib/db-connection-service');
  const mockDb = dbService.__mockDb;
  mockDb._reset();
  programQuery(mockDb, opts);
  dbService.getConnection.mockResolvedValue(mockDb);
  dbService.getDb.mockResolvedValue(mockDb);
  const fresh = require('../src/host/composition').crawlConversionService;
  return { fresh, mockDb };
}

/** Seed a repository document with its conversion record. */
function seedRepo(mockDb, repoId, conversion) {
  const repos = mockDb._stores[REPOS] || (mockDb._stores[REPOS] = {});
  repos[repoId] = { _key: repoId, repo_id: repoId, conversion };
  return repos[repoId];
}

/** The lease the store carries for a repository. */
function readLease(mockDb, repoId) {
  const repo = (mockDb._stores && mockDb._stores[REPOS]) || {};
  return (repo[repoId] || {}).conversion_liveness || {};
}

/** The renewal statements the process issued, by the repositories they cover. */
function renewals(mockDb) {
  return mockDb.query.mock.calls
    .filter((call) => String(call[0]).includes('_key IN @repos'))
    .map((call) => call[1].repos);
}

/** The binds the renewal statements carried. */
function renewalBinds(mockDb) {
  return mockDb.query.mock.calls.filter((call) => String(call[0]).includes('_key IN @repos')).map((call) => call[1]);
}

describe('the lease write chains, per repository (#2633)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.resetModules();
  });

  it("a HUNG write on one repository does not hold another repository's renewal", async () => {
    jest.useFakeTimers();
    try {
      const { fresh, mockDb } = await withServer({ hangRepoId: 'r1' });
      seedRepo(mockDb, 'r1', { status: 'running', started_at: 'T1' });
      seedRepo(mockDb, 'r2', { status: 'running', started_at: 'T2' });

      fresh.reserveConversion('r1'); // its stamp hangs
      fresh.reserveConversion('r2');
      await jest.advanceTimersByTimeAsync(0);

      // The heartbeat beat.
      await jest.advanceTimersByTimeAsync(11 * 1000);
      await jest.advanceTimersByTimeAsync(0);

      // r2's renewal landed while r1's write is still stuck: the pod's
      // leases do not expire because ONE of them hung. Before the
      // per-repository chain, the global chain held r2's renewal behind
      // r1's stuck write — every lease in the pod aged out, and a peer
      // replica reaped the live work.
      expect(renewals(mockDb)).toContainEqual(['r2']);
      expect(renewals(mockDb)).not.toContainEqual(['r1']);
      expect(mockDb._stores[REPOS].r2.conversion_liveness).toBeDefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('a stuck repository does not accumulate a renewal per beat', async () => {
    // The pending renewal stamps the CURRENT instant when it lands, so the
    // beat that follows it has nothing to add. Without the coalescing, a
    // repository whose write is stuck queued one renewal per beat — a burst
    // of writes on a repository whose lease has meanwhile expired.
    jest.useFakeTimers();
    try {
      releaseHungWrite = null;
      const { fresh, mockDb } = await withServer({ hangRepoId: 'r1' });
      seedRepo(mockDb, 'r1', { status: 'running', started_at: 'T1' });

      fresh.reserveConversion('r1'); // its stamp hangs
      await jest.advanceTimersByTimeAsync(0);

      // Six beats pass while the write is stuck.
      await jest.advanceTimersByTimeAsync(61 * 1000);
      await jest.advanceTimersByTimeAsync(0);

      // The write lands: the chain drains.
      releaseHungWrite();
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(0);

      // ONE renewal ran — the beats that passed while the write was stuck
      // found it pending.
      expect(renewals(mockDb)).toEqual([['r1']]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('the pending renewal stamps the CURRENT instant when it lands', async () => {
    // The instant is read when the write RUNS, not when it was queued: a
    // renewal that waited behind a stuck write must stamp the time it
    // landed, or the lease it renews carries a stale instant and reads as
    // expired.
    jest.useFakeTimers();
    try {
      releaseHungWrite = null;
      const { fresh, mockDb } = await withServer({ hangRepoId: 'r1' });
      seedRepo(mockDb, 'r1', { status: 'running', started_at: 'T1' });

      const queuedAt = Date.now();
      fresh.reserveConversion('r1'); // its stamp hangs
      await jest.advanceTimersByTimeAsync(0);

      // Six beats pass while the write is stuck.
      await jest.advanceTimersByTimeAsync(61 * 1000);
      releaseHungWrite();
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(0);

      const binds = renewalBinds(mockDb);
      expect(binds).toHaveLength(1);
      // The stamp is the moment the renewal LANDED, not the moment the
      // beat queued it (the first beat, ~10 s earlier).
      expect(Date.parse(binds[0].at)).toBeGreaterThanOrEqual(queuedAt + 61000);
    } finally {
      jest.useRealTimers();
    }
  });

  it('the renewal REFRESHES the lease it covers', async () => {
    // The renewal is the lease's refresh: the stamp's `at` moves. A mock
    // that dispatched the renewal onto the stamp's branch would leave the
    // lease where it was — and the test would not notice.
    jest.useFakeTimers();
    try {
      const { fresh, mockDb } = await withServer({});
      seedRepo(mockDb, 'r1', { status: 'running', started_at: 'T1' });

      fresh.reserveConversion('r1');
      await jest.advanceTimersByTimeAsync(0);
      const stampedAt = readLease(mockDb, 'r1').at;

      await jest.advanceTimersByTimeAsync(11 * 1000);
      await jest.advanceTimersByTimeAsync(0);

      expect(readLease(mockDb, 'r1').at).not.toBe(stampedAt);
      expect(readLease(mockDb, 'r1').instance).toContain(require('os').hostname());
    } finally {
      jest.useRealTimers();
    }
  });

  it('the beat renews EVERY held repository, not only one of them', async () => {
    // The heartbeat walks the held repositories, and each of their leases
    // must advance. The STATEMENT's shape — one statement per repository —
    // is the mechanism behind the isolation the first test proves; the
    // behaviour pinned here is that no held repository is left behind.
    jest.useFakeTimers();
    try {
      const { fresh, mockDb } = await withServer({});
      seedRepo(mockDb, 'r1', { status: 'running', started_at: 'T1' });
      seedRepo(mockDb, 'r2', { status: 'running', started_at: 'T2' });

      fresh.reserveConversion('r1');
      fresh.reserveConversion('r2');
      await jest.advanceTimersByTimeAsync(0);
      const stampedAt = { r1: readLease(mockDb, 'r1').at, r2: readLease(mockDb, 'r2').at };

      await jest.advanceTimersByTimeAsync(11 * 1000);
      await jest.advanceTimersByTimeAsync(0);

      // BOTH leases advanced.
      expect(readLease(mockDb, 'r1').at).not.toBe(stampedAt.r1);
      expect(readLease(mockDb, 'r2').at).not.toBe(stampedAt.r2);
    } finally {
      jest.useRealTimers();
    }
  });
});
