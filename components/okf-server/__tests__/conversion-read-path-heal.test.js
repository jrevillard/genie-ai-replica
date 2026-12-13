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
// The read path closes it on the read that FINDS it, under its own rule:
// the record is not terminal, this process does not hold the repository,
// and the record's lease names a holder that STOPPED RENEWING it (the
// lease is present and older than the freshness window). A fresh lease —
// this process's or a peer's — belongs to a live holder, and so does an
// ABSENT one (a replica's run can be unleased while it runs — #2605): the
// record is left alone in both cases, and the sweep closes the absent
// ones, as it did before.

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

const { requireLeasePredicate } = require('./mocks/lease-predicate');

/** The read-path close's lease predicate, WHOLE: the lease names a holder
 * and an instant, and that instant is older than the cutoff. An ABSENT
 * lease is not stale — it says nothing about a holder's fate (#2605) — so
 * the close statement must not state the sweep's broader reap rule. */
const STALE_CLAUSES =
  'FILTER doc.conversion_liveness != null && doc.conversion_liveness.instance != null && ' +
  'doc.conversion_liveness.at != null && doc.conversion_liveness.at <= @staleBefore';

/**
 * Record a refusal: the mock does not model a statement it does not
 * recognise, and the production swallows the error the refusal would
 * raise — so the refusal is recorded here and the test asserts the list is
 * empty (a failing test then names the drift).
 *
 * @param {object} mockDb the shared Arango mock
 * @param {string} message what the mock refuses to model
 */
function refuse(mockDb, message) {
  if (!mockDb.__leaseRefusals) mockDb.__leaseRefusals = [];
  mockDb.__leaseRefusals.push(message);
}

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
      // The close moves the CONVERSION record, not the repository: the
      // sweep's write does not stamp `updated_at` either, and a read that
      // moved the repository's timestamp would make the card's "updated"
      // line jump to the moment someone looked at it.
      if (/updated_at/.test(text)) {
        refuse(mockDb, 'the read-path close must not move the repository timestamp');
        return { all: async () => [] };
      }
      // The statement's CONTRACT: the lease predicate it states. The mock
      // refuses to model a statement whose contract is not the one it
      // models — so a close that fell back to the sweep's broader reap
      // rule (an absent lease) is refused here, not modelled. The refusal
      // is RECORDED (the production swallows the error it raises), so a
      // failing test names the drift.
      try {
        requireLeasePredicate(text, 'conversion_liveness', STALE_CLAUSES, 'read-path close');
      } catch (err) {
        refuse(mockDb, err.message);
        return { all: async () => [] };
      }
      const repo = repos[bind.repo_id];
      if (!repo) return { all: async () => [] };
      const conv = repo.conversion;
      if (!conv || conv.started_at !== bind.startedAt) return { all: async () => [] };
      if ((bind.terminal || []).includes(conv.status)) return { all: async () => [] };
      const lease = repo.conversion_liveness;
      // The STALE predicate, in the statement's shape (`!= null`, not a
      // falsy test): the lease names a holder and an instant, and that
      // instant is aged. An ABSENT or FRESH lease protects the record —
      // whoever holds it.
      if (!lease || lease.instance == null || lease.at == null) return { all: async () => [] };
      if (!(lease.at <= bind.staleBefore)) return { all: async () => [] };
      repo.conversion = { ...conv, ...bind.failure };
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
        // The take-over predicate: a FRESH FOREIGN lease is NOT renewed —
        // it belongs to a live peer (the sweep's model, verbatim).
        const lease = repo.conversion_liveness;
        const freshForeign =
          lease && lease.at && lease.instance && lease.instance !== bind.instance && !(lease.at <= bind.staleBefore);
        if (!freshForeign) repo.conversion_liveness = { instance: bind.instance, at: bind.at };
      }
      return { all: async () => [] };
    }
    // The lease statements (the slot's stamp, its release) — modelled, so a
    // test that reserves a conversion sees a lease.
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

  it('the close does not move the repository timestamp (the sweep does not either)', async () => {
    // A read that moved the repository's timestamp would make the card's
    // "updated" line jump to the moment someone looked at it.
    const { fresh, mockDb } = await withServer();
    const doc = seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' }, staleLease());
    mockDb._stores[REPOS].r1.updated_at = '2026-01-01T00:00:00.000Z';

    await fresh.healStrandedConversions([doc]);

    expect(mockDb._stores[REPOS].r1.conversion.status).toBe('failed');
    expect(mockDb._stores[REPOS].r1.updated_at).toBe('2026-01-01T00:00:00.000Z');
    // The mock modelled every statement it was given.
    expect(mockDb.__leaseRefusals || []).toEqual([]);
  });

  it('the self-heal cannot fail the read (the GET answers the repository it fetched)', async () => {
    // The heal is a side effect of the read: an error inside it must not
    // turn a GET into a 500 — the repository is already fetched, and the
    // strand is closed by the next read or by the sweep either way.
    jest.resetModules();
    jest.doMock('../services/crawl-conversion-service', () => ({
      healStrandedConversions: jest.fn(async () => {
        throw new Error('the heal blew up');
      })
    }));
    try {
      const dbService = require('../shared-lib/db-connection-service');
      const mockDb = dbService.__mockDb;
      mockDb._reset();
      programQuery(mockDb);
      dbService.getConnection.mockResolvedValue(mockDb);
      dbService.getDb.mockResolvedValue(mockDb);
      const repoService = require('../services/repository-service');
      seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' }, staleLease());

      const repo = await repoService.getById('r1', { lean: true });

      expect(repo.repo_id).toBe('r1');
      expect(repo.conversion.status).toBe('queued'); // untouched
    } finally {
      jest.dontMock('../services/crawl-conversion-service');
    }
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
