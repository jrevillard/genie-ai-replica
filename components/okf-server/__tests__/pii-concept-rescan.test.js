// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Repo-wide CONCEPT PII rescan (pii-service) — the unblock for a concept
// stuck in pii_state='error'. Covers:
//   - enumeration of the concept rows the publish gate actually reads
//   - the real persisting scanConcept over each of them (not file discovery)
//   - the ASYNC 202 + poll lifecycle (running -> complete) and its in-flight
//     guard, mirroring head-suite's beginRunSuite
//   - NO FALSE ATTESTATION: zero scanned => markRepoPiiScanned is NEVER
//     called and the failure says so (defect 3d)
//   - FAIL-CLOSED preserved: a transport failure stays 'error' and blocking

jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() }))
}));
jest.mock('../shared-lib/metrics', () => ({
  getMeter: () => ({ createCounter: () => ({ add: jest.fn() }) })
}));

// The Presidio sidecar — programmed per test. Every concept scan posts the
// two-region payload {frontmatter, body}, so the mock discriminates on the
// body text to make ONE concept fail.
const mockSidecarPost = jest.fn();
jest.mock('axios', () => ({
  default: { get: jest.fn() },
  get: jest.fn(),
  post: jest.fn(),
  create: jest.fn(() => ({ post: mockSidecarPost }))
}));

const piiService = require('../services/pii-service');
const runLease = require('../lib/run-lease');
const {
  requireCandidateFilter,
  requireLeasePayload,
  requireLeasePredicate,
  runningLeaseLocator
} = require('./mocks/lease-predicate');
const conceptMetaService = require('../services/concept-meta-service');
const mockDb = require('../shared-lib/db-connection-service').__mockDb;

/** Two-region sidecar response (frontmatter + body). */
const sidecarRegions = (fmHits = [], bodyHits = [], bodyText = '') => ({
  data: {
    results: [
      { id: 'frontmatter', hits: fmHits, counts_by_type: {} },
      { id: 'body', text: bodyText, hits: bodyHits, counts_by_type: {} }
    ]
  }
});

/** Seed okf_concepts_meta rows (repo_id + concept_id + stored content). */
function seedConcepts(repo_id, conceptIds, bodyFor = (cid) => `body of ${cid}`) {
  const rows = {};
  for (const cid of conceptIds) {
    rows[cid] = {
      _key: cid,
      repo_id,
      concept_id: cid,
      frontmatter: { title: cid },
      body: bodyFor(cid)
    };
  }
  mockDb._stores.okf_concepts_meta = rows;
  return rows;
}

/** Program the enumeration query — the ONLY subject set this mode reads. */
function programEnumeration(conceptIds) {
  mockDb.query.mockImplementation(async (q) => {
    const text = typeof q === 'string' ? q : q && q.query ? String(q.query) : '';
    // listRepoConceptIds: the concept_id projection over okf_concepts_meta.
    if (text.includes('RETURN m.concept_id')) {
      return { all: async () => [...conceptIds] };
    }
    // assertPiiClean: the per-state COLLECT.
    if (text.includes('COLLECT state = d.pii_state')) {
      return { all: async () => [] };
    }
    // sweepInterruptedScans' AQL UPDATE.
    if (text.includes('PII_SCAN_INTERRUPTED')) {
      return { all: async () => [] };
    }
    return { all: async () => [] };
  });
}

