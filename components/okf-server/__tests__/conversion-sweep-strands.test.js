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

jest.mock('../shared-lib/db-connection-service', () => ({
  getConnection: jest.fn(),
  getDb: jest.fn()
}));
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn((_n, fn) => fn({ setAttribute: jest.fn() }))
}));

const ARM_COLLECTION = 'okf_conversion_arms';

/**
 * A modelling database: the statements are DISPATCHED ON and their effects
 * applied — the mock answers the question the statement asks, so a
 * production statement that dropped a predicate is a different statement and
 * the mock refuses to answer for it.
 */
function createServer() {
  const repos = new Map();
  const arms = new Map();
  const calls = [];
  const faults = { close: 0, wholesale: 0, armSave: 0 };

  const db = {
    query: jest.fn(async (aql, bind) => {
      calls.push({ aql, bind });
      // The armed strands: a bare collection scan.
      if (/FOR\s+a\s+IN\s+@@arms\s+RETURN\s+a/.test(aql)) {
        return { all: async () => [...arms.values()].map((a) => ({ ...a })) };
      }
      // The ownership-scoped close: the record that still carries the armed
      // run's token, and only that one. NO terminal exclusion: a boot sweep
      // on another replica merges 'failed' into a record this run still
      // owns (#2482), and the run must be able to record its true outcome
      // over that flip.
      if (/RETURN 1/.test(aql)) {
        if (faults.close > 0) {
          faults.close -= 1;
          throw new Error('db down');
        }
        const repo = repos.get(bind.repo_id);
        const conv = repo && repo.conversion;
        if (!conv || conv.started_at !== bind.startedAt) {
          return { all: async () => [] };
        }
        repo.conversion = bind.mergeObjects ? { ...conv, ...bind.patch } : { ...bind.patch };
        return { all: async () => [1] };
      }
      // The whole-collection boot sweep: every non-terminal record.
      if (/NOT IN @terminal/.test(aql)) {
        if (faults.wholesale > 0) {
          faults.wholesale -= 1;
          throw new Error('db down');
        }
        for (const repo of repos.values()) {
          const conv = repo && repo.conversion;
          if (!conv || !conv.status || (bind.terminal || []).includes(conv.status)) continue;
          repo.conversion = {
            ...conv,
            status: 'failed',
            stage: 'failed',
            error: 'interrupted by server restart — start the conversion again',
            code: 'CONVERSION_FAILED',
            summary: null
          };
        }
        return { all: async () => [] };
      }
      return { all: async () => [] };
    }),
    collection: jest.fn((name) => ({
      create: jest.fn(async () => {}),
      save: jest.fn(async (doc) => {
        if (name !== ARM_COLLECTION) return doc;
        if (faults.armSave > 0) {
          faults.armSave -= 1;
          const e = new Error('collection or table not found: ' + name);
          e.errorNum = 1203;
          throw e;
        }
        arms.set(doc._key, { ...doc });
        return { ...doc };
      }),
      remove: jest.fn(async (key) => {
        if (name !== ARM_COLLECTION) return { _key: key };
        if (!arms.has(key)) {
          const e = new Error('not found');
          e.code = 404;
          e.errorNum = 1204;
          throw e;
        }
        arms.delete(key);
        return { _key: key };
      }),
      document: jest.fn(async (key) => {
        if (name !== ARM_COLLECTION) return { _key: key };
        if (!arms.has(key)) {
          const e = new Error('not found');
          e.code = 404;
          e.errorNum = 1204;
          throw e;
        }
        return { ...arms.get(key) };
      })
    }))
  };

  return { db, repos, arms, calls, faults };
}

/**
 * Build an isolated module world around the server: jest.resetModules()
 * creates a NEW registry, so the service under test gets a DIFFERENT
 * db-connection-service instance than the one imported at the top of this
 * file.
 */
