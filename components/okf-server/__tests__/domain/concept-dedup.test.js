// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Seam tests for the concept-dedup factory (src/domain/concept-dedup/service.js).
// The through-shim suite (__tests__/concept-dedup.test.js) drives the real
// hexagon with the REAL validation machinery over a single-page mock db;
// these pin the factory contracts it cannot reach: the results-cache HITS
// (a warm stamp answers from the cache, job.cached true, zero store loads),
// the cache INVALIDATIONS (a moved version stamp, a prune), the MULTI-PAGE
// load loop (offsets march, onProgress counts, a short page ends it), and
// the nearCap opt pass-through to the injected finder.

const { createConceptDedup } = require('../../src/domain/concept-dedup/service');
<<<<<<< HEAD
const { createJobRegistry } = require('../../services/job-registry');
=======
const { createJobRegistry } = require('../../src/domain/import/job-registry');
>>>>>>> origin/main

const ROW = (id) => ({
  concept_id: id,
  title: id,
  links: [],
  body: 'body ' + id,
  updated_at: '2026-11-01T00:00:00.000Z'
});
const PAGE = 400;

function makeDeps(overrides = {}) {
  const store = {
    repoVersionStamp: jest.fn(async () => ({ count: 2, stamp: '2026-11-01T00:00:00.000Z' })),
<<<<<<< HEAD
    // Keyset cursor: the first page asks with lastId '', the short page ends
    // the walk. Keying on the cursor (not an offset) keeps the default mock
    // exercising real rows instead of a vacuous empty analysis.
    loadDedupPage: jest.fn(async (_repo, lastId, _page) => (lastId === '' ? [ROW('a'), ROW('b')] : []))
  };
  const deps = {
    store,
    jobs: createJobRegistry({ prefix: 'dd' }),
    nearDupFinder: jest.fn((rows) => ({ groups: [], complete: true, comparisons: rows.length, cap: null })),
    // The corpus evidence pair (#2694), injected by the host in production:
    // the walk's ids cover its rows here.
    listEligibleIds: jest.fn(async () => ['a', 'b']),
    gradeLoad: jest.fn((rows, ids) => {
      const read = new Set(rows.map((r) => r.concept_id));
      const missed = ids.filter((id) => !read.has(id));
      const complete = missed.length === 0 && rows.length >= ids.length;
      return {
        load_complete: complete,
        load_partial_reason: complete ? null : missed.length > 0 ? 'rows_missing' : 'duplicate_ids',
        missed: missed.length
      };
    }),
=======
    loadDedupPage: jest.fn(async (_repo, offset, _page) => (offset === 0 ? [ROW('a'), ROW('b')] : []))
  };
  const deps = {
    store,
    jobs: createJobRegistry({ prefix: 'dd', mintSuffix: () => 't0' }),
    nearDupFinder: jest.fn((rows) => ({ groups: [], complete: true, comparisons: rows.length, cap: null })),
>>>>>>> origin/main
    deleteConcept: jest.fn(async () => ({ meta: 1, chunks: 1, has_source: 1, links_to: 1, entity: 1 })),
    audit: { writeAudit: jest.fn(async () => ({})) },
    logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
    withSpan: jest.fn(async (name, fn) => fn()),
    sha256Hex: jest.fn((s) => 'h:' + s),
    clockNow: () => new Date('2026-12-15T00:00:00.000Z')
  };
  const eff = { ...deps, ...overrides };
  return { ...eff, _store: eff.store }; // derive from the EFFECTIVE deps — an override must win
}