describe('repo-wide CONCEPT PII rescan (the pii_state=error unblock)', () => {
  beforeEach(() => {
    mockDb._reset();
    jest.clearAllMocks();
    // Cases that produce an ERRORED concept now ride out a sidecar worker
    // respawn with real pauses (3 tries x 8/16/24s). Collapse the pause so the
    // suite asserts the behaviour rather than the wall clock.
    process.env.PII_CONCEPT_RETRY_PAUSE_MS = '1';
    // The repo doc must exist — markRepoPiiScanned updates it.
    mockDb._stores.okf_repositories = { repoA: { _key: 'repoA', repo_id: 'repoA', pii_scan_status: 'pending' } };
  });

  afterEach(() => {
    delete process.env.PII_CONCEPT_RETRY_PAUSE_MS;
  });

  describe('listRepoConceptIds (enumeration)', () => {
    it('enumerates every concept_id of the repo, sorted, as bare strings', async () => {
      programEnumeration(['c1', 'c2', 'c3']);
      await expect(piiService.listRepoConceptIds('repoA')).resolves.toEqual(['c1', 'c2', 'c3']);
    });

    it('tolerates a full-doc return (unwraps .concept_id)', async () => {
      mockDb.query.mockResolvedValue({ all: async () => [{ concept_id: 'c1' }, null, { concept_id: 'c2' }] });
      await expect(piiService.listRepoConceptIds('repoA')).resolves.toEqual(['c1', 'c2']);
    });

    it('returns [] without a repo (no repo-wide query)', async () => {
      mockDb.query.mockClear();
      await expect(piiService.listRepoConceptIds(null)).resolves.toEqual([]);
      expect(mockDb.query).not.toHaveBeenCalled();
    });
  });

  describe('scanRepoConcepts (the real persisting scan)', () => {
    it('scans EVERY concept of the repo and persists pii_state on each row', async () => {
      seedConcepts('repoA', ['c1', 'c2', 'c3']);
      programEnumeration(['c1', 'c2', 'c3']);
      mockSidecarPost.mockResolvedValue(sidecarRegions());

      const tally = await piiService.scanRepoConcepts('repoA');

      expect(tally.scanned).toBe(3);
      expect(tally.clean).toBe(3);
      expect(tally.hit).toBe(0);
      expect(tally.error).toBe(0);
      expect(tally.results.map((r) => r.concept_id)).toEqual(['c1', 'c2', 'c3']);
      // The PERSISTING part — this is what the inspect endpoint cannot do.
      const rows = Object.values(mockDb._stores.okf_concepts_meta);
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row.pii_state).toBe('clean');
        expect(row.pii_scanned_at).toEqual(expect.any(String));
      }
      // One sidecar round-trip per concept.
      expect(mockSidecarPost).toHaveBeenCalledTimes(3);
    });

    it('an errored concept comes back error, a clean one comes back clean', async () => {
      seedConcepts('repoA', ['good', 'broken']);
      programEnumeration(['broken', 'good']); // sorted: broken < good
      // FAIL-CLOSED: the sidecar refuses exactly one concept's body.
      mockSidecarPost.mockImplementation(async (_path, body) => {
        const bodyText = (body.texts || []).find((t) => t.id === 'body').text;
        if (bodyText.includes('broken')) throw { code: 'ECONNRESET' };
        return sidecarRegions([], [], bodyText);
      });

      const tally = await piiService.scanRepoConcepts('repoA');

      expect(tally.results.find((r) => r.concept_id === 'broken').pii_state).toBe('error');
      expect(tally.results.find((r) => r.concept_id === 'good').pii_state).toBe('clean');
      expect(tally.clean).toBe(1);
      expect(tally.error).toBe(1);
      // The error is PERSISTED — the gate keeps blocking on it (fail-closed).
      expect(mockDb._stores.okf_concepts_meta.broken.pii_state).toBe('error');
      expect(mockDb._stores.okf_concepts_meta.good.pii_state).toBe('clean');
    });

    it('a PII hit is reported as hit (never silently clean)', async () => {
      seedConcepts('repoA', ['c1']);
      programEnumeration(['c1']);
      mockSidecarPost.mockResolvedValue(
        sidecarRegions([], [{ type: 'EMAIL_ADDRESS', start: 0, end: 11, score: 0.9 }], 'body of c1')
      );
      const tally = await piiService.scanRepoConcepts('repoA');
      expect(tally.hit).toBe(1);
      expect(tally.results[0].pii_state).toBe('hit');
      expect(tally.results[0].pii_hits_summary).toEqual({ EMAIL_ADDRESS: 1 });
    });

    it('reports a vanished meta row as missing, never as a clean pass', async () => {
      seedConcepts('repoA', ['c1']);
      programEnumeration(['c1', 'ghost']); // ghost is enumerated but not stored
      mockSidecarPost.mockResolvedValue(sidecarRegions());

      const tally = await piiService.scanRepoConcepts('repoA');

      expect(tally.scanned).toBe(1); // only c1 actually scanned
      expect(tally.missing).toBe(1);
      expect(tally.results.find((r) => r.concept_id === 'ghost').pii_state).toBeNull();
    });

    it('marks the repo PII-scanned ONLY after concepts were actually scanned', async () => {
      seedConcepts('repoA', ['c1']);
      programEnumeration(['c1']);
      mockSidecarPost.mockResolvedValue(sidecarRegions());
      await piiService.scanRepoConcepts('repoA');
      expect(mockDb._stores.okf_repositories.repoA.pii_scan_status).toBe('complete');
    });

    // ── THE REGRESSION (2026-10-13): a worker respawn must not brick a repo ──
    //
    // The sidecar's uvicorn worker crashes mid-request under sustained scan
    // load (observed: 5 deaths during one 140-concept run). scanConcept
    // correctly fails closed on the reset connection — but recording a
    // PERMANENT pii_state='error' for a failure that heals ~10s later is
    // exactly what made one blip block a repository indefinitely, with no
    // re-scan able to clear it.
    it('a concept whose scan fails ONCE then succeeds is NOT left in error', async () => {
      seedConcepts('repoA', ['c1']);
      programEnumeration(['c1']);
      mockSidecarPost.mockRejectedValueOnce({ code: 'ECONNRESET', message: 'socket hang up' });
      mockSidecarPost.mockResolvedValue(sidecarRegions());

      const out = await piiService.scanRepoConcepts('repoA');

      expect(mockDb._stores.okf_concepts_meta.c1.pii_state).toBe('clean');
      expect(out.error).toBe(0);
      // It really did retry rather than getting lucky on the first call.
      expect(mockSidecarPost.mock.calls.length).toBeGreaterThanOrEqual(2);
      // And the repo is attestable, so the publish gate can pass.
      expect(mockDb._stores.okf_repositories.repoA.pii_scan_status).toBe('complete');
    });

    it('still ends fail-closed when the sidecar is genuinely down, and bounded', async () => {
      seedConcepts('repoA', ['c1']);
      programEnumeration(['c1']);
      mockSidecarPost.mockRejectedValue({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' });

      let caught = null;
      try {
        await piiService.scanRepoConcepts('repoA');
      } catch (e) {
        caught = e;
      }
      // FAIL-CLOSED must survive the resilience work: a permanently-down sidecar
      // is an error, never a silent 'clean' — and the run refuses to attest.
      expect(mockDb._stores.okf_concepts_meta.c1.pii_state).toBe('error');
      expect(caught.code).toBe('PII_SCAN_NOTHING_SCANNED');
      expect(mockDb._stores.okf_repositories.repoA.pii_scan_status).toBe('pending');
      // Bounded, never unbounded. The bounds COMPOUND deliberately: the
      // client's own 3 fast attempts die inside a worker respawn, while the
      // scan worker's slower tries (8/16/24s) outlast it. Worst case is
      // 4 scanConcept calls x 3 client attempts = 12, and only on failure.
      expect(mockSidecarPost.mock.calls.length).toBeLessThanOrEqual(12);
    }, 20000);
  });

  describe('NO FALSE ATTESTATION (defect 3d)', () => {
    it('ZERO concepts => markRepoPiiScanned is NEVER called and the run fails', async () => {
      programEnumeration([]); // discovery matched nothing
      mockSidecarPost.mockResolvedValue(sidecarRegions());

      await expect(piiService.scanRepoConcepts('repoA')).rejects.toMatchObject({
        code: 'PII_SCAN_NOTHING_SCANNED',
        status: 400
      });

      // The repo must NOT be stamped "PII scanned / complete".
      expect(mockDb._stores.okf_repositories.repoA.pii_scan_status).toBe('pending');
      expect(mockSidecarPost).not.toHaveBeenCalled();
    });

    it('EVERY concept errored => also zero scanned => no attestation', async () => {
      seedConcepts('repoA', ['c1', 'c2']);
      programEnumeration(['c1', 'c2']);
      mockSidecarPost.mockRejectedValue({ code: 'ECONNREFUSED' }); // sidecar down

      let caught = null;
      try {
        await piiService.scanRepoConcepts('repoA');
      } catch (e) {
        caught = e;
      }
      expect(caught.code).toBe('PII_SCAN_NOTHING_SCANNED');
      // The per-concept rows ARE honest ('error', fail-closed)…
      expect(mockDb._stores.okf_concepts_meta.c1.pii_state).toBe('error');
      expect(mockDb._stores.okf_concepts_meta.c2.pii_state).toBe('error');
      // …but the repo-level "complete" attestation is withheld.
      expect(mockDb._stores.okf_repositories.repoA.pii_scan_status).toBe('pending');
      // The response says why.
      expect(caught.message).toMatch(/examined no concepts/);
      expect(caught.details.error).toBe(2);
      // Both concepts are errored, and each now rides out the worker-respawn
      // retry (4 scanConcept calls x 3 client attempts = 24 sidecar calls for
      // what used to be 2), so the default 5s budget is too tight.
    }, 20000);
  });

  describe('ASYNC 202 + poll lifecycle', () => {
    it('running -> complete, and the poll returns the tally', async () => {
      seedConcepts('repoA', ['c1', 'c2']);
      programEnumeration(['c1', 'c2']);
      mockSidecarPost.mockResolvedValue(sidecarRegions());

      const { scan_key, done } = await piiService.beginRepoConceptScan('repoA', { actor: { sub: 'curator-1' } });
      expect(scan_key).toMatch(/^p\d+-[0-9a-f]{6}$/);
      // The placeholder is persisted with status 'running' BEFORE the answer.
      const running = await piiService.getRepoConceptScan('repoA', scan_key);
      expect(running.status).toBe('running');
      expect(running.progress).toBeDefined();

      const doc = await done;

      expect(doc.status).toBe('complete');
      expect(doc.scanned).toBe(2);
      expect(doc.clean).toBe(2);
      expect(doc.gate).toBeDefined();
      const polled = await piiService.getRepoConceptScan('repoA', scan_key);
      expect(polled.status).toBe('complete');
      expect(polled.scanned).toBe(2);
      expect(polled.results).toHaveLength(2);
      expect(mockDb._stores.okf_repositories.repoA.pii_scan_status).toBe('complete');
    });

    it('a failed worker still reaches a TERMINAL failed doc (the poll never spins)', async () => {
      programEnumeration([]);
      mockSidecarPost.mockResolvedValue(sidecarRegions());

      const { scan_key, done } = await piiService.beginRepoConceptScan('repoA');
      await expect(done).rejects.toMatchObject({ code: 'PII_SCAN_NOTHING_SCANNED' });

      const polled = await piiService.getRepoConceptScan('repoA', scan_key);
      expect(polled.status).toBe('failed');
      expect(polled.error.code).toBe('PII_SCAN_NOTHING_SCANNED');
      expect(polled.tally.scanned).toBe(0);
    });

    it('in-flight guard: a second scan is 409 and carries the adoptable key in details', async () => {
      seedConcepts('repoA', ['c1']);
      programEnumeration(['c1']);
      // Hold the worker open INSIDE the sidecar call so the lock is provably
      // still held when the second begin arrives.
      let release;
      let entered;
      const reachedSidecar = new Promise((resolve) => {
        entered = resolve;
      });
      mockSidecarPost.mockImplementation(
        () =>
          new Promise((resolve) => {
            release = () => resolve(sidecarRegions());
            entered();
          })
      );

      const first = await piiService.beginRepoConceptScan('repoA');
      await reachedSidecar;
      let caught = null;
      try {
        await piiService.beginRepoConceptScan('repoA');
      } catch (e) {
        caught = e;
      }
      expect(caught.code).toBe('PII_SCAN_IN_FLIGHT');
      expect(caught.status).toBe(409);
      expect(caught.details.scan_key).toBe(first.scan_key);

      release();
      await first.done;
      // The lock is released on completion — a new scan can start.
      mockSidecarPost.mockResolvedValue(sidecarRegions());
      const second = await piiService.beginRepoConceptScan('repoA');
      await second.done;
    });

    it("an orphan 'running' doc (dead worker) is reaped to failed, not spun on", async () => {
      // No live lock for this key — a restart left it running.
      mockDb._stores.okf_pii_scan_runs = {
        orphan: { _key: 'orphan', repo_id: 'repoA', status: 'running', created_at: new Date().toISOString() }
      };
      const doc = await piiService.getRepoConceptScan('repoA', 'orphan');
      expect(doc.status).toBe('failed');
      expect(doc.error.code).toBe('PII_SCAN_INTERRUPTED');
      expect(mockDb._stores.okf_pii_scan_runs.orphan.status).toBe('failed');
    });

    it('a foreign/unknown scan key 404s (anti-enumeration)', async () => {
      mockDb._stores.okf_pii_scan_runs = {
        k1: { _key: 'k1', repo_id: 'repoB', status: 'complete', created_at: new Date().toISOString() }
      };
      await expect(piiService.getRepoConceptScan('repoA', 'k1')).rejects.toMatchObject({
        code: 'PII_SCAN_NOT_FOUND',
        status: 404
      });
    });
  });

  describe('boot sweep (orphans after a restart)', () => {
    it('marks interrupted running scans as failed and reports the count', async () => {
      await piiService.sweepInterruptedScans();
      expect(mockDb.query).toHaveBeenCalledWith(
        expect.stringContaining('PII_SCAN_INTERRUPTED'),
        expect.objectContaining({ staleBefore: expect.any(String) })
      );
    });

    // #2482 — the boot sweep reaps a running scan only when NO replica holds
    // it. The lease rides the scan doc (liveness: {instance, at}); the
    // statement skips a record whose lease is FRESH (a live holder) and
    // reaps one whose lease is absent or stale.
    //
    // The mock APPLIES the statement over the seeded scans (the arango
    // mock cannot evaluate AQL), and it REFUSES a statement that lost the
    // lease predicate — so the sweep's own error handling cannot hide a
    // regression behind a green count.
    /**
     * The sweep's own shape: the statement that filters the running scans
     * AND judges them by the lease. Located by its CLAUSES, not by needles
     * on the raw text: a future statement that merely mentions a status and
     * updates something else (a progress write, a remediation backfill)
     * would pass a needle check and then be contract-checked as the sweep.
     * The lease heartbeat's statements touch the same collection but state
     * no running-status filter.
     */
    const SWEEP_LEG = runningLeaseLocator('d.liveness');
    function isSweepStatement(text) {
      return SWEEP_LEG.test(text);
    }

    function programLeaseAwareSweep() {
      mockDb.query.mockImplementation(async (q, bind) => {
        const text = typeof q === 'string' ? q : q && q.query ? String(q.query) : '';
        // The sweep is keyed on its SHAPE: the statement that filters the
        // running scans AND updates them. Not on the collection (the lease
        // heartbeat's statements touch the same one) and not on the error
        // vocabulary (a renamed failure code is outside the pinned
        // contract, and keying on it would silently stop the contract
        // check).
        if (!isSweepStatement(text)) return { all: async () => [] };
        // The statement's contract: the records it may touch, the lease
        // predicate that exempts the ones a live holder still owns, and
        // the payload it writes. A clause that is present but inert
        // (negated), reconnected (|| -> &&) or added changes what the
        // sweep reaps — and a needle check is satisfied by all of them.
        requireCandidateFilter(text, "FILTER d.status == 'running'", 'boot sweep', 'd.liveness');
        requireLeasePredicate(
          text,
          'd.liveness',
          'FILTER d.liveness == null || d.liveness.at == null || ' +
            'd.liveness.instance == null || d.liveness.at <= @staleBefore',
          'boot sweep'
        );
        requireLeasePayload(text, 'liveness', 'null', 'boot sweep');
        // The TERMINAL status the sweep writes is the reap's effect: the
        // mock below models it, so an unpinned payload let the mock model a
        // statement that writes another state (mutation: 'error' kept every
        // test green).
        requireLeasePayload(text, 'status', "'failed'", 'boot sweep');
        const staleBefore = Date.parse(bind.staleBefore);
        const scans = Object.values(mockDb._stores.okf_pii_scan_runs || {});
        const reaped = [];
        for (const doc of scans) {
          if (doc.status !== 'running') continue;
          const lease = doc.liveness;
          const live = lease && lease.at && lease.instance && Date.parse(lease.at) > staleBefore;
          if (live) continue; // a live holder keeps its scan
          doc.status = 'failed';
          doc.error = { code: 'PII_SCAN_INTERRUPTED' };
          doc.liveness = null;
          reaped.push(doc);
        }
        return { all: async () => reaped.map(() => 1) };
      });
    }

    it('#2482 — the sweep leaves a scan a PEER replica holds alone and reaps the others', async () => {
      mockDb._stores.okf_pii_scan_runs = {
        peerLive: {
          _key: 'peerLive',
          repo_id: 'repoA',
          status: 'running',
          created_at: new Date().toISOString(),
          liveness: { instance: 'other-replica-host', at: new Date().toISOString() }
        },
        peerDead: {
          _key: 'peerDead',
          repo_id: 'repoA',
          status: 'running',
          created_at: new Date().toISOString(),
          liveness: { instance: 'dead-replica-host', at: new Date(Date.now() - 10 * 60 * 1000).toISOString() }
        },
        orphan: { _key: 'orphan', repo_id: 'repoA', status: 'running', created_at: new Date().toISOString() }
      };
      programLeaseAwareSweep();

      const swept = await piiService.sweepInterruptedScans();

      expect(swept).toBe(2);
      expect(mockDb._stores.okf_pii_scan_runs.peerLive.status).toBe('running');
      expect(mockDb._stores.okf_pii_scan_runs.peerDead.status).toBe('failed');
      expect(mockDb._stores.okf_pii_scan_runs.orphan.status).toBe('failed');
      // The swept doc carries no lease: a terminal doc is never a holder.
      expect(mockDb._stores.okf_pii_scan_runs.orphan.liveness).toBeNull();
    });

    it('#2482 — the sweep binds a cutoff that is already in the PAST', async () => {
      // The lease-aware mock: the statement's contract is checked
      // CANONICALLY here (the clause set it states), not by needles.
      programLeaseAwareSweep();
      await piiService.sweepInterruptedScans();
      const call = mockDb.query.mock.calls.find((c) => isSweepStatement(String(c[0])));
      expect(call).toBeDefined();
      const [, params] = call;
      // The cutoff is a real instant, in the past: a cutoff in the future
      // would spare every stale scan.
      //
      // The statement's CONTRACT is checked here — the lease-aware mock
      // refuses a statement whose candidate filter, lease predicate or
      // lease payload moved. What the contract never covered is the BIND:
      // the value the cutoff carries.
      expect(Date.parse(params.staleBefore)).toBeLessThan(Date.now());
    });
  });

  // #2482 — the cross-replica lease on a running rescan.
  describe('#2482 — the lease on a running rescan', () => {
    const FRESH_FOREIGN = () => ({ instance: 'other-replica-host', at: new Date().toISOString() });
    const STALE_FOREIGN = () => ({
      instance: 'dead-replica-host',
      at: new Date(Date.now() - 10 * 60 * 1000).toISOString()
    });

    it('the scan start stamps the lease (a peer can see this replica holds it)', async () => {
      seedConcepts('repoA', ['c1']);
      programEnumeration(['c1']);
      mockSidecarPost.mockResolvedValue(sidecarRegions());

      const { scan_key, done } = await piiService.beginRepoConceptScan('repoA');
      const inFlight = mockDb._stores.okf_pii_scan_runs[scan_key];
      expect(inFlight.liveness).toBeDefined();
      expect(inFlight.liveness.instance).toContain(require('os').hostname());
      await done;
      // The terminal doc carries no lease — the scan is over.
      expect(mockDb._stores.okf_pii_scan_runs[scan_key].liveness).toBeFalsy();
    });

    it('#2482 — the scan starts the lease HEARTBEAT (a long scan outlives its stamp)', async () => {
      seedConcepts('repoA', ['c1']);
      programEnumeration(['c1']);
      mockSidecarPost.mockResolvedValue(sidecarRegions());
      const spy = jest.spyOn(runLease, 'startLeaseHeartbeat');

      const { scan_key, done } = await piiService.beginRepoConceptScan('repoA');

      expect(spy).toHaveBeenCalledWith(expect.anything(), 'okf_pii_scan_runs', scan_key, expect.any(Number));
      await done;
      spy.mockRestore();
    });

    it('#2482 — the poll answer carries no lease stamp (the instance id never leaves the host)', async () => {
      mockDb._stores.okf_pii_scan_runs = {
        done1: {
          _key: 'done1',
          repo_id: 'repoA',
          status: 'complete',
          created_at: new Date().toISOString(),
          liveness: { instance: 'pod-1:42', at: new Date().toISOString() },
          scanned: 1
        }
      };
      const doc = await piiService.getRepoConceptScan('repoA', 'done1');
      expect(doc.liveness).toBeUndefined();
      expect(doc.scanned).toBe(1);
    });

    it('the poll does NOT reap a scan a PEER replica still holds (it waits)', async () => {
      mockDb._stores.okf_pii_scan_runs = {
        peerLive: {
          _key: 'peerLive',
          repo_id: 'repoA',
          status: 'running',
          created_at: new Date().toISOString(),
          liveness: FRESH_FOREIGN()
        }
      };
      const doc = await piiService.getRepoConceptScan('repoA', 'peerLive');
      expect(doc.status).toBe('running');
      expect(mockDb._stores.okf_pii_scan_runs.peerLive.status).toBe('running');
    });

    it('the poll still reaps a scan whose peer lease is STALE (the holder died)', async () => {
      mockDb._stores.okf_pii_scan_runs = {
        peerDead: {
          _key: 'peerDead',
          repo_id: 'repoA',
          status: 'running',
          created_at: new Date().toISOString(),
          liveness: STALE_FOREIGN()
        }
      };
      const doc = await piiService.getRepoConceptScan('repoA', 'peerDead');
      expect(doc.status).toBe('failed');
      expect(doc.error.code).toBe('PII_SCAN_INTERRUPTED');
    });
  });

  describe('the concept rows are the ones the publish gate reads', () => {
    it('a rescan writes pii_state onto okf_concepts_meta (version-service gate subject)', async () => {
      seedConcepts('repoA', ['c1']);
      programEnumeration(['c1']);
      mockSidecarPost.mockRejectedValue({ code: 'ETIMEDOUT' });

      await piiService.scanRepoConcepts('repoA').catch(() => {});

      const row = mockDb._stores.okf_concepts_meta.c1;
      expect(row.pii_state).toBe('error');
      expect(row.concept_id).toBe('c1');
      expect(row.repo_id).toBe('repoA');
      // getConceptMeta (the same loader inspectPii uses) sees it.
      const meta = await conceptMetaService.getConceptMeta('repoA', 'c1');
      expect(meta.pii_state).toBe('error');
    });
  });
  // #2816 — the store-backed claim. The in-process map is per-process: a
  // second POST landing on ANOTHER replica passed its own empty map and ran a
  // second concurrent rescan — two workers overwriting pii_state on the same
  // concept rows, exactly the race the drain freeze exists to prevent. The
  // claim is a doc keyed by repo (atomic: a save on a taken key throws the
  // unique-constraint violation), leased with the shared vocabulary, stolen
  // only when its holder is provably gone, released at every terminal state.
  describe('#2816 — the store-backed claim (one rescan per repo, across replicas)', () => {
    const claimKey = 'claim:concept_scan:repoA';

    function seedForeignClaim(liveness) {
      mockDb._stores.okf_pii_scan_runs = {
        [claimKey]: {
          _key: claimKey,
          repo_id: 'repoA',
          kind: 'concept_scan_claim',
          scan_key: 'p1-peer1',
          created_at: new Date().toISOString(),
          liveness
        }
      };
    }

    // The REAL save semantics the claim's atomicity rests on: a save on an
    // existing _key throws the unique-constraint violation (errorNum 1210).
    // The lenient mock overwrites, so the claim save is given the driver's
    // rule here — the same simulation studio-draft's test uses.
    function programRealSaveSemantics() {
      const handle = mockDb.collection('okf_pii_scan_runs');
      const realSave = handle.save.getMockImplementation();
      handle.save.mockImplementation(async (doc) => {
        const s = mockDb._stores.okf_pii_scan_runs;
        if (doc && doc._key && s[doc._key]) {
          const e = new Error('unique constraint violated');
          e.errorNum = 1210;
          e.code = 409;
          throw e;
        }
        return realSave(doc);
      });
    }

    it('a FRESH FOREIGN claim 409s with the adoptable key; no scan is minted', async () => {
      seedConcepts('repoA', ['c1']);
      programEnumeration(['c1']);
      mockSidecarPost.mockResolvedValue(sidecarRegions());
      seedForeignClaim({ instance: 'other-replica-host:1', at: new Date().toISOString() });
      programRealSaveSemantics();

      let caught = null;
      try {
        await piiService.beginRepoConceptScan('repoA');
      } catch (e) {
        caught = e;
      }
      expect(caught.code).toBe('PII_SCAN_IN_FLIGHT');
      expect(caught.status).toBe(409);
      expect(caught.details.scan_key).toBe('p1-peer1');
      // No scan doc was minted: the claim is the only doc in the collection.
      expect(Object.keys(mockDb._stores.okf_pii_scan_runs)).toEqual([claimKey]);
      expect(mockSidecarPost).not.toHaveBeenCalled();
    });

    // The lease-reap simulation both claim handlers share: a claim whose
    // lease names a holder still inside the window is LIVE.
    function claimLeaseIsLive(doc, staleBeforeMs) {
      const lease = doc && doc.liveness;
      return !!(lease && lease.at && lease.instance && Date.parse(lease.at) > staleBeforeMs);
    }

    // The claim's REMOVE statements, evaluated: the STEAL (keyed on the claim,
    // under the lease reap rule) and the TERMINAL RELEASE (keyed on the claim
    // AND the releasing run's own scan_key — a stolen claim never matches it).
    function programClaimStatements() {
      const enumeration = mockDb.query.getMockImplementation();
      mockDb.query.mockImplementation(async (q, bind) => {
        const text = typeof q === 'string' ? q : q && q.query ? String(q.query) : '';
        if (text.includes('REMOVE') && text.includes('d.scan_key == @scan_key')) {
          const s = mockDb._stores.okf_pii_scan_runs;
          const d = s[bind.key];
          if (d && d.scan_key === bind.scan_key) delete s[bind.key];
          return { all: async () => [1] };
        }
        if (text.includes('REMOVE') && text.includes('d._key == @key') && text.includes('staleBefore')) {
          // The steal statement's contract is pinned canonically, like the
          // sweep's: a needle-matched handler that computed the reap rule
          // itself would pass even with the predicate dropped from the AQL.
          const { requireLeasePredicate } = require('./mocks/lease-predicate');
          requireLeasePredicate(
            text,
            'd.liveness',
            'FILTER d.liveness == null || d.liveness.at == null || ' +
              'd.liveness.instance == null || d.liveness.at <= @staleBefore',
            'claim steal'
          );
          const staleBefore = Date.parse(bind.staleBefore);
          const claim = mockDb._stores.okf_pii_scan_runs[claimKey];
          if (claim && !claimLeaseIsLive(claim, staleBefore)) {
            delete mockDb._stores.okf_pii_scan_runs[claimKey];
            return { all: async () => [1] };
          }
          return { all: async () => [] };
        }
        return enumeration(q, bind);
      });
    }

    it('a STALE FOREIGN claim is stolen; the scan runs; the claim is released at the end', async () => {
      seedConcepts('repoA', ['c1']);
      programEnumeration(['c1']);
      mockSidecarPost.mockResolvedValue(sidecarRegions());
      seedForeignClaim({
        instance: 'dead-replica-host:9',
        at: new Date(Date.now() - 10 * 60 * 1000).toISOString()
      });
      programRealSaveSemantics();
      programClaimStatements();

      const { scan_key, done } = await piiService.beginRepoConceptScan('repoA');
      expect(scan_key).not.toBe('p1-peer1');
      const doc = await done;
      expect(doc.status).toBe('complete');
      // The claim is released: the repo may be scanned again on any replica.
      expect(mockDb._stores.okf_pii_scan_runs[claimKey]).toBeUndefined();
      // The scan doc itself remains (the poll + the history read it).
      expect(mockDb._stores.okf_pii_scan_runs[scan_key].kind).toBe('concept_scan');
    });

    it('a terminal release never deletes a claim a peer has TAKEN OVER (review 1)', async () => {
      // Our lease went silent (>60 s DB stall), a peer legitimately stole the
      // claim and started its own scan; our scan then finishes. A release by
      // KEY alone would erase the PEER's live claim and leave the repo
      // unguarded for a third concurrent rescan — the run-lease own-instance
      // rule: a finishing run must not erase the claim of the replica that
      // took over.
      seedConcepts('repoA', ['c1']);
      programEnumeration(['c1']);
      mockSidecarPost.mockResolvedValue(sidecarRegions());
      programClaimStatements();

      const { done } = await piiService.beginRepoConceptScan('repoA');
      // The peer's steal: its claim names ITS scan with a FRESH lease.
      const claim = mockDb._stores.okf_pii_scan_runs[claimKey];
      claim.scan_key = 'p9-peer9';
      claim.liveness = { instance: 'peer-host:7', at: new Date().toISOString() };

      await done; // our terminal release fires here
      expect(mockDb._stores.okf_pii_scan_runs[claimKey]).toBeDefined();
      expect(mockDb._stores.okf_pii_scan_runs[claimKey].scan_key).toBe('p9-peer9');
    });

    it('the poll refuses a claim document (a guessable key never reads as a run)', async () => {
      mockDb._stores.okf_pii_scan_runs = {
        [claimKey]: {
          _key: claimKey,
          repo_id: 'repoA',
          kind: 'concept_scan_claim',
          scan_key: 'p1-peer1',
          created_at: new Date().toISOString(),
          liveness: { instance: 'peer-host:7', at: new Date().toISOString() }
        }
      };
      await expect(piiService.getRepoConceptScan('repoA', claimKey)).rejects.toMatchObject({
        code: 'PII_SCAN_NOT_FOUND',
        status: 404
      });
    });

    it('a FAILED scan releases the claim too', async () => {
      seedConcepts('repoA', ['c1']);
      programEnumeration([]); // nothing to scan: the run fails, honestly
      mockSidecarPost.mockResolvedValue(sidecarRegions());
      programClaimStatements();

      const { done } = await piiService.beginRepoConceptScan('repoA');
      expect(mockDb._stores.okf_pii_scan_runs[claimKey]).toBeDefined();
      await expect(done).rejects.toMatchObject({ code: 'PII_SCAN_NOTHING_SCANNED' });
      expect(mockDb._stores.okf_pii_scan_runs[claimKey]).toBeUndefined();
    });

    it('the boot sweep reaps a claim whose holder is gone (and only that one)', async () => {
      mockDb._stores.okf_pii_scan_runs = {
        [claimKey]: {
          _key: claimKey,
          repo_id: 'repoA',
          kind: 'concept_scan_claim',
          scan_key: 'p1-dead',
          created_at: new Date().toISOString(),
          liveness: { instance: 'dead-replica-host:9', at: new Date(Date.now() - 10 * 60 * 1000).toISOString() }
        },
        'claim:concept_scan:repoB': {
          _key: 'claim:concept_scan:repoB',
          repo_id: 'repoB',
          kind: 'concept_scan_claim',
          scan_key: 'p1-live',
          created_at: new Date().toISOString(),
          liveness: { instance: 'other-replica-host:2', at: new Date().toISOString() }
        }
      };
      mockDb.query.mockImplementation(async (q, bind) => {
        const text = typeof q === 'string' ? q : q && q.query ? String(q.query) : '';
        if (text.includes('REMOVE') && text.includes("d.kind == 'concept_scan_claim'")) {
          // The statement's contract: the records it may touch and the lease
          // predicate that exempts a live holder.
          const { requireCandidateFilter, requireLeasePredicate } = require('./mocks/lease-predicate');
          requireCandidateFilter(text, "FILTER d.kind == 'concept_scan_claim'", 'claim sweep', 'd.liveness');
          requireLeasePredicate(
            text,
            'd.liveness',
            'FILTER d.liveness == null || d.liveness.at == null || ' +
              'd.liveness.instance == null || d.liveness.at <= @staleBefore',
            'claim sweep'
          );
          const staleBefore = Date.parse(bind.staleBefore);
          for (const [key, doc] of Object.entries(mockDb._stores.okf_pii_scan_runs)) {
            if (doc.kind !== 'concept_scan_claim') continue;
            if (!claimLeaseIsLive(doc, staleBefore)) delete mockDb._stores.okf_pii_scan_runs[key];
          }
          return { all: async () => [1] };
        }
        // The interrupted-scan sweep's own statement: no running scan seeded.
        return { all: async () => [] };
      });

      await piiService.sweepInterruptedScans();
      expect(mockDb._stores.okf_pii_scan_runs[claimKey]).toBeUndefined();
      expect(mockDb._stores.okf_pii_scan_runs['claim:concept_scan:repoB']).toBeDefined();
    });
  });
});
