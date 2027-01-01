// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The conversion STRANDS (#2520, #2524, #2525).
//
// A strand is a conversion record that reads as in-flight while no worker
// runs behind it. Three mechanisms must close it, and this file pins each:
//
//  - the ARMED close: a run whose terminal record could not be written arms
//    the strand. The arm is PERSISTED (okf_conversion_arms), so ANY
//    replica's sweep closes it — okf-server runs with replicas>=2 and an
//    in-process arm died with the pod that raised it (#2525). The close is
//    ownership-scoped: it lands on the armed run's record only, so a live
//    conversion in the same slot survives it (#2523).
//  - the DURABLE close: the terminal write is retried once, and a write that
//    fails twice arms the strand instead of losing it (#2524).
//  - the BOOT sweep: the whole-collection form, once per process. A sweep
//    that FAILED must not consume the latch — the strands are still there,
//    and the next start retries it (#2520).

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

const ARM_COLLECTION = 'okf_conversion_arms';
const REPOS = 'okf_repositories';

const runLease = require('../src/host/http/lib/run-lease');
const {
  canonicalClauseSet,
  leasePredicate,
  requireCandidateFilter,
  requireLeasePayload,
  requireLeasePredicate
} = require('./mocks/lease-predicate');

/**
 * The contract of each lease-bearing statement: the CANDIDATE filter (the
 * records the statement may touch), the LEASE PREDICATE (the clauses that
 * decide which of them the lease exempts) and the PAYLOAD (what it
 * writes).
 *
 * A contract is not a set of needles: a clause that is present but inert
 * (negated), reconnected (|| -> &&) or added changes what the statement
 * does — and a needle check is satisfied by all of them. The mock models
 * the statement's EFFECT, so it refuses to model a statement whose
 * contract is not the one it models.
 */
const LEASE_CANDIDATES = {
  // the stamp and the release touch ONE repository: it must exist.
  repo: 'FILTER doc != null',
  // the heartbeat touches the repositories this process holds.
  held: 'FILTER r._key IN @repos',
  // the sweep touches every repository that carries a conversion record.
  sweep: 'FILTER r.conversion != null && r.conversion.status != null && r.conversion.status NOT IN @terminal'
};

const LEASE_PREDICATES = {
  // the TAKE-OVER predicate (the stamp): a lease this process may claim —
  // absent, incomplete, its own, or stale.
  stamp:
    'FILTER doc.conversion_liveness == null || doc.conversion_liveness.at == null || ' +
    'doc.conversion_liveness.instance == null || doc.conversion_liveness.instance == @instance || ' +
    'doc.conversion_liveness.at <= @staleBefore',
  // the same predicate over the repositories this process holds.
  heartbeat:
    'FILTER r.conversion_liveness == null || r.conversion_liveness.at == null || ' +
    'r.conversion_liveness.instance == null || r.conversion_liveness.instance == @instance || ' +
    'r.conversion_liveness.at <= @staleBefore',
  // the REAP predicate (the sweep): a lease NOBODY holds — a fresh lease
  // (this process's or a peer's) is left alone.
  reap:
    'FILTER r.conversion_liveness == null || r.conversion_liveness.at == null || ' +
    'r.conversion_liveness.instance == null || r.conversion_liveness.at <= @staleBefore',
  // the RELEASE predicate: only THIS process's own lease.
  release: 'FILTER doc.conversion_liveness != null && doc.conversion_liveness.instance == @instance'
};

/** The lease the stamp and the heartbeat write: the holder and the
 * instant. A lease with a static holder protects nothing — every replica
 * would read it as its own — and a lease with no instant cannot be aged. */
const LEASE_PAYLOAD = '{ instance: @instance, at: @at }';

/**
 * Program the mock's query dispatch — the statements are DISPATCHED ON and
 * their effects applied: the mock answers the question the statement asks,
 * so a production statement that dropped a predicate is a different statement
 * and the mock refuses to answer for it.
 *
 * @param {object} mockDb the shared Arango mock
 * @param {object} faults the injected write failures
 */