async function withServer(server) {
  jest.resetModules();
  const dbService = require('../shared-lib/db-connection-service');
  dbService.getConnection.mockResolvedValue(server.db);
  dbService.getDb.mockResolvedValue(server.db);
  const fresh = require('../services/crawl-conversion-service');
  return fresh;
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
      const server = createServer();
      server.repos.set('r1', { repo_id: 'r1', conversion: { status: 'queued', started_at: 'T1' } });
      server.faults.wholesale = 1; // the first sweep fails
      const fresh = await withServer(server);

      await fresh.sweepInterruptedOnce();
      expect(server.repos.get('r1').conversion.status).toBe('queued'); // nothing was reaped

      await fresh.sweepInterruptedOnce();
      // The retry ran: the stranded record is reaped.
      expect(server.repos.get('r1').conversion.status).toBe('failed');
    });

    it('the whole-collection retry waits for an idle process', async () => {
      // The boot-time safety argument — every non-terminal record has no live
      // worker — holds only while no conversion runs in this process. A
      // mid-process re-run over every repository could flip a concurrent
      // conversion's live record to failed.
      const server = createServer();
      server.repos.set('r1', { repo_id: 'r1', conversion: { status: 'queued', started_at: 'T1' } });
      server.faults.wholesale = 1; // the first sweep fails
      const fresh = await withServer(server);

      await fresh.sweepInterruptedOnce(); // fails

      fresh.live.set('r-live', Promise.resolve()); // a conversion runs in this process
      await fresh.sweepInterruptedOnce();
      expect(server.repos.get('r1').conversion.status).toBe('queued'); // the retry waited

      fresh.live.delete('r-live');
      await fresh.sweepInterruptedOnce();
      expect(server.repos.get('r1').conversion.status).toBe('failed'); // and ran when idle
    });

    it('the whole-collection retry waits for an in-flight ZIP import (it takes no reservation)', async () => {
      // The zip path is invisible to the reservation registry (#2523): the
      // import endpoint gates only on the repository's existence and
      // writability. The gate reads the zip registry too, or a wholesale
      // re-run would flip a live import's record to failed mid-run.
      const server = createServer();
      server.repos.set('r1', { repo_id: 'r1', conversion: { status: 'queued', started_at: 'T1' } });
      server.faults.wholesale = 1; // the first sweep fails
      const fresh = await withServer(server);

      await fresh.sweepInterruptedOnce(); // fails

      const handle = fresh.beginZipRun('r-zip');
      await fresh.sweepInterruptedOnce();
      expect(server.repos.get('r1').conversion.status).toBe('queued'); // the retry waited

      fresh.endZipRun(handle);
      await fresh.sweepInterruptedOnce();
      expect(server.repos.get('r1').conversion.status).toBe('failed'); // and ran when idle
    });

    it('the gate holds until the LAST concurrent zip import on a repo closes (one handle each)', async () => {
      // Nothing refuses a second zip import on a repository while one runs:
      // a per-repository counter would drop the entry at the FIRST import's
      // close and the gate would go blind on the second while it still runs.
      // Each import holds its OWN handle, and the release removes exactly
      // that one.
      const server = createServer();
      server.repos.set('r1', { repo_id: 'r1', conversion: { status: 'queued', started_at: 'T1' } });
      server.faults.wholesale = 1; // the first sweep fails
      const fresh = await withServer(server);

      await fresh.sweepInterruptedOnce(); // fails

      const first = fresh.beginZipRun('r-zip');
      const second = fresh.beginZipRun('r-zip'); // a second concurrent import on the same repo
      fresh.endZipRun(first); // the first import closes
      await fresh.sweepInterruptedOnce();
      expect(server.repos.get('r1').conversion.status).toBe('queued'); // the second still runs

      fresh.endZipRun(second); // the second import closes
      await fresh.sweepInterruptedOnce();
      expect(server.repos.get('r1').conversion.status).toBe('failed'); // and ran when idle
    });
  });

  describe('the durable close (#2524)', () => {
    it('a terminal write that fails once is retried, and the strand is not armed', async () => {
      const server = createServer();
      server.repos.set('r1', { repo_id: 'r1', conversion: { status: 'adding', started_at: 'T1' } });
      server.faults.close = 1; // the first write fails
      const fresh = await withServer(server);

      const close = await fresh.closeConversionDurably('r1', 'T1', FAILED_PATCH);

      expect(close).toEqual({ written: true, armed: false });
      expect(server.repos.get('r1').conversion.status).toBe('failed');
      expect(server.arms.size).toBe(0); // the retry closed it — nothing to arm
    });

    it('a terminal write that fails TWICE arms the strand, and the arm is PERSISTED', async () => {
      // The keep-soft write this replaces left the repository reading
      // 'running' with no worker — the exact strand #1770 eliminates. The arm
      // is the recovery, and it must survive the pod that raised it.
      const server = createServer();
      server.repos.set('r1', { repo_id: 'r1', conversion: { status: 'adding', started_at: 'T1' } });
      server.faults.close = 2; // both writes fail
      const fresh = await withServer(server);

      const close = await fresh.closeConversionDurably('r1', 'T1', FAILED_PATCH);

      expect(close).toEqual({ written: false, armed: true });
      const arm = server.arms.get('r1');
      expect(arm).toBeTruthy();
      expect(arm.repo_id).toBe('r1');
      expect(arm.started_at).toBe('T1');
      expect(arm.patch).toMatchObject({ status: 'failed', code: 'CONVERSION_FAILED' });
    });

    it('an arm write that hits a missing collection creates it and retries', async () => {
      // ensureCollections runs ONCE, fire-and-forget, at boot: an Arango
      // outage at boot leaves the arm collection uncreated and never
      // retries, and the arm paths swallow their errors — the cross-replica
      // arm would be inert until the next restart. They create the
      // collection on their first failure instead.
      const server = createServer();
      server.repos.set('r1', { repo_id: 'r1', conversion: { status: 'adding', started_at: 'T1' } });
      server.faults.armSave = 1; // the first write fails: the collection is "missing"
      server.faults.close = 2; // the close itself cannot land either
      const fresh = await withServer(server);

      await fresh.closeConversionDurably('r1', 'T1', FAILED_PATCH);

      const arm = server.arms.get('r1');
      expect(arm).toBeTruthy(); // the retry landed
      expect(arm.started_at).toBe('T1');
    });

    it("a foreign 'failed' flip does not silence the run's own close", async () => {
      // A boot sweep on ANOTHER replica merges 'failed' into a record this
      // run still owns (its token is untouched — #2482's cross-pod hazard).
      // The close must be able to record the run's TRUE outcome over that
      // flip: with a terminal exclusion in the predicate, a successful
      // import stayed recorded as failed-interrupted forever.
      const server = createServer();
      server.repos.set('r1', {
        repo_id: 'r1',
        conversion: { status: 'failed', stage: 'failed', started_at: 'T1', summary: null }
      });
      const fresh = await withServer(server);

      const close = await fresh.closeConversionDurably('r1', 'T1', {
        status: 'done',
        stage: 'done',
        summary: { created: 5 }
      });

      expect(close).toEqual({ written: true, armed: false });
      expect(server.repos.get('r1').conversion.status).toBe('done');
      expect(server.repos.get('r1').conversion.summary).toEqual({ created: 5 });
    });
  });

  describe('the armed sweep (#2525)', () => {
    it('an arm raised by ANOTHER replica is closed by this one, and consumed', async () => {
      // okf-server runs with replicas>=2: the pod that raised the arm is not
      // the pod that serves the next start. The database copy of the arm is
      // what makes the strand closable at all.
      const server = createServer();
      const fresh = await withServer(server);
      await fresh.sweepInterruptedOnce(); // the boot sweep — the one-shot latch is spent
      server.repos.set('r1', { repo_id: 'r1', conversion: { status: 'queued', started_at: 'T1' } });
      server.arms.set('r1', {
        _key: 'r1',
        repo_id: 'r1',
        started_at: 'T1',
        patch: FAILED_PATCH,
        replace: false
      });

      await fresh.sweepInterruptedOnce();

      expect(server.repos.get('r1').conversion.status).toBe('failed');
      expect(server.repos.get('r1').conversion.error).toBe('the run failed');
      expect(server.arms.size).toBe(0); // the arm is consumed
    });

    it('the armed close leaves a LIVE record in the same slot alone (#2523)', async () => {
      // The zip-ingest path takes no reservation and is invisible to the
      // registry: its 'adding' record is a LIVE conversion that a status-only
      // guard would flip to failed. The ownership token is what protects it.
      const server = createServer();
      const fresh = await withServer(server);
      await fresh.sweepInterruptedOnce(); // the boot sweep — the one-shot latch is spent
      server.repos.set('r1', { repo_id: 'r1', conversion: { status: 'adding', started_at: 'ZIP-LIVE' } });
      server.arms.set('r1', {
        _key: 'r1',
        repo_id: 'r1',
        started_at: 'T-DEAD',
        patch: FAILED_PATCH,
        replace: false
      });

      await fresh.sweepInterruptedOnce();

      expect(server.repos.get('r1').conversion.status).toBe('adding'); // untouched
      expect(server.repos.get('r1').conversion.started_at).toBe('ZIP-LIVE');
    });
  });
});