async function settle(svc, job) {
<<<<<<< HEAD
  // getAnalysisJob is async (the registry may answer from a mirrored doc).
  let snap = await svc.getAnalysisJob(job.job_id);
  for (let i = 0; i < 200 && snap && snap.status === 'running'; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
    snap = await svc.getAnalysisJob(job.job_id);
=======
  let snap = svc.getAnalysisJob(job.job_id);
  for (let i = 0; i < 200 && snap && snap.status === 'running'; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
    snap = svc.getAnalysisJob(job.job_id);
>>>>>>> origin/main
  }
  return snap;
}

describe('concept-dedup factory — the results cache', () => {
  test('a WARM stamp answers from the cache: job.cached, zero extra store loads', async () => {
    const deps = makeDeps();
    const svc = createConceptDedup(deps);
    const snap1 = await settle(svc, svc.startAnalysis('r-1'));
    expect(snap1.status).toBe('done');
    expect(snap1.cached).toBeUndefined();
    const loads1 = deps._store.loadDedupPage.mock.calls.length;
    const snap2 = await settle(svc, svc.startAnalysis('r-1'));
    expect(snap2.status).toBe('done');
    expect(snap2.cached).toBe(true);
    expect(deps._store.loadDedupPage.mock.calls.length).toBe(loads1);
  });

  test('a MOVED version stamp invalidates: the next analysis reloads (not cached)', async () => {
    const deps = makeDeps();
    const svc = createConceptDedup(deps);
    await settle(svc, svc.startAnalysis('r-1'));
    deps._store.repoVersionStamp.mockResolvedValueOnce({ count: 3, stamp: '2026-12-01T00:00:00.000Z' });
    const snap2 = await settle(svc, svc.startAnalysis('r-1'));
    expect(snap2.status).toBe('done');
    expect(snap2.cached).toBeUndefined();
    expect(snap2.result.version).toBe('3:2026-12-01T00:00:00.000Z');
  });

  test('a PRUNE invalidates: the next analysis reloads (no stale panel)', async () => {
    const deps = makeDeps();
    const svc = createConceptDedup(deps);
    await settle(svc, svc.startAnalysis('r-1'));
    const loads1 = deps._store.loadDedupPage.mock.calls.length;
    await svc.pruneDuplicates('r-1', { group: ['a', 'b'], keeper: 'a', prune: ['b'], actor: {} });
    const snap2 = await settle(svc, svc.startAnalysis('r-1'));
    expect(snap2.cached).toBeUndefined();
    expect(deps._store.loadDedupPage.mock.calls.length).toBe(loads1 + 1);
  });
});

describe('concept-dedup factory — the paged load loop', () => {
<<<<<<< HEAD
  test('pages march by the concept_id keyset until a short page; the envelope counts every row', async () => {
    const deps = makeDeps();
    // #2579 - the second page starts AFTER the last id of the first: the
    // store receives that id as its cursor, never a shifting offset.
    const rows = Array.from({ length: PAGE * 2 }, (_, i) => ROW('c' + String(i).padStart(4, '0')));
    // The tail rides the short page ONCE: re-serving it would put a duplicate
    // concept_id in the corpus, which #2805 refuses before any grouping.
    let tailServed = false;
    deps._store.loadDedupPage.mockImplementation(async (_repo, lastId) => {
      const after = lastId === '' ? rows : rows.filter((r) => r.concept_id > lastId);
      if (after.length > PAGE) return after.slice(0, PAGE);
      if (tailServed) return [];
      tailServed = true;
      return [...after, ROW('tail')]; // the short page ends the loop
    });
    const svc = createConceptDedup(deps);
    const snap = await settle(svc, svc.startAnalysis('r-1'));
    const cursors = deps._store.loadDedupPage.mock.calls.map((c) => c[1]);
    // Each page's cursor is the previous page's LAST id (the walk reads
    // forward from it); the short third page is the last ask.
    expect(cursors).toEqual(['', rows[PAGE - 1].concept_id, 'tail']);
    // 800 walked rows plus the tail row the short page carried.
=======
  test('pages march by 400 until a short page; the envelope counts every row', async () => {
    const deps = makeDeps();
    deps._store.loadDedupPage.mockImplementation(async (_repo, offset) => {
      if (offset < PAGE * 2) return Array.from({ length: PAGE }, (_, i) => ROW('r' + offset + '_' + i));
      return [ROW('tail')]; // 801 rows total — the short page ends the loop
    });
    const svc = createConceptDedup(deps);
    const snap = await settle(svc, svc.startAnalysis('r-1'));
    const offsets = deps._store.loadDedupPage.mock.calls.map((c) => c[1]);
    expect(offsets).toEqual([0, PAGE, PAGE * 2]);
>>>>>>> origin/main
    expect(snap.result.concept_count).toBe(PAGE * 2 + 1);
  });
});

<<<<<<< HEAD
describe('concept-dedup factory — the terminal mirror', () => {
  test('a finished analysis AWAITS the registry settle and warns when the mirror did not land (#2481)', async () => {
    // A settle that answers false (the write did not land): the worker must
    // have awaited it and said so. A fire-and-forget settle would let the
    // warn escape the test.
    const settled = [];
    const settleStub = jest.fn(async (job) => {
      settled.push(job.status);
      return false;
    });
    const deps = makeDeps({
      jobs: { create: createJobRegistry({ prefix: 'dd' }).create, get: async (_id) => null, settle: settleStub }
    });
    const svc = createConceptDedup(deps);
    svc.startAnalysis('r-1');
    // Wait for the terminal settle instead of a fixed sleep: the analysis is
    // async (store loads, then the awaited settle), and a loaded CI runner
    // outruns 20 ms. Bounded like the settle helper above.
    for (let i = 0; i < 200 && settleStub.mock.calls.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // Without the terminal settle the doc keeps its initial 'running'
    // snapshot and a cross-replica poll past the lease window rewrites a
    // SUCCESSFUL job to failed.
    expect(settleStub).toHaveBeenCalledWith(expect.objectContaining({ status: 'done' }), { immediate: true });
    expect(settled).toEqual(['done']);
    expect(deps.logger.warn).toHaveBeenCalledWith(
      'OKF dedup analysis: terminal state not yet mirrored to the shared doc',
      expect.objectContaining({ job_id: expect.any(String) })
    );
  });

  test('the finished_at stamp comes from the injected clock', async () => {
    const deps = makeDeps();
    const svc = createConceptDedup(deps);
    const snap = await settle(svc, svc.startAnalysis('r-1'));
    expect(snap.finished_at).toBe('2026-12-15T00:00:00.000Z');
  });
});

=======
>>>>>>> origin/main
describe('concept-dedup factory — the nearCap pass-through', () => {
  test('opts.nearCap reaches the injected finder as {cap}; bare opts stay {}', () => {
    const deps = makeDeps();
    const svc = createConceptDedup(deps);
    svc.groupDuplicates([ROW('a'), ROW('b')], { nearCap: 5 });
    expect(deps.nearDupFinder).toHaveBeenLastCalledWith(expect.anything(), { cap: 5 });
    svc.groupDuplicates([ROW('a'), ROW('b')]);
    expect(deps.nearDupFinder).toHaveBeenLastCalledWith(expect.anything(), {});
  });
});
<<<<<<< HEAD

describe('concept-dedup factory — a duplicate-id corpus is REFUSED (#2805)', () => {
  // Two meta rows sharing one id (a corrupt corpus: the unique index on
  // (repo_id, concept_id) prevents it in normal operation) used to collapse
  // into ONE id-keyed group: a group mixing two DIFFERENT bodies carried the
  // 'exact' signal, and the bulk-prune offer it fed counts a group's members
  // as prunable duplicates of the keeper.
  test('refuses and names the duplicated id, never groups it', async () => {
    const deps = makeDeps();
    const svc = createConceptDedup(deps);
    const rows = [ROW('dup'), { ...ROW('dup'), body: 'another body' }, ROW('solo')];
    await expect(svc.groupDuplicates(rows)).rejects.toMatchObject({ code: 'DEDUP_DUPLICATE_IDS' });
    // The refusal names what it refused, so the operator can repair the corpus.
    await expect(svc.groupDuplicates(rows)).rejects.toThrow(/'dup'/);
  });

  test('the id enumeration is capped (a corrupt corpus can carry thousands)', async () => {
    const deps = makeDeps();
    const svc = createConceptDedup(deps);
    const rows = [];
    for (let i = 0; i < 12; i += 1) {
      const id = `dup-${String(i).padStart(2, '0')}`;
      rows.push(ROW(id), { ...ROW(id), body: `body ${i}b` });
    }
    const caught = await svc.groupDuplicates(rows).catch((e) => e);
    expect(caught.code).toBe('DEDUP_DUPLICATE_IDS');
    // The first ids name the corruption; the tail is counted, not spelled.
    expect(caught.message).toContain('dup-00');
    expect(caught.message).toContain('more');
    expect(caught.message).not.toContain('dup-11');
    expect(caught.message.length).toBeLessThan(500);
  });

  test('the named slice is bounded in LENGTH, not only in count', async () => {
    const deps = makeDeps();
    const svc = createConceptDedup(deps);
    const rows = [];
    for (let i = 0; i < 3; i += 1) {
      const longId = `very-long-corrupt-id-${'x'.repeat(200)}-${i}`;
      rows.push(ROW(longId), { ...ROW(longId), body: `body ${i}b` });
    }
    const caught = await svc.groupDuplicates(rows).catch((e) => e);
    expect(caught.code).toBe('DEDUP_DUPLICATE_IDS');
    expect(caught.message.length).toBeLessThan(500);
  });
});
=======
>>>>>>> origin/main