function programQuery(mockDb, faults) {
  mockDb.query.mockImplementation(async (q, bind) => {
    const text = typeof q === 'string' ? q : q && q.query;
    // Every @param in the AQL must have a matching key in the bind object:
    // ArangoDB rejects the statement at PARSE time otherwise.
    const params = [...String(text).matchAll(/(@@?)([A-Za-z_][A-Za-z0-9_]*)/g)];
    for (const [, sigil, name] of params) {
      const key = sigil === '@@' ? `@${name}` : name;
      if (!bind || !(key in bind)) {
        throw new Error(`mock: the query binds ${key} but the bind object has no such key`);
      }
    }

    // The armed strands: a bare collection scan.
    if (/FOR\s+a\s+IN\s+@@arms\s+RETURN\s+a/.test(text)) {
      const arms = (mockDb._stores && mockDb._stores[ARM_COLLECTION]) || {};
      return { all: async () => Object.values(arms).map((a) => ({ ...a })) };
    }

    // The ownership-scoped close: the record that still carries the armed
    // run's token, and only that one. NO terminal exclusion: a boot sweep
    // on another replica merges 'failed' into a record this run still
    // owns (#2482's cross-pod hazard), and the run must be able to record
    // its true outcome over that flip.
    if (/RETURN 1/.test(text)) {
      if (faults.close > 0) {
        faults.close -= 1;
        throw new Error('db down');
      }
      const cas = /doc\.conversion\.started_at\s*==\s*@(\w+)/.exec(text);
      if (!cas) {
        throw new Error('mock: the conditional close no longer states the started_at ownership guard it models');
      }
      const repo = ((mockDb._stores && mockDb._stores[REPOS]) || {})[bind.repo_id];
      const conv = repo && repo.conversion;
      if (!conv || conv.started_at !== bind[cas[1]]) {
        return { all: async () => [] }; // the FILTER matched no row
      }
      repo.conversion = bind.mergeObjects ? { ...conv, ...bind.patch } : { ...bind.patch };
      return { all: async () => [1] };
    }

    // The whole-collection boot sweep: every non-terminal record — EXCEPT
    // the ones a peer replica still holds (#2482's lease: the record's
    // repo doc carries conversion_liveness: {instance, at}).
    if (/NOT IN @terminal/.test(text)) {
      if (faults.wholesale > 0) {
        faults.wholesale -= 1;
        throw new Error('db down');
      }
      // The statement's contract: the records it may touch and the lease
      // predicate that exempts the ones a live holder still owns. A
      // statement that states a different one is a different statement,
      // so the mock refuses to model it.
      requireCandidateFilter(text, LEASE_CANDIDATES.sweep, 'boot sweep', 'conversion_liveness');
      requireLeasePredicate(text, 'conversion_liveness', LEASE_PREDICATES.reap, 'boot sweep');
      // The TERMINAL record is the payload's, not the mock's: the statement
      // merges @failure into the record, so the mock APPLIES that bind and
      // refuses a statement that stopped merging it. A mock that writes its
      // own 'failed' cannot see the production vocabulary change (mutation:
      // status 'cancelled' kept every test green).
      requireLeasePayload(text, 'conversion', 'MERGE(r.conversion, @failure)', 'boot sweep');
      if (!bind.failure || bind.failure.status !== 'failed') {
        throw new Error('mock: the boot sweep no longer writes a FAILED terminal conversion');
      }
      for (const repo of Object.values((mockDb._stores && mockDb._stores[REPOS]) || {})) {
        const conv = repo && repo.conversion;
        if (!conv || !conv.status || (bind.terminal || []).includes(conv.status)) continue;
        // The lease rule: reap iff the record carries no lease, or a STALE
        // one. A fresh lease (a live holder — this replica's or a peer's)
        // is left alone.
        const lease = repo.conversion_liveness;
        if (lease && lease.at && lease.instance && !(lease.at <= bind.staleBefore)) continue;
        repo.conversion = { ...conv, ...bind.failure };
      }
      return { all: async () => [] };
    }
    // The lease HEARTBEAT (#2482): the same take-over predicate as the
    // stamp, over the repositories this process holds. It runs every beat
    // while a conversion runs, and its filter is what stops it from
    // overwriting a live peer's lease.
    if (/_key IN @repos/.test(text)) {
      requireCandidateFilter(text, LEASE_CANDIDATES.held, 'lease heartbeat', 'conversion_liveness');
      requireLeasePredicate(text, 'conversion_liveness', LEASE_PREDICATES.heartbeat, 'lease heartbeat');
      requireLeasePayload(text, 'conversion_liveness', LEASE_PAYLOAD, 'lease heartbeat');
      const repos = (mockDb._stores && mockDb._stores[REPOS]) || {};
      for (const repoId of bind.repos || []) {
        const repo = repos[repoId];
        if (!repo) continue;
        const lease = repo.conversion_liveness;
        const freshForeign =
          lease && lease.at && lease.instance && lease.instance !== bind.instance && !(lease.at <= bind.staleBefore);
        if (!freshForeign) {
          repo.conversion_liveness = { instance: bind.instance, at: bind.at };
        }
      }
      return { all: async () => [] };
    }

    // The conversion's own lease (#2482): the stamp and the release, both
    // scoped to the repo doc and to this process's instance.
    if (/conversion_liveness/.test(text)) {
      const repo = ((mockDb._stores && mockDb._stores[REPOS]) || {})[bind.repo_id];
      if (!repo) return { all: async () => [] };
      if (/conversion_liveness: null/.test(text)) {
        requireCandidateFilter(text, LEASE_CANDIDATES.repo, 'lease release', 'conversion_liveness');
        requireLeasePredicate(text, 'conversion_liveness', LEASE_PREDICATES.release, 'lease release');
        requireLeasePayload(text, 'conversion_liveness', 'null', 'lease release');
        if (repo.conversion_liveness && repo.conversion_liveness.instance === bind.instance) {
          repo.conversion_liveness = null;
        }
        return { all: async () => [1] };
      }
      requireCandidateFilter(text, LEASE_CANDIDATES.repo, 'lease stamp', 'conversion_liveness');
      requireLeasePredicate(text, 'conversion_liveness', LEASE_PREDICATES.stamp, 'lease stamp');
      requireLeasePayload(text, 'conversion_liveness', LEASE_PAYLOAD, 'lease stamp');
      // A FRESH foreign lease is never overwritten — it belongs to a live
      // peer. A stale one is taken over: its holder is gone.
      const lease = repo.conversion_liveness;
      const freshForeign =
        lease && lease.at && lease.instance && lease.instance !== bind.instance && !(lease.at <= bind.staleBefore);
      if (!freshForeign) {
        repo.conversion_liveness = { instance: bind.instance, at: bind.at };
      }
      return { all: async () => [1] };
    }
    return { all: async () => [] };
  });
}

/**
 * Build an isolated module world around the server: jest.resetModules()
 * creates a NEW registry, so the service under test gets a DIFFERENT
 * db-connection-service instance than the one imported at the top of this
 * file.
 */
async function withServer(faults) {
  jest.resetModules();
  const dbService = require('../shared-lib/db-connection-service');
  const mockDb = dbService.__mockDb;
  mockDb._reset();
  programQuery(mockDb, faults);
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

/** The repository document as the store holds it. */
function readRepo(mockDb, repoId) {
  return ((mockDb._stores && mockDb._stores[REPOS]) || {})[repoId];
}

/** The persisted arms, by their document key. */
function arms(mockDb) {
  return (mockDb._stores && mockDb._stores[ARM_COLLECTION]) || {};
}

const FAILED_PATCH = {
  status: 'failed',
  stage: 'failed',
  error: 'the run failed',
  code: 'CONVERSION_FAILED',
  summary: null
};

describe('the conversion strands', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.resetModules();
  });

  describe('the boot sweep (#2520)', () => {
    it('a sweep that FAILED does not consume the one-shot latch — the next start retries it', async () => {
      // The boot sweep ran while the database was down: the strands are still
      // there. Before this, the failed sweep CONSUMED the latch and the
      // stranded repositories stayed stranded until the next restart.
      const faults = { close: 0, wholesale: 1 };
      const { fresh, mockDb } = await withServer(faults);
      seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' });

      await fresh.sweepInterruptedOnce();
      expect(readRepo(mockDb, 'r1').conversion.status).toBe('queued'); // nothing was reaped

      await fresh.sweepInterruptedOnce();
      // The retry ran: the stranded record is reaped.
      expect(readRepo(mockDb, 'r1').conversion.status).toBe('failed');
    });

    it('#2482 — the RE-SWEEP is armed even when the BOOT sweep failed (a quiet pod starts no conversion)', async () => {
      // The boot sweep ran while the database was down: it failed, and the
      // re-sweep — the only mechanism that closes a strand whose holder
      // died LATER — must still be armed. Before this, the re-sweep was
      // armed only on the SUCCESS path, so a pod whose boot sweep failed
      // and that starts no conversion never closed a dead peer's strand at
      // all: the 'next start retries it' path never came.
      jest.useFakeTimers();
      try {
        const faults = { close: 0, wholesale: 1 };
        const { fresh, mockDb } = await withServer(faults);
        seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' });

        await fresh.sweepInterruptedOnce();
        expect(readRepo(mockDb, 'r1').conversion.status).toBe('queued'); // the boot sweep failed

        // The re-sweep fires on its own: no second start, no restart.
        await jest.advanceTimersByTimeAsync(61000);
        expect(readRepo(mockDb, 'r1').conversion.status).toBe('failed');
      } finally {
        jest.useRealTimers();
      }
    });

    it('#2482 — the lease RELEASE lands after the STAMP (a release that landed first would leave a fresh lease behind)', async () => {
      // The stamp's write is slow. The release must WAIT for it: a release
      // that lands first finds no lease (its own-instance predicate matches
      // nothing), writes nothing, and the stamp then writes a FRESH lease on
      // a record nobody converts any more — for a whole window a peer's
      // claim on that repository is refused, and the peer's run runs
      // UNLEASED and can be reaped.
      const { fresh, mockDb } = await withServer({ close: 0, wholesale: 0 });
      seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' });
      const original = mockDb.query.getMockImplementation();
      mockDb.query.mockImplementation(async (aql, bind) => {
        if (/conversion_liveness: \{/.test(String(aql))) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return original(aql, bind);
      });

      const settle = fresh.reserveConversion('r1');
      fresh.releaseConversion('r1', settle);
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(readRepo(mockDb, 'r1').conversion_liveness).toBeNull();
    });

    // #2482 — the boot sweep reaps a non-terminal record only when NO
    // replica holds it. The lease rides the repo doc beside the record
    // (conversion_liveness: {instance, at}).
    it('#2482 — the boot sweep RAN: it reaps the unleased repository and leaves the leased one', async () => {
      const faults = { close: 0, wholesale: 0 };
      const { fresh, mockDb } = await withServer(faults);
      seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' });
      seedRepo(mockDb, 'r2', { status: 'queued', started_at: 'T2' });
      mockDb._stores[REPOS].r1.conversion_liveness = {
        instance: 'other-replica-host',
        at: new Date().toISOString()
      };

      await fresh.sweepInterruptedOnce();

      // The unleased repository was reaped — the sweep RAN (a sweep that
      // failed leaves both records alone, and the sweep swallows its own
      // errors: without this assertion the leased repository's survival
      // would prove nothing).
      expect(readRepo(mockDb, 'r2').conversion.status).toBe('failed');
      expect(readRepo(mockDb, 'r1').conversion.status).toBe('queued');
    });

    it('#2482 — the boot sweep judges the lease by its AGE, not by whose it looks (a restart repeats the pid)', async () => {
      const faults = { close: 0, wholesale: 0 };
      const { fresh, mockDb } = await withServer(faults);
      seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' });
      seedRepo(mockDb, 'r2', { status: 'queued', started_at: 'T2' });
      seedRepo(mockDb, 'r3', { status: 'queued', started_at: 'T3' });
      // THREE leases, two holders, two ages: this instance's stale lease
      // (r1) is reaped, this instance's fresh lease (r2) is spared, and a
      // PEER's stale lease (r3 — the holder is gone) is reaped too. The
      // rule is the AGE: a sweep that judged by the HOLDER — sparing this
      // instance's leases leaves the stale one standing, reaping them
      // takes the fresh one too — fails one of the three assertions; one
      // that spared every stale lease (the dead holder's strand) fails
      // the third.
      mockDb._stores[REPOS].r1.conversion_liveness = {
        instance: runLease.LEASE_INSTANCE,
        at: new Date(Date.now() - 10 * 60 * 1000).toISOString()
      };
      mockDb._stores[REPOS].r2.conversion_liveness = {
        instance: runLease.LEASE_INSTANCE,
        at: new Date().toISOString()
      };
      mockDb._stores[REPOS].r3.conversion_liveness = {
        instance: 'other-replica-host',
        at: new Date(Date.now() - 10 * 60 * 1000).toISOString()
      };

      await fresh.sweepInterruptedOnce();

      expect(readRepo(mockDb, 'r1').conversion.status).toBe('failed');
      expect(readRepo(mockDb, 'r2').conversion.status).toBe('queued');
      expect(readRepo(mockDb, 'r3').conversion.status).toBe('failed');
    });

    it('#2482 — the strands are swept AGAIN after the freshness window (a holder that dies)', async () => {
      jest.useFakeTimers();
      try {
        const faults = { close: 0, wholesale: 0 };
        const { fresh, mockDb } = await withServer(faults);
        seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' });
        // A peer holds the record: the boot sweep leaves it alone.
        mockDb._stores[REPOS].r1.conversion_liveness = {
          instance: 'other-replica-host',
          at: new Date().toISOString()
        };

        await fresh.sweepInterruptedOnce();
        expect(readRepo(mockDb, 'r1').conversion.status).toBe('queued');

        // The peer dies: its lease ages past the freshness window, and the
        // re-sweep closes the record — nothing else would (the conversion
        // path has no poll-side reap).
        await jest.advanceTimersByTimeAsync(61 * 1000);
        // The re-sweep's own promise chain (the arms close, then the sweep)
        // settles on the microtask queue.
        await jest.advanceTimersByTimeAsync(0);

        expect(readRepo(mockDb, 'r1').conversion.status).toBe('failed');
      } finally {
        jest.useRealTimers();
      }
    });

    it('#2482 — the re-sweep is DEFERRED, not consumed, while this process converts', async () => {
      jest.useFakeTimers();
      try {
        const faults = { close: 0, wholesale: 0 };
        const { fresh, mockDb } = await withServer(faults);
        seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' });
        mockDb._stores[REPOS].r1.conversion_liveness = {
          instance: 'other-replica-host',
          at: new Date().toISOString()
        };

        await fresh.sweepInterruptedOnce();
        expect(readRepo(mockDb, 'r1').conversion.status).toBe('queued');

        // This process takes a conversion: the re-sweep's idle gate blocks
        // it — but the gate DEFERS it, it never consumes it (a consumed
        // re-sweep would leave the skipped strand unrepaired for good).
        fresh.live.set('r-busy', Promise.resolve());
        await jest.advanceTimersByTimeAsync(61 * 1000);
        await jest.advanceTimersByTimeAsync(0);
        expect(readRepo(mockDb, 'r1').conversion.status).toBe('queued');

        // The conversion ends: the deferred re-sweep runs and closes the
        // record the boot sweep skipped.
        fresh.live.delete('r-busy');
        await jest.advanceTimersByTimeAsync(61 * 1000);
        await jest.advanceTimersByTimeAsync(0);
        expect(readRepo(mockDb, 'r1').conversion.status).toBe('failed');
      } finally {
        jest.useRealTimers();
      }
    });

    // #2482 — the HEARTBEAT is the lease's refresh, and its predicate is
    // the one that keeps it from overwriting a live peer's lease. The
    // predicate is pinned WHOLE here (the mock models the effect, but a
    // dropped, negated, reconnected or added clause would change WHICH
    // records the statement claims — the mock cannot see that, so the
    // text is pinned too).
    it('#2482 — the lease HEARTBEAT states the take-over predicate, and never overwrites a live peer', async () => {
      jest.useFakeTimers();
      try {
        const faults = { close: 0, wholesale: 0 };
        const { fresh, mockDb } = await withServer(faults);
        seedRepo(mockDb, 'r1', { status: 'running', started_at: 'T1' });
        seedRepo(mockDb, 'r2', { status: 'running', started_at: 'T2' });
        // A PEER holds r2 (a fresh foreign lease) — the heartbeat must
        // leave it alone.
        mockDb._stores[REPOS].r2.conversion_liveness = {
          instance: 'other-replica-host',
          at: new Date().toISOString()
        };

        fresh.reserveConversion('r1');
        fresh.reserveConversion('r2');
        // The stamp is fire-and-forget: flush its promise.
        await jest.advanceTimersByTimeAsync(0);
        const stampedAt = readRepo(mockDb, 'r1').conversion_liveness.at;
        expect(stampedAt).toBeDefined();

        // The heartbeat beat.
        await jest.advanceTimersByTimeAsync(11 * 1000);
        await jest.advanceTimersByTimeAsync(0);

        const beat = mockDb.query.mock.calls
          .map((call) => String(call[0]))
          .find((text) => text.includes('_key IN @repos'));
        expect(beat).toBeDefined();
        // The take-over predicate, exactly: a lease this process may claim
        // is absent, incomplete, its own, or stale. A statement that drops
        // a clause (or negates, reconnects or adds one) claims a
        // DIFFERENT set of records.
        expect(leasePredicate(beat, 'conversion_liveness')).toBe(canonicalClauseSet(LEASE_PREDICATES.heartbeat));

        // The effect: this process's own lease is REFRESHED (a new
        // stamp), and the peer's fresh lease is left alone.
        expect(readRepo(mockDb, 'r1').conversion_liveness.at).not.toBe(stampedAt);
        expect(readRepo(mockDb, 'r2').conversion_liveness.instance).toBe('other-replica-host');
      } finally {
        jest.useRealTimers();
      }
    });

    it('#2482 — a claim does NOT overwrite a FRESH foreign lease (it belongs to a live peer)', async () => {
      const faults = { close: 0, wholesale: 0 };
      const { fresh, mockDb } = await withServer(faults);
      seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' });
      mockDb._stores[REPOS].r1.conversion_liveness = {
        instance: 'other-replica-host',
        at: new Date().toISOString()
      };

      fresh.reserveConversion('r1');
      await new Promise((resolve) => setImmediate(resolve));

      expect(readRepo(mockDb, 'r1').conversion_liveness.instance).toBe('other-replica-host');
      // The take-over clauses: a DEAD peer's lease is taken over (its
      // holder is gone), and so is a lease that names no holder.
      const stamp = mockDb.query.mock.calls
        .map((call) => String(call[0]))
        .find((text) => text.includes('UPDATE doc WITH { conversion_liveness'));
      expect(stamp).toContain('doc.conversion_liveness.instance == @instance');
      expect(stamp).toContain('doc.conversion_liveness.at <= @staleBefore');
    });

    it('#1795 — a ZIP import takes the shared conversion reservation (one owner of the slot)', async () => {
      const faults = { close: 0, wholesale: 0 };
      const { fresh } = await withServer(faults);

      const handle = fresh.beginZipRun('r1');
      expect(fresh.live.has('r1')).toBe(true); // the reservation registry holds the import

      fresh.endZipRun(handle);
      expect(fresh.live.has('r1')).toBe(false); // and releases exactly it
    });

    it('#1795 — a second ZIP import on the same repo is refused CONVERSION_IN_FLIGHT', async () => {
      const faults = { close: 0, wholesale: 0 };
      const { fresh } = await withServer(faults);

      const first = fresh.beginZipRun('r1');
      let caught;
      try {
        fresh.beginZipRun('r1');
      } catch (err) {
        caught = err;
      }
      expect(caught).toMatchObject({ code: 'CONVERSION_IN_FLIGHT', status: 409 });

      fresh.endZipRun(first);
      const second = fresh.beginZipRun('r1'); // free again once the first closed
      fresh.endZipRun(second);
    });

    it('#1795 — a CRAWL start is refused while a zip import runs, and the reverse', async () => {
      const faults = { close: 0, wholesale: 0 };
      const { fresh } = await withServer(faults);

      const zip = fresh.beginZipRun('r1');
      let caught;
      try {
        fresh.reserveConversion('r1');
      } catch (err) {
        caught = err;
      }
      expect(caught).toMatchObject({ code: 'CONVERSION_IN_FLIGHT', status: 409 });
      fresh.endZipRun(zip);

      const settle = fresh.reserveConversion('r1');
      let caughtZip;
      try {
        fresh.beginZipRun('r1');
      } catch (err) {
        caughtZip = err;
      }
      expect(caughtZip).toMatchObject({ code: 'CONVERSION_IN_FLIGHT', status: 409 });
      fresh.releaseConversion('r1', settle);
    });

    it('#1795 — a stale endZipRun cannot steal a LATER import on the same repo', async () => {
      // The handle IS the release (the #2523 rule, carried into the
      // reservation): a repeated release of the same handle is a no-op and
      // must not delete the reservation a later import took.
      const faults = { close: 0, wholesale: 0 };
      const { fresh } = await withServer(faults);

      const first = fresh.beginZipRun('r1');
      fresh.endZipRun(first);
      const second = fresh.beginZipRun('r1');
      fresh.endZipRun(first); // the first import's stray double release
      expect(fresh.live.has('r1')).toBe(true); // the second import still holds it

      fresh.endZipRun(second);
      expect(fresh.live.has('r1')).toBe(false);
    });

    it('#1795 — a zip run without a repo cannot exist (the reservation names a repo)', async () => {
      const faults = { close: 0, wholesale: 0 };
      const { fresh } = await withServer(faults);
      expect(() => fresh.beginZipRun()).toThrow();
    });

    it('#2482 — a ZIP import holds a lease too (it takes no reservation)', async () => {
      const faults = { close: 0, wholesale: 0 };
      const { fresh, mockDb } = await withServer(faults);
      seedRepo(mockDb, 'r1', { status: 'adding', started_at: 'T1' });

      const handle = fresh.beginZipRun('r1');
      await new Promise((resolve) => setImmediate(resolve));

      expect(readRepo(mockDb, 'r1').conversion_liveness).toBeDefined();
      expect(readRepo(mockDb, 'r1').conversion_liveness.instance).toContain(require('os').hostname());

      fresh.endZipRun(handle);
      await new Promise((resolve) => setImmediate(resolve));
      expect(readRepo(mockDb, 'r1').conversion_liveness).toBeFalsy();
    });

    it('#2482 — the conversion claim stamps the lease on the repo doc (a peer can see it)', async () => {
      const faults = { close: 0, wholesale: 0 };
      const { fresh, mockDb } = await withServer(faults);
      seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' });

      fresh.reserveConversion('r1');
      await new Promise((resolve) => setImmediate(resolve));

      expect(readRepo(mockDb, 'r1').conversion_liveness).toBeDefined();
      expect(readRepo(mockDb, 'r1').conversion_liveness.instance).toContain(require('os').hostname());
    });

    it('#2482/#1795 — a stale release cannot strip the lease the CURRENT holder re-stamped', async () => {
      // The lease is the CONVERSION SLOT's: a run's release strips it only
      // when no sibling still holds the slot. Two writers can no longer
      // share the slot (issue #1795 — the zip import holds the ONE
      // reservation), so the sibling case is the take-over: a later run's
      // claim re-stamps the lease, and the EARLIER run's stale release must
      // not clear the lease the current holder lives on.
      const faults = { close: 0, wholesale: 0 };
      const { fresh, mockDb } = await withServer(faults);
      seedRepo(mockDb, 'r1', { status: 'running', started_at: 'T1' });

      const first = fresh.reserveConversion('r1');
      fresh.releaseConversion('r1', first);
      const second = fresh.reserveConversion('r1'); // a later run took the slot
      await new Promise((resolve) => setImmediate(resolve));
      expect(readRepo(mockDb, 'r1').conversion_liveness).toBeDefined();

      fresh.releaseConversion('r1', first); // the earlier run's stale release
      await new Promise((resolve) => setImmediate(resolve));
      expect(readRepo(mockDb, 'r1').conversion_liveness).toBeDefined();
      expect(readRepo(mockDb, 'r1').conversion_liveness.instance).toContain(require('os').hostname());

      // The current holder's release ends the slot: the lease goes.
      fresh.releaseConversion('r1', second);
      await new Promise((resolve) => setImmediate(resolve));
      expect(readRepo(mockDb, 'r1').conversion_liveness).toBeFalsy();
    });

    it('#2482 — the claim’s end releases the lease (a finished conversion protects nothing)', async () => {
      const faults = { close: 0, wholesale: 0 };
      const { fresh, mockDb } = await withServer(faults);
      seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' });

      const settle = fresh.reserveConversion('r1');
      await new Promise((resolve) => setImmediate(resolve));
      expect(readRepo(mockDb, 'r1').conversion_liveness).toBeDefined();

      fresh.releaseConversion('r1', settle);
      await new Promise((resolve) => setImmediate(resolve));
      expect(readRepo(mockDb, 'r1').conversion_liveness).toBeFalsy();
    });

    it('#2482 — the whole-collection retry waits for an idle process', async () => {
      // The boot-time safety argument — every non-terminal record has no live
      // worker — holds only while no conversion runs in this process. A
      // mid-process re-run over every repository could flip a concurrent
      // conversion's live record to failed.
      const faults = { close: 0, wholesale: 1 };
      const { fresh, mockDb } = await withServer(faults);
      seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' });

      await fresh.sweepInterruptedOnce(); // fails

      fresh.live.set('r-live', Promise.resolve());
      await fresh.sweepInterruptedOnce();
      expect(readRepo(mockDb, 'r1').conversion.status).toBe('queued'); // the retry waited

      fresh.live.delete('r-live');
      await fresh.sweepInterruptedOnce();
      expect(readRepo(mockDb, 'r1').conversion.status).toBe('failed'); // and ran when idle
    });

    it('the whole-collection retry waits for an in-flight ZIP import (it holds the reservation, #1795)', async () => {
      // The zip import holds the ONE shared conversion reservation (issue
      // #1795), so the sweep's idle gate sees it through the SAME registry
      // every other writer uses — a wholesale re-run never flips a live
      // import's record to failed mid-run.
      const faults = { close: 0, wholesale: 1 };
      const { fresh, mockDb } = await withServer(faults);
      seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' });

      await fresh.sweepInterruptedOnce(); // fails

      const handle = fresh.beginZipRun('r1');
      await fresh.sweepInterruptedOnce();
      expect(readRepo(mockDb, 'r1').conversion.status).toBe('queued'); // the retry waited

      fresh.endZipRun(handle);
      await fresh.sweepInterruptedOnce();
      expect(readRepo(mockDb, 'r1').conversion.status).toBe('failed'); // and ran when idle
    });
  });

  describe('the durable close (#2524)', () => {
    it('a terminal write that fails once is retried, and the strand is not armed', async () => {
      const faults = { close: 1, wholesale: 0 };
      const { fresh, mockDb } = await withServer(faults);
      seedRepo(mockDb, 'r1', { status: 'adding', started_at: 'T1' });

      const close = await fresh.closeConversionDurably('r1', 'T1', FAILED_PATCH);

      expect(close).toEqual({ written: true, armed: false });
      expect(readRepo(mockDb, 'r1').conversion.status).toBe('failed');
      expect(Object.keys(arms(mockDb))).toHaveLength(0); // the retry closed it — nothing to arm
    });

    it('a terminal write that fails TWICE arms the strand, and the arm is PERSISTED', async () => {
      // The keep-soft write this replaces left the repository reading
      // 'running' with no worker — the exact strand #1770 eliminates. The arm
      // is the recovery, and it must survive the pod that raised it.
      const faults = { close: 2, wholesale: 0 };
      const { fresh, mockDb } = await withServer(faults);
      seedRepo(mockDb, 'r1', { status: 'adding', started_at: 'T1' });

      const close = await fresh.closeConversionDurably('r1', 'T1', FAILED_PATCH);

      expect(close).toEqual({ written: false, armed: true });
      const stored = Object.values(arms(mockDb));
      expect(stored).toHaveLength(1);
      expect(stored[0].repo_id).toBe('r1');
      expect(stored[0].started_at).toBe('T1');
      expect(stored[0].patch).toMatchObject({ status: 'failed', code: 'CONVERSION_FAILED' });
    });

    it('an arm write that hits a missing collection creates it and retries', async () => {
      // The boot DEMANDS the schema (it never creates it), and the arm
      // paths swallow their errors: an arm collection missing at runtime
      // would leave the cross-replica arm inert until the next restart.
      // They create the collection on their first failure instead.
      const faults = { close: 2, wholesale: 0 };
      const { fresh, mockDb } = await withServer(faults);
      seedRepo(mockDb, 'r1', { status: 'adding', started_at: 'T1' });
      const armHandle = mockDb.collection(ARM_COLLECTION);
      armHandle.save.mockImplementationOnce(async () => {
        const e = new Error('collection or table not found: ' + ARM_COLLECTION);
        e.errorNum = 1203;
        throw e;
      });

      await fresh.closeConversionDurably('r1', 'T1', FAILED_PATCH);

      const stored = Object.values(arms(mockDb));
      expect(stored).toHaveLength(1); // the retry landed
      expect(stored[0].started_at).toBe('T1');
    });

    it("a foreign 'failed' flip does not silence the run's own close", async () => {
      // A boot sweep on ANOTHER replica merges 'failed' into a record this
      // run still owns (its token is untouched — #2482's cross-pod hazard).
      // The close must be able to record the run's TRUE outcome over that
      // flip: with a terminal exclusion in the predicate, a successful
      // import stayed recorded as failed-interrupted forever.
      const faults = { close: 0, wholesale: 0 };
      const { fresh, mockDb } = await withServer(faults);
      seedRepo(mockDb, 'r1', { status: 'failed', stage: 'failed', started_at: 'T1', summary: null });

      const close = await fresh.closeConversionDurably('r1', 'T1', {
        status: 'done',
        stage: 'done',
        summary: { created: 5 }
      });

      expect(close).toEqual({ written: true, armed: false });
      expect(readRepo(mockDb, 'r1').conversion.status).toBe('done');
      expect(readRepo(mockDb, 'r1').conversion.summary).toEqual({ created: 5 });
    });

    it('two strands on ONE repository keep their own arm (the arm is the RUN, not the repo)', async () => {
      // The slot is shared and the zip path takes no reservation, so two
      // runs can strand on one repository. The arms are keyed by the RUN
      // they protect: keyed by repository, the second arm overwrote the
      // first — and the sweep then closed the survivor and dropped the
      // shadowed one, whose strand nothing else could close.
      const faults = { close: 4, wholesale: 0 };
      const { fresh, mockDb } = await withServer(faults);
      seedRepo(mockDb, 'r1', { status: 'adding', started_at: 'T2' });

      await fresh.closeConversionDurably('r1', 'T1', FAILED_PATCH);
      await fresh.closeConversionDurably('r1', 'T2', FAILED_PATCH);

      const stored = Object.values(arms(mockDb));
      expect(stored).toHaveLength(2); // two strands, two arms
      expect(stored.map((a) => a.started_at).sort()).toEqual(['T1', 'T2']);
    });
  });

  describe('the armed sweep (#2525)', () => {
    it('an arm raised by ANOTHER replica is closed by this one, and consumed', async () => {
      // okf-server runs with replicas>=2: the pod that raised the arm is not
      // the pod that serves the next start. The database copy of the arm is
      // what makes the strand closable at all.
      const faults = { close: 0, wholesale: 0 };
      const { fresh, mockDb } = await withServer(faults);
      await fresh.sweepInterruptedOnce(); // the boot sweep — the one-shot latch is spent
      seedRepo(mockDb, 'r1', { status: 'queued', started_at: 'T1' });
      // The arm is another replica's: the document key is the sweep's
      // business — the row carries the run's identity, which is what the
      // close is scoped to.
      mockDb.collection(ARM_COLLECTION).save({
        _key: 'an-arm-of-another-replica',
        repo_id: 'r1',
        started_at: 'T1',
        patch: FAILED_PATCH,
        replace: false
      });

      await fresh.sweepInterruptedOnce();

      expect(readRepo(mockDb, 'r1').conversion.status).toBe('failed');
      expect(readRepo(mockDb, 'r1').conversion.error).toBe('the run failed');
      expect(Object.keys(arms(mockDb))).toHaveLength(0); // the arm is consumed
    });

    it('an arm whose DATABASE write failed is PUBLISHED by the next sweep', async () => {
      // The database is usually WHY the close failed, so the arm's own write
      // failed too. The strand stays in this process — and the next sweep
      // publishes it, so the OTHER replicas can close it as well (#2525).
      const faults = { close: 2, wholesale: 0 };
      const { fresh, mockDb } = await withServer(faults);
      await fresh.sweepInterruptedOnce(); // the boot sweep — the one-shot latch is spent
      seedRepo(mockDb, 'r1', { status: 'adding', started_at: 'T1' });
      const armHandle = mockDb.collection(ARM_COLLECTION);
      // The arm's own write fails twice (the database is down) …
      armHandle.save.mockImplementationOnce(async () => {
        throw new Error('db down');
      });
      armHandle.save.mockImplementationOnce(async () => {
        throw new Error('db down');
      });

      await fresh.closeConversionDurably('r1', 'T1', FAILED_PATCH);
      expect(Object.keys(arms(mockDb))).toHaveLength(0); // not published yet

      // … and the next sweep publishes it. The close still fails (the
      // database is still down), so the strand stays armed — but it is in
      // the durable copy now, where any replica can find it.
      faults.close = 1;
      await fresh.sweepInterruptedOnce();

      expect(Object.keys(arms(mockDb))).toHaveLength(1); // published
      expect(readRepo(mockDb, 'r1').conversion.status).toBe('adding'); // not closed yet
    });
  });
});
