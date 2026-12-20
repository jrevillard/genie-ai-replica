// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Story #978 lifecycle — the 100%-defined state machine (David, 2026-08-28):
// submit/approve/publish/ingest/retract transitions, the publish side effects
// (mint + bundle export + serving cleared), the guards, and the delete block
// for an ingested repository. Red-green: FAILS before
// services/lifecycle-service.js exists.

jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() }))
}));
jest.mock('../shared-lib/metrics', () => ({
  getMeter: () => ({ createCounter: () => ({ add: jest.fn() }) })
}));
jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../services/audit-service', () => ({
  writeAudit: jest.fn().mockResolvedValue(null)
}));
jest.mock('../services/concept-meta-service', () => ({
  countByIndexStatus: jest.fn().mockResolvedValue(0),
  requeueRepoForRedrain: jest.fn().mockResolvedValue(0),
  requeueFailedForReingest: jest.fn().mockResolvedValue({ requeued: 0, conceptIds: [] }),
  stampRepoGraphName: jest.fn().mockResolvedValue(0),
  // The concept-document ceiling gate (the plan's §7) — the read lives in
  // concept-meta-service, so the publish path's query order is UNCHANGED.
  listOverCeiling: jest.fn().mockResolvedValue({ count: 0, offenders: [] })
}));
// Story 1.6/1.7 (2026-10-08): the publish path gained the frontmatter
// gate (topic>=3 + forbidden>=1 → write-through → vectorized head).
// Mock the service so the gate passes without TEI/LLM round-trips —
// the gate's own unit behavior is covered by frontmatter tests and
// the live validation; these tests assert mint/export/serving.
jest.mock('../services/frontmatter-service', () => ({
  writeFrontmatterToRepoDoc: jest.fn().mockResolvedValue({ topic: ['t1'], forbidden: ['f1'] }),
  buildVectorizedHead: jest.fn().mockResolvedValue({ dim: 4, vector: [0, 1, 0, 0] }),
  suggestTags: jest.fn().mockResolvedValue({
    topic: ['alpha', 'beta', 'gamma'],
    entity: [],
    scope: 'demo',
    forbidden: ['excluded-topic'],
    summary: 'demo summary',
    keyword: []
  }),
  validateFrontmatter: jest.fn().mockResolvedValue({ validated: true, inconsistencies: [] }),
  readFrontmatterFromRepoDoc: jest.fn().mockResolvedValue(null),
  FrontmatterError: class FrontmatterError extends Error {
    constructor(code, message, status) {
      super(message);
      this.code = code;
      this.status = status;
    }
  }
}));
jest.mock('../services/version-service', () => ({
  mintVersion: jest.fn().mockResolvedValue({ bundle_version: 1, okf_tag: 'okf:v1' }),
  // Publish idempotency (2026-10-12). Default: no prior version has recorded
  // a fingerprint, so the first publish always proceeds. Tests that exercise
  // PUBLISH_NO_CHANGES override currentFingerprint/fingerprintOfCurrentVersion.
  currentFingerprint: jest.fn().mockResolvedValue('live-fp'),
  fingerprintOfCurrentVersion: jest.fn().mockResolvedValue(null)
}));
jest.mock('../services/bundle-export-service', () => ({
  exportBundle: jest.fn().mockResolvedValue({
    file_id: 'file-bundle-1',
    file_name: 'demo-v1.zip',
    bundle_version: 1,
    stored_at: '2026-08-28T10:00:00Z',
    concept_count: 2
  })
}));

const mockDb = require('../shared-lib/db-connection-service').__mockDb;
const lifecycleService = require('../services/lifecycle-service');
const { mintVersion, currentFingerprint, fingerprintOfCurrentVersion } = require('../services/version-service');
const { exportBundle } = require('../services/bundle-export-service');
const repoService = require('../services/repository-service');
const { writeAudit } = require('../services/audit-service');

const REPO = 'aaaa1111-bbbb-4ccc-8ddd-eeeeeeee0001';

function seedRepo(extra = {}) {
  return mockDb.collection('okf_repositories').save({
    _key: REPO,
    repo_id: REPO,
    name: 'Demo',
    domain: 'smoke',
    graph_name: `OKF_${REPO}`,
    lifecycle_state: 'draft',
    version: null,
    deleted_at: null,
    ...extra
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  // clearAllMocks keeps implementations — re-pin the default (empty repo) so a
  // previous test's countByIndexStatus mock (e.g. parsed=41) cannot leak into
  // the ingest tests and flip them onto the async-drain branch.
  require('../services/concept-meta-service').countByIndexStatus.mockResolvedValue(0);
  require('../services/concept-meta-service').requeueFailedForReingest.mockResolvedValue({
    requeued: 0,
    conceptIds: []
  });
  mockDb._reset();
});

// ── RE-INGEST FAILED CONCEPTS (David, 2026-10-14) ──
// The behaviour under test is the part that is easy to get silently wrong: a
// requeue that does NOT arm the drain strands the rows invisibly, because the
// worker's claim query filters on rag_drain_active and only the ingest
// transition ever sets it.
describe('reingestFailed (David 2026-10-14)', () => {
  const cms = () => require('../services/concept-meta-service');

  function seedIngested(extra = {}) {
    return seedRepo({
      lifecycle_state: 'publish',
      version: 3,
      ingested_version: 3,
      ingested_at: '2026-10-01T00:00:00.000Z',
      ingested_graph_name: 'OKF_Demo_v3',
      rag_drain_active: false,
      bundle: { file_id: 'f1', bundle_version: 3 },
      ...extra
    });
  }

  test('requeues the failed rows AND arms the drain (the load-bearing pair)', async () => {
    seedIngested();
    cms().requeueFailedForReingest.mockResolvedValue({ requeued: 2, conceptIds: ['c1', 'c2'] });
    cms().countByIndexStatus.mockResolvedValue(2);

    const res = await lifecycleService.reingestFailed(REPO, {}, { sub: 'steward-1' });

    expect(res).toEqual(expect.objectContaining({ ok: true, requeued: 2 }));
    expect(cms().requeueFailedForReingest).toHaveBeenCalledWith(REPO, { conceptId: null });
    // THE assertion that matters: armed. Without it the rows are never claimed.
    const doc = mockDb._stores.okf_repositories[REPO];
    expect(doc.rag_drain_active).toBe(true);
    expect(doc.rag_ingestion.status).toBe('draining');
  });

  test('scopes to one concept when conceptId is passed', async () => {
    seedIngested();
    cms().requeueFailedForReingest.mockResolvedValue({ requeued: 1, conceptIds: ['sec99'] });
    cms().countByIndexStatus.mockResolvedValue(1);
    const res = await lifecycleService.reingestFailed(REPO, { conceptId: 'sec99' }, {});
    expect(res.requeued).toBe(1);
    expect(cms().requeueFailedForReingest).toHaveBeenCalledWith(REPO, { conceptId: 'sec99' });
  });

  // THE WEDGE: arming with nothing queued pins rag_drain_active true against a
  // 'completed' record; assertWritable's drain branch then freezes every write
  // on the repo with no drain in flight to settle it.
  test('requeued 0 → does NOT arm (a no-op must not become a wedge)', async () => {
    seedIngested();
    cms().requeueFailedForReingest.mockResolvedValue({ requeued: 0, conceptIds: [] });

    const res = await lifecycleService.reingestFailed(REPO, {}, {});

    expect(res).toEqual({ ok: true, requeued: 0, conceptIds: [] });
    const doc = mockDb._stores.okf_repositories[REPO];
    expect(doc.rag_drain_active).toBe(false);
  });

  test('refuses before ingestion (409 NOT_INGESTED) — David: only after ingested', async () => {
    seedRepo({ lifecycle_state: 'publish', ingested_at: null });
    await expect(lifecycleService.reingestFailed(REPO, {}, {})).rejects.toMatchObject({
      code: 'NOT_INGESTED',
      status: 409
    });
    expect(cms().requeueFailedForReingest).not.toHaveBeenCalled();
  });

  test('refuses while a drain is in flight (409 DRAIN_IN_PROGRESS)', async () => {
    seedIngested({ rag_drain_active: true });
    await expect(lifecycleService.reingestFailed(REPO, {}, {})).rejects.toMatchObject({
      code: 'DRAIN_IN_PROGRESS',
      status: 409
    });
    expect(cms().requeueFailedForReingest).not.toHaveBeenCalled();
  });

  test('assertReingestable accepts a settled ingested repo', () => {
    expect(() => lifecycleService.assertReingestable({ ingested_at: 'x', rag_drain_active: false })).not.toThrow();
  });

  test('audits repo.reingest with the count it actually requeued', async () => {
    seedIngested();
    cms().requeueFailedForReingest.mockResolvedValue({ requeued: 2, conceptIds: ['c1', 'c2'] });
    cms().countByIndexStatus.mockResolvedValue(2);
    await lifecycleService.reingestFailed(REPO, {}, { sub: 'steward-1', name: 'Steward One' });
    expect(require('../services/audit-service').writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'repo.reingest', repo_id: REPO, actor: 'steward-1' })
    );
  });

  test('404s a soft-deleted repo', async () => {
    seedRepo({ lifecycle_state: 'publish', ingested_at: 'x', deleted_at: '2026-10-02T00:00:00.000Z' });
    await expect(lifecycleService.reingestFailed(REPO, {}, {})).rejects.toMatchObject({ status: 404 });
  });
});

// REGRESSION GUARD on the armRagDrain extraction (2026-10-14): the ingest
// transition's arming behaviour must be unchanged after the block moved into a
// shared function.
describe('armRagDrain extraction — ingest still arms', () => {
  test('ingest arms rag_drain_active and requeues as before', async () => {
    const cms2 = require('../services/concept-meta-service');
    seedRepo({
      lifecycle_state: 'publish',
      version: 2,
      ingested_version: null,
      ingested_at: null,
      bundle: { file_id: 'f1', bundle_version: 2 }
    });
    cms2.countByIndexStatus.mockImplementation(async (_repoId, status) => (status === 'parsed' ? 5 : 0));
    await lifecycleService.transition(REPO, 'ingest', { sub: 'steward-1' });
    const doc = mockDb._stores.okf_repositories[REPO];
    expect(doc.rag_drain_active).toBe(true);
    expect(doc.rag_ingestion.concepts_total).toBe(5);
    expect(cms2.stampRepoGraphName).toHaveBeenCalled();
  });
});

describe('lifecycle transitions — the machine, exhaustively', () => {
  test('submit: draft | register → review', async () => {
    for (const from of ['draft', 'register']) {
      mockDb._reset();
      seedRepo({ lifecycle_state: from });
      const res = await lifecycleService.transition(REPO, 'submit', { sub: 'steward-1' });
      expect(res).toMatchObject({ ok: true, action: 'submit', lifecycle_state: 'review' });
      expect(mockDb._stores.okf_repositories[REPO].lifecycle_state).toBe('review');
      expect(writeAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'repo.submit', repo_id: REPO, actor: 'steward-1' })
      );
    }
  });

  test('submit from review is REFUSED (409 INVALID_TRANSITION) — no state is skipped', async () => {
    seedRepo({ lifecycle_state: 'review' });
    await expect(lifecycleService.transition(REPO, 'submit', {})).rejects.toMatchObject({
      code: 'INVALID_TRANSITION',
      status: 409
    });
  });

  test('INVALID_TRANSITION carries STRUCTURED details (wizard renders only valid actions — David, 2026-09-04)', async () => {
    seedRepo({ lifecycle_state: 'review' });
    // rejects.toMatchObject — a .catch() body would silently never run if the
    // transition stopped rejecting on this path (the exact regression this
    // test exists to catch), so the assertion must own the rejection itself.
    // `allowed` = valid ACTIONS from the current state (#1630), not the
    // refused action's from-states: from 'review' the only valid action is
    // 'approve' — the old shape listed submit's from-states here.
    await expect(lifecycleService.transition(REPO, 'submit', {})).rejects.toMatchObject({
      details: { current_state: 'review', allowed: ['approve'] }
    });
  });

  test('approve: review → approve', async () => {
    seedRepo({ lifecycle_state: 'review' });
    const res = await lifecycleService.transition(REPO, 'approve', {});
    expect(res.lifecycle_state).toBe('approve');
    expect(mockDb._stores.okf_repositories[REPO].lifecycle_state).toBe('approve');
  });

  test('unknown action → 400 VALIDATION_ERROR', async () => {
    seedRepo();
    await expect(lifecycleService.transition(REPO, 'deploy', {})).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
  });

  test('BUILDING GATE: an active conversion blocks submit with BUILD_IN_PROGRESS (David, 2026-09-02)', async () => {
    seedRepo({
      lifecycle_state: 'draft',
      conversion: { status: 'splitting', stage: 'splitting', pages_done: 12, batches_done: 2 }
    });
    await expect(lifecycleService.transition(REPO, 'submit', {})).rejects.toMatchObject({
      code: 'BUILD_IN_PROGRESS',
      status: 409
    });
    const { countByIndexStatus } = require('../services/concept-meta-service');
    expect(countByIndexStatus).not.toHaveBeenCalled(); // conversion check short-circuits
  });

  test('BUILDING GATE: a terminal conversion (done) does NOT block (the peer-contract bug)', async () => {
    seedRepo({ lifecycle_state: 'draft', conversion: { status: 'done', pages_done: 340, batches_done: 9 } });
    await expect(lifecycleService.transition(REPO, 'submit', {})).resolves.toMatchObject({
      ok: true,
      lifecycle_state: 'review'
    });
  });

  test('IMPORT ≠ RAG: parsed rows NEVER block submit (import is RAG-free — David, 2026-09-04)', async () => {
    seedRepo({ lifecycle_state: 'draft' });
    const { countByIndexStatus } = require('../services/concept-meta-service');
    countByIndexStatus.mockResolvedValue(41);
    await expect(lifecycleService.transition(REPO, 'submit', {})).resolves.toMatchObject({
      ok: true,
      lifecycle_state: 'review'
    });
  });

  test('ingest ARMS the RAG drain when concepts are pending (async; nothing chunked before ingest)', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 1,
      bundle: { file_id: 'f1', file_name: 'demo-v1.zip', bundle_version: 1 }
    });
    const { countByIndexStatus } = require('../services/concept-meta-service');
    countByIndexStatus.mockImplementation(async (_repoId, status) => (status === 'parsed' ? 7 : 13));
    const res = await lifecycleService.transition(REPO, 'ingest', { sub: 'steward-1' });
    expect(res.ingesting).toBe(true);
    expect(res.lifecycle_state).toBe('publish'); // stays publish until the drain completes
    const doc = mockDb._stores.okf_repositories[REPO];
    expect(doc.rag_drain_active).toBe(true);
    expect(doc.rag_ingestion).toMatchObject({
      status: 'draining',
      concepts_total: 20,
      concepts_done: 13,
      error: null
    });
    expect(doc.ingested_at).toBeUndefined(); // NOT serving yet — the worker settles
  });

  test('ingest with zero pending settles immediately (disarms + serving flags)', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 1,
      name: 'Demo Repo',
      bundle: { file_id: 'f1', file_name: 'demo-v1.zip', bundle_version: 1 }
    });
    const res = await lifecycleService.transition(REPO, 'ingest', {});
    expect(res).toMatchObject({ ok: true, lifecycle_state: 'publish', ingested_version: 1 });
    const doc = mockDb._stores.okf_repositories[REPO];
    expect(doc.rag_drain_active).toBe(false); // disarmed by the settle
    expect(doc.rag_ingestion.status).toBe('completed');
    expect(doc.ingested_graph_name).toBe('OKF_demo-repo_v1');
  });

  // ── DRAIN FREEZE (David, 2026-09-12): while the RAG drain is in flight ──
  // ── NOTHING may modify the repo — transitions, content, PII state.     ──
  describe('drain freeze (rag_drain_active)', () => {
    test('transitions are frozen mid-drain → 409 DRAIN_IN_PROGRESS', async () => {
      for (const action of ['submit', 'approve', 'publish', 'ingest']) {
        seedRepo({ lifecycle_state: 'publish', version: 1, rag_drain_active: true });
        await expect(lifecycleService.transition(REPO, action, {})).rejects.toMatchObject({
          code: 'DRAIN_IN_PROGRESS',
          status: 409
        });
      }
    });

    test('retract stays AVAILABLE mid-drain (the wedge-recovery escape hatch)', async () => {
      seedRepo({
        lifecycle_state: 'publish',
        version: 1,
        ingested_at: 'x',
        ingested_version: 1,
        ingested_graph_name: 'OKF_demo-repo_v1',
        rag_drain_active: true
      });
      const res = await lifecycleService.transition(REPO, 'retract', {});
      expect(res).toMatchObject({ ok: true, lifecycle_state: 'retracted' });
      // Retract disarms the drain (the requeue path) — the freeze lifts.
      expect(mockDb._stores.okf_repositories[REPO].rag_drain_active).toBe(false);
    });

    // Live 2026-09-15 (Bali-wikipedia-LLM): the drain died at 6/1001 concepts
    // — NEVER settled (ingested_at null) — and the NOT_INGESTED guard refused
    // the teardown while 6 concepts sat indexed and the drain stayed armed.
    // The guard must accept the mid-FIRST-drain shape too; only a repo with
    // neither a settled ingest nor an armed drain has nothing to retract.
    test('retract tears down a MID-FIRST-DRAIN repo (never settled, drain armed)', async () => {
      seedRepo({
        lifecycle_state: 'publish',
        version: 2,
        ingested_at: null,
        ingested_version: null,
        ingested_graph_name: null,
        rag_drain_active: true,
        rag_ingestion: { status: 'draining', concepts_total: 1001, concepts_done: 6 }
      });
      const res = await lifecycleService.transition(REPO, 'retract', {});
      expect(res).toMatchObject({ ok: true, lifecycle_state: 'retracted' });
      const doc = mockDb._stores.okf_repositories[REPO];
      expect(doc.rag_drain_active).toBe(false);
      expect(doc.rag_ingestion.status).toBe('cancelled');
      expect(doc.rag_ingestion.concepts_total).toBe(0);
      expect(doc.ingested_version).toBeNull();
    });

    test('retract with nothing to tear down stays 409 NOT_INGESTED', async () => {
      seedRepo({ lifecycle_state: 'publish', version: 2, rag_drain_active: false });
      await expect(lifecycleService.transition(REPO, 'retract', {})).rejects.toMatchObject({
        code: 'NOT_INGESTED',
        status: 409
      });
    });

    test('assertWritable freezes PII/content mutations mid-drain', () => {
      expect(() => lifecycleService.assertWritable({ rag_drain_active: true })).toThrow(
        expect.objectContaining({ code: 'DRAIN_IN_PROGRESS', status: 409 })
      );
      // Non-draining repo is untouched by the freeze.
      expect(() => lifecycleService.assertWritable({ rag_drain_active: false })).not.toThrow();
    });
  });

  test('submit from retracted re-enters the loop (Retract → Edit → Review — David, 2026-09-04)', async () => {
    seedRepo({ lifecycle_state: 'retracted', version: 1 });
    await expect(lifecycleService.transition(REPO, 'submit', {})).resolves.toMatchObject({
      ok: true,
      lifecycle_state: 'review'
    });
  });

  test('BUILDING GATE: retract is exempt (a serving repo can never be building)', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 1,
      ingested_at: 'x',
      ingested_version: 1,
      ingested_graph_name: 'OKF_demo-repo_v1',
      name: 'Demo Repo'
    });
    const res = await lifecycleService.transition(REPO, 'retract', {});
    expect(res).toMatchObject({ ok: true, lifecycle_state: 'retracted' });
  });

  test('missing repo → 404 REPO_NOT_FOUND', async () => {
    await expect(lifecycleService.transition('nope', 'submit', {})).rejects.toMatchObject({
      code: 'REPO_NOT_FOUND',
      status: 404
    });
  });
});

// #2536 — the per-repo transition mutex; the incident + the design live in
// lifecycle-service.js (withRepoTransition + the TRANSITION_CONFLICT catch).
// These tests pin the behaviour: one mint for a double-click, and the
// lock-timeout class never surfaces as a raw 500.
describe('#2536 — the publish race: per-repo transition serialization', () => {
  test('two concurrent publishes mint ONCE — the loser waits and answers 409 PUBLISH_NO_CHANGES', async () => {
    seedRepo({ lifecycle_state: 'approve', version: null });
    // only the COLLECT count needs a mocked row (the suite's idiom — the
    // mock really runs the trivial scans). The fingerprint pair mirrors the
    // REAL contract (null until a version exists — version-service.js:133):
    // the loser's re-read must see 'live-fp' against version 1, or it would
    // mint again instead of answering the no-op refusal.
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // concept-count gate
    fingerprintOfCurrentVersion.mockImplementation(async (_rid, v) => (v == null ? null : 'live-fp'));
    // stand in for the REAL mint: bump the registry so the loser's re-read
    // sees the published state (the mocked mintVersion does not write).
    mintVersion.mockImplementation(async () => {
      await mockDb.collection('okf_repositories').update(REPO, { version: 1, okf_tag: 'okf:v1' });
      return { bundle_version: 1, okf_tag: 'okf:v1' };
    });

    const results = await Promise.allSettled([
      lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' }),
      lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' }) // the double-click
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toMatchObject({ code: 'PUBLISH_NO_CHANGES', status: 409 });
    expect(mintVersion).toHaveBeenCalledTimes(1);
    const doc = mockDb._stores.okf_repositories[REPO];
    expect(doc.lifecycle_state).toBe('publish');
    expect(doc.version).toBe(1);
  });

  test('the ArangoDB lock-timeout class answers 409 TRANSITION_CONFLICT — never the raw 500', async () => {
    seedRepo({ lifecycle_state: 'approve', version: null });
    // the loser dies at the mint — only the count gate needs a mocked row.
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // concept-count gate
    mintVersion.mockRejectedValueOnce(
      new Error(
        'AQL: timeout waiting to lock key Operation timed out: Timeout waiting to lock key [node #6: UpdateNode] (while executing)'
      )
    );

    await expect(lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' })).rejects.toMatchObject({
      code: 'TRANSITION_CONFLICT',
      status: 409
    });
  });
});

describe('publish — mint + bundle export + serving cleared', () => {
  test('auto-tagging on publish bounds suggest and validation by the remaining request budget', async () => {
    seedRepo({ lifecycle_state: 'approve', version: null });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // concept-count gate
    const fs = require('../services/frontmatter-service');
    let now = 1000000;
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    fs.suggestTags.mockImplementationOnce(async () => {
      now += 40000;
      return {
        topic: ['alpha', 'beta', 'gamma'],
        entity: [],
        scope: 'demo',
        forbidden: ['excluded-topic'],
        summary: 'demo summary',
        keyword: []
      };
    });
    try {
      await lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' });
      const suggestOpts = fs.suggestTags.mock.calls.at(-1)[1];
      expect(suggestOpts.llmTimeoutMs).toBeGreaterThan(0);
      expect(suggestOpts.llmTimeoutMs).toBeLessThanOrEqual(50000);
      const validateOpts = fs.validateFrontmatter.mock.calls.at(-1)[2];
      expect(validateOpts.maxDurationMs).toBeGreaterThan(0);
      expect(validateOpts.maxDurationMs).toBeLessThanOrEqual(10000);
      const headOpts = fs.buildVectorizedHead.mock.calls.at(-1)[2];
      expect(headOpts.budgetMs).toBeGreaterThanOrEqual(0);
      expect(headOpts.budgetMs).toBeLessThanOrEqual(15000);
    } finally {
      spy.mockRestore();
    }
  });

  test('auto-suggested frontmatter under the routing floors is refused 409, never pre-approved (#3014)', async () => {
    seedRepo({ lifecycle_state: 'approve', version: null });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // concept-count gate
    const fs = require('../services/frontmatter-service');
    fs.suggestTags.mockResolvedValueOnce({
      topic: ['only-one'],
      entity: [],
      scope: 'demo',
      forbidden: [],
      summary: 'demo summary',
      keyword: []
    });
    await expect(lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' })).rejects.toMatchObject({
      code: 'FRONTMATTER_REQUIRED',
      status: 409
    });
    expect(fs.validateFrontmatter).not.toHaveBeenCalled();
    expect(fs.writeFrontmatterToRepoDoc).not.toHaveBeenCalled();
    expect(fs.buildVectorizedHead).not.toHaveBeenCalled();
  });

  test('the incomplete message lists affected tags and keeps the window hint for window_unknown only', async () => {
    seedRepo({ lifecycle_state: 'approve', version: null });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // concept-count gate
    require('../services/frontmatter-service').validateFrontmatter.mockResolvedValueOnce({
      validated: false,
      inconsistencies: [],
      unvalidated: [{ tag: 'topic-b', reason: 'truncated_sample' }]
    });
    const err = await lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' }).catch((e) => e);
    expect(err.code).toBe('FRONTMATTER_VALIDATION_INCOMPLETE');
    expect(err.message).toContain('1 unvalidated tag(s)');
    expect(err.message).toContain('topic-b:truncated_sample');
    expect(err.message).not.toContain('DATAPREP_MAX_MODEL_LEN');

    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // concept-count gate
    require('../services/frontmatter-service').validateFrontmatter.mockResolvedValueOnce({
      validated: false,
      inconsistencies: [],
      unvalidated: [{ tag: 'topic-a', reason: 'window_too_small' }]
    });
    const err2 = await lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' }).catch((e) => e);
    expect(err2.message).toContain('window_too_small: 1');
    expect(err2.message).not.toContain('DATAPREP_MAX_MODEL_LEN');
    expect(err2.message).toContain('larger context window');
  });

  test('the incomplete message names unvalidated reasons and the window override for window faults', async () => {
    seedRepo({ lifecycle_state: 'approve', version: null });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // concept-count gate
    require('../services/frontmatter-service').validateFrontmatter.mockResolvedValueOnce({
      validated: false,
      inconsistencies: [],
      unvalidated: [
        { tag: 'topic-a', reason: 'window_unknown' },
        { tag: 'topic-b', reason: 'window_unknown' }
      ]
    });
    const err = await lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' }).catch((e) => e);
    expect(err.code).toBe('FRONTMATTER_VALIDATION_INCOMPLETE');
    expect(err.message).toContain('window_unknown: 2');
    expect(err.message).toContain('DATAPREP_MAX_MODEL_LEN');
  });

  test('an unparseable LLM answer (LLM_PARSE 502) maps to FRONTMATTER_SUGGEST_FAILED 503', async () => {
    seedRepo({ lifecycle_state: 'approve', version: null });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // concept-count gate
    const fs = require('../services/frontmatter-service');
    fs.suggestTags.mockRejectedValueOnce(new fs.FrontmatterError('LLM_PARSE', 'LLM returned unparseable JSON', 502));
    const err = await lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' }).catch((e) => e);
    expect(err.code).toBe('FRONTMATTER_SUGGEST_FAILED');
    expect(err.status).toBe(503);
  });

  test('an upstream error carrying a code and status is still FRONTMATTER_SUGGEST_FAILED', async () => {
    seedRepo({ lifecycle_state: 'approve', version: null });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // concept-count gate
    const fs = require('../services/frontmatter-service');
    fs.suggestTags.mockRejectedValueOnce(
      Object.assign(new Error('upstream 502'), { code: 'ERR_BAD_RESPONSE', status: 502 })
    );
    const err = await lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' }).catch((e) => e);
    expect(err.code).toBe('FRONTMATTER_SUGGEST_FAILED');
    expect(err.status).toBe(503);
  });

  test('a deterministic FrontmatterError from suggestTags keeps its code and status', async () => {
    seedRepo({ lifecycle_state: 'approve', version: null });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // concept-count gate
    const fs = require('../services/frontmatter-service');
    fs.suggestTags.mockRejectedValueOnce(new fs.FrontmatterError('NO_CONCEPTS', 'Add at least one concept.', 400));
    const err = await lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' }).catch((e) => e);
    expect(err.code).toBe('NO_CONCEPTS');
    expect(err.status).toBe(400);
  });

  test('the incomplete message counts skipped tags, not the aggregate entry', async () => {
    seedRepo({ lifecycle_state: 'approve', version: null });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // concept-count gate
    require('../services/frontmatter-service').validateFrontmatter.mockResolvedValueOnce({
      validated: false,
      inconsistencies: [],
      unvalidated: [{ tag: null, reason: 'validation_budget_exhausted', skipped_tags: 8 }]
    });
    const err = await lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' }).catch((e) => e);
    expect(err.code).toBe('FRONTMATTER_VALIDATION_INCOMPLETE');
    expect(err.status).toBe(409);
    expect(err.message).toContain('8 unvalidated');
  });

  test('a suggestTags failure on publish is a 503, not FRONTMATTER_REQUIRED', async () => {
    seedRepo({ lifecycle_state: 'approve', version: null });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // concept-count gate
    require('../services/frontmatter-service').suggestTags.mockRejectedValueOnce(new Error('upstream timeout'));
    const err = await lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' }).catch((e) => e);
    expect(err.code).toBe('FRONTMATTER_SUGGEST_FAILED');
    expect(err.status).toBe(503);
    expect(err.message).toContain('upstream timeout');
  });

  test('a validation fault is reported as FRONTMATTER_VALIDATION_FAILED with its message', async () => {
    seedRepo({ lifecycle_state: 'approve', version: null });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // concept-count gate
    require('../services/frontmatter-service').validateFrontmatter.mockRejectedValueOnce(
      new Error('ArangoDB connection refused')
    );
    const err = await lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' }).catch((e) => e);
    expect(err.code).toBe('FRONTMATTER_VALIDATION_FAILED');
    expect(err.status).toBe(503);
    expect(err.message).toContain('ArangoDB connection refused');
  });

  test('validation with no tag verdict is reported as FRONTMATTER_VALIDATION_INCOMPLETE', async () => {
    seedRepo({ lifecycle_state: 'approve', version: null });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // concept-count gate
    require('../services/frontmatter-service').validateFrontmatter.mockResolvedValueOnce({
      validated: false,
      inconsistencies: [],
      unvalidated: [{ tag: 'topic-a', reason: 'validation_error' }]
    });
    await expect(lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' })).rejects.toMatchObject({
      code: 'FRONTMATTER_VALIDATION_INCOMPLETE',
      status: 409
    });
  });

  test('approve → publish: mints, exports the bundle, stamps the registry', async () => {
    seedRepo({ lifecycle_state: 'approve', version: null });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // concept-count gate
    const res = await lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' });

    expect(mintVersion).toHaveBeenCalledWith(
      REPO,
      { trigger: 'publish', acknowledgePii: false, piiAck: null },
      { sub: 'steward-1' }
    );
    expect(exportBundle).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ ok: true, action: 'publish', lifecycle_state: 'publish', bundle_version: 1 });

    const repo = mockDb._stores.okf_repositories[REPO];
    expect(repo.lifecycle_state).toBe('publish');
    expect(repo.bundle).toMatchObject({ file_id: 'file-bundle-1', file_name: 'demo-v1.zip', bundle_version: 1 });
    expect(repo.ingested_at).toBeNull(); // the new version is NOT serving yet
    expect(repo.ingested_version).toBeNull();
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'repo.publish', bundle_version: 1, bundle_file_name: 'demo-v1.zip' })
    );
  });

  test('publish from publish (new version of a published repo) is legal', async () => {
    seedRepo({ lifecycle_state: 'publish', version: 1 });
    mockDb.query.mockResolvedValueOnce({ all: async () => [3] });
    await expect(lifecycleService.transition(REPO, 'publish', {})).resolves.toMatchObject({ ok: true });
  });

  test('publish from retracted is INVALID — a pulled repo re-enters via submit (David, 2026-09-11)', async () => {
    seedRepo({ lifecycle_state: 'retracted', version: 2 });
    // details.allowed names the valid next ACTIONS (#1630): from 'retracted'
    // the only exit is 'submit' — the old shape listed publish's from-states
    // ('approve', 'publish'), which read as "these transitions are allowed".
    await expect(lifecycleService.transition(REPO, 'publish', {})).rejects.toMatchObject({
      code: 'INVALID_TRANSITION',
      status: 409,
      details: { current_state: 'retracted', allowed: ['submit'] }
    });
    expect(mintVersion).not.toHaveBeenCalled();
  });

  test('ingest from retracted is INVALID — reuse of the retired version is forbidden (Kenya v11 incident)', async () => {
    seedRepo({ lifecycle_state: 'retracted', version: 2 });
    await expect(lifecycleService.transition(REPO, 'ingest', {})).rejects.toMatchObject({
      code: 'INVALID_TRANSITION',
      status: 409,
      details: { current_state: 'retracted', allowed: ['submit'] }
    });
  });

  test('submit from retracted is the ONLY exit (Retract → Review → Approve → Publish → Ingest)', async () => {
    seedRepo({ lifecycle_state: 'retracted', version: 2 });
    await expect(lifecycleService.transition(REPO, 'submit', {})).resolves.toMatchObject({
      ok: true,
      lifecycle_state: 'review'
    });
  });

  test('EMPTY repo refuses to publish (PUBLISH_EMPTY)', async () => {
    seedRepo({ lifecycle_state: 'approve' });
    mockDb.query.mockResolvedValueOnce({ all: async () => [0] });
    await expect(lifecycleService.transition(REPO, 'publish', {})).rejects.toMatchObject({
      code: 'PUBLISH_EMPTY',
      status: 409
    });
    expect(mintVersion).not.toHaveBeenCalled();
  });

  test('the mint publish gates pass through untouched (PUBLISH_GATE_BLOCKED)', async () => {
    seedRepo({ lifecycle_state: 'approve' });
    mockDb.query.mockResolvedValueOnce({ all: async () => [3] });
    const { LifecycleError } = lifecycleService;
    // Rejection shape comes from version-service; the lifecycle layer must not swallow it.
    mintVersion.mockRejectedValueOnce(new LifecycleError('PUBLISH_GATE_BLOCKED', '1 concept(s) not indexed: x', 409));
    await expect(lifecycleService.transition(REPO, 'publish', {})).rejects.toMatchObject({
      code: 'PUBLISH_GATE_BLOCKED',
      status: 409
    });
    expect(exportBundle).not.toHaveBeenCalled();
    expect(mockDb._stores.okf_repositories[REPO].lifecycle_state).toBe('approve'); // unchanged
  });

  // Publish idempotency (live 2026-10-12): three clicks in eight seconds
  // minted v18/v19/v20 on Bali, each requeuing all 1001 meta rows for a
  // full re-drain while an ingest was running.
  test('a republish with UNCHANGED content is refused (PUBLISH_NO_CHANGES)', async () => {
    // The current version carries its bundle — a genuine nothing-changed
    // republish (wave-2 #78657: the guard only fires when the version HAS
    // its bundle artifact).
    seedRepo({ lifecycle_state: 'approve', version: 18, bundles: [{ bundle_version: 18, file_id: 'file-v18' }] });
    currentFingerprint.mockResolvedValueOnce('same-fp');
    fingerprintOfCurrentVersion.mockResolvedValueOnce('same-fp');
    await expect(lifecycleService.transition(REPO, 'publish', {})).rejects.toMatchObject({
      code: 'PUBLISH_NO_CHANGES',
      status: 409
    });
    expect(mintVersion).not.toHaveBeenCalled();
    expect(exportBundle).not.toHaveBeenCalled();
  });

  // #1650-B: the refusal's advice must be TRUE. The old message said
  // "retract and publish again to mint a new version" — on a retracted repo
  // publish is the ONLY exit back to serving, so the advice was a trap
  // (measured live: El Salvador, 50 PII findings accepted, publish refused).
  test('the no-op refusal names a workable remedy (PII acceptance counts); no retract advice (#1650-B)', async () => {
    seedRepo({ lifecycle_state: 'approve', version: 18, bundles: [{ bundle_version: 18, file_id: 'file-v18' }] });
    currentFingerprint.mockResolvedValueOnce('same-fp');
    fingerprintOfCurrentVersion.mockResolvedValueOnce('same-fp');
    const err = await lifecycleService.transition(REPO, 'publish', {}).catch((e) => e);
    expect(err.code).toBe('PUBLISH_NO_CHANGES');
    expect(err.message).toContain('nothing has changed since version 18');
    expect(err.message).toContain('correcting PII via scan-and-accept also counts');
    // The trap must never come back: retracting does not force a version.
    expect(err.message).toContain('Retracting and re-publishing does NOT force a new version');
  });

  test('an interrupted publish (fingerprint matches, NO bundle for the version) retries instead of 409 (#78657)', async () => {
    seedRepo({ lifecycle_state: 'approve', version: 18, bundles: [{ bundle_version: 17, file_id: 'file-v17' }] });
    currentFingerprint.mockResolvedValueOnce('same-fp');
    fingerprintOfCurrentVersion.mockResolvedValueOnce('same-fp');
    mockDb.query.mockResolvedValueOnce({ all: async () => [3] });
    exportBundle.mockResolvedValueOnce({
      file_id: 'file-bundle-18',
      file_name: 'demo.zip',
      bundle_version: 18
    });
    // The guard falls through: the publish COMPLETES instead of deadlocking on
    // PUBLISH_NO_CHANGES. Round 20, #80801: it completes THE SAME version —
    // v18's manifest already exists (it recorded the matched fingerprint), so
    // the retry re-exports v18's bundle; minting v19 would strand v18 as a
    // manifest with no bundle and burn two version numbers on one publish.
    await lifecycleService.transition(REPO, 'publish', {});
    expect(mintVersion).not.toHaveBeenCalled();
    expect(exportBundle).toHaveBeenCalledWith(expect.objectContaining({ version: 18 }), expect.anything());
    expect(mockDb._stores.okf_repositories[REPO].lifecycle_state).toBe('publish');
  });

  // Round 21c (#80943): the interrupted publish left a zip in the doc-repo
  // but NO bundles entry (death between store and merge). The retry re-uses
  // the existing artifact (the doc-repo answers with the stored file for the
  // same (repo_id, version)) and the merge lists it ONCE — no orphan, no
  // duplicate Versions row. (A listing that ALREADY has the version + file
  // hits the PUBLISH_NO_CHANGES guard instead — correct, so the only
  // reachable merge carries a not-yet-listed version. ROUND 23 (81254):
  // the in-path double-append guard was deleted as unreachable — this test
  // pins the reachable path: ONE append with the reused artifact.)
  test('an interrupted publish whose zip survived reuses it and lists the version once (#80943)', async () => {
    seedRepo({ lifecycle_state: 'approve', version: 18, bundles: [{ bundle_version: 17, file_id: 'file-v17' }] });
    currentFingerprint.mockResolvedValueOnce('same-fp');
    fingerprintOfCurrentVersion.mockResolvedValueOnce('same-fp');
    mockDb.query.mockResolvedValueOnce({ all: async () => [3] });
    // #2431: the completion bypass's hit-count query — the repo is CLEAN
    // here (the scenario is zip reuse, not PII), so the bypass completes.
    mockDb.query.mockResolvedValueOnce({ all: async () => [0] });
    // The bundles read (post-export) returns the v17 listing.
    mockDb.query.mockResolvedValueOnce({
      all: async () => [[{ bundle_version: 17, file_id: 'file-v17' }]]
    });
    // The doc-repo reuse: exportBundle comes back with the ALREADY-STORED
    // file (post-#80943 the ingest-bundle handler returns the existing zip
    // for the same (repo_id, bundle_version) instead of minting a duplicate).
    exportBundle.mockResolvedValueOnce({
      file_id: 'file-bundle-18',
      file_name: 'demo.zip',
      bundle_version: 18,
      reused: true
    });
    await lifecycleService.transition(REPO, 'publish', {});
    const stored = mockDb._stores.okf_repositories[REPO].bundles;
    expect(stored).toHaveLength(2); // v17 + v18 listed once
    expect(stored.filter((b) => b.bundle_version === 18)).toHaveLength(1);
    expect(mockDb._stores.okf_repositories[REPO].bundle.file_id).toBe('file-bundle-18');
    expect(mockDb._stores.okf_repositories[REPO].lifecycle_state).toBe('publish');
  });

  test('changed content republishes normally', async () => {
    seedRepo({ lifecycle_state: 'approve', version: 18 });
    currentFingerprint.mockResolvedValueOnce('new-fp');
    fingerprintOfCurrentVersion.mockResolvedValueOnce('old-fp');
    mockDb.query.mockResolvedValueOnce({ all: async () => [3] });
    exportBundle.mockResolvedValueOnce({
      file_id: 'file-bundle-1',
      file_name: 'demo.zip',
      bundle_version: 19
    });
    const res = await lifecycleService.transition(REPO, 'publish', {});
    expect(res.ok).toBe(true);
    expect(mintVersion).toHaveBeenCalled();
  });

  test('the FIRST publish proceeds — no prior fingerprint to compare', async () => {
    seedRepo({ lifecycle_state: 'approve', version: 0 });
    fingerprintOfCurrentVersion.mockResolvedValueOnce(null);
    mockDb.query.mockResolvedValueOnce({ all: async () => [3] });
    exportBundle.mockResolvedValueOnce({
      file_id: 'file-bundle-1',
      file_name: 'demo.zip',
      bundle_version: 1
    });
    const res = await lifecycleService.transition(REPO, 'publish', {});
    expect(res.ok).toBe(true);
    expect(mintVersion).toHaveBeenCalled();
  });

  test('bundle export failure fails the publish and leaves the state untouched', async () => {
    seedRepo({ lifecycle_state: 'approve' });
    mockDb.query.mockResolvedValueOnce({ all: async () => [3] });
    exportBundle.mockRejectedValueOnce(
      Object.assign(new Error('doc-repo down'), { code: 'EXPORT_FAILED', status: 502 })
    );
    await expect(lifecycleService.transition(REPO, 'publish', {})).rejects.toMatchObject({ code: 'EXPORT_FAILED' });
    expect(mockDb._stores.okf_repositories[REPO].lifecycle_state).toBe('approve');
  });

  test('a recorded pii_ack waives the PII hit gate (acknowledgePii passthrough)', async () => {
    seedRepo({
      lifecycle_state: 'approve',
      pii_ack: { by: 'steward-1', at: '2026-08-30T00:00:00Z', flagged_concepts: 5 }
    });
    // 1st query: the concept-count gate. 2nd: the #2431 seam's live hit count
    // (5 === the ack's flagged_concepts, no pii_scanned_at → no time check →
    // the ack is CURRENT and waives the gate).
    mockDb.query.mockResolvedValueOnce({ all: async () => [3] }).mockResolvedValueOnce({ all: async () => [5] });
    await lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' });
    expect(mintVersion).toHaveBeenCalledWith(
      REPO,
      {
        trigger: 'publish',
        acknowledgePii: true,
        piiAck: { by: 'steward-1', at: '2026-08-30T00:00:00Z', flagged_concepts: 5 }
      },
      { sub: 'steward-1' }
    );
  });

  test('#2431: an interrupted publish completes only when the ack is STILL current', async () => {
    // Mint N (ack current), export fails (interrupted). A re-scan moves
    // pii_scanned_at past the ack — the fingerprint cannot see that, so the
    // retry takes the completion bypass. The bypass must STILL honour the
    // currency rule: hits remaining + stale ack = refused, never serving
    // flagged rows under a screen that says PII_UNREVIEWED.
    seedRepo({
      lifecycle_state: 'approve',
      pii_ack: { by: 'steward-1', at: '2026-08-30T00:00:00Z', flagged_concepts: 5 },
      version: 3,
      manifest: { version: 3, fingerprint: 'same-fp' },
      bundles: []
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [3] }).mockResolvedValueOnce({ all: async () => [5] });
    currentFingerprint.mockResolvedValueOnce('same-fp');
    fingerprintOfCurrentVersion.mockResolvedValueOnce('same-fp');
    // the bypass skips the mint block; the seam must still run and refuse
    await expect(lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' })).rejects.toMatchObject({
      code: 'PII_GATE_BLOCKED'
    });
    expect(exportBundle).not.toHaveBeenCalled();
  });

  test('publish from review is REFUSED — approve first', async () => {
    seedRepo({ lifecycle_state: 'review' });
    await expect(lifecycleService.transition(REPO, 'publish', {})).rejects.toMatchObject({
      code: 'INVALID_TRANSITION'
    });
  });

  test('unpublish: publish → review (revert to In Review for unbundling and rework, 2026-09-25)', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 1,
      ingested_at: '2026-09-25T10:00:00Z',
      ingested_version: 1,
      bundle: { file_id: 'f1', file_name: 'demo-v1.zip', bundle_version: 1 }
    });
    const res = await lifecycleService.transition(REPO, 'unpublish', { sub: 'steward-1' });
    expect(res).toMatchObject({ ok: true, action: 'unpublish', lifecycle_state: 'review' });
    const repo = mockDb._stores.okf_repositories[REPO];
    expect(repo.lifecycle_state).toBe('review');
    expect(repo.ingested_at).toBeNull();
    expect(repo.ingested_version).toBeNull();
    expect(typeof repo.updated_at).toBe('string');
    expect(writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'repo.unpublish',
        repo_id: REPO,
        actor: 'steward-1',
        from: 'publish',
        to: 'review',
        description: expect.stringContaining('Unpublished — reverted to In Review status for unbundling and rework')
      })
    );
  });

  test('unpublish from non-published state → 409 INVALID_TRANSITION', async () => {
    seedRepo({ lifecycle_state: 'review' });
    await expect(lifecycleService.transition(REPO, 'unpublish', {})).rejects.toMatchObject({
      code: 'INVALID_TRANSITION',
      status: 409
    });
  });
});

describe('ingest / retract — the serving flag', () => {
  test('ingest: sets ingested_at + ingested_version (the Ingested lane)', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 1,
      bundle: { file_id: 'f1', file_name: 'demo-v1.zip', bundle_version: 1 }
    });
    const res = await lifecycleService.transition(REPO, 'ingest', {});
    expect(res).toMatchObject({ ok: true, ingested_version: 1 });
    const repo = mockDb._stores.okf_repositories[REPO];
    expect(repo.ingested_at).toBeTruthy();
    expect(repo.ingested_version).toBe(1);
  });

  test('ingest without a published bundle → 409 NO_BUNDLE', async () => {
    seedRepo({ lifecycle_state: 'publish', version: 1 });
    await expect(lifecycleService.transition(REPO, 'ingest', {})).rejects.toMatchObject({
      code: 'NO_BUNDLE',
      status: 409
    });
  });

  test('ingest is IDEMPOTENT when the current version already serves', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 1,
      ingested_at: '2026-08-28T09:00:00Z',
      ingested_version: 1,
      bundle: { file_id: 'f1', file_name: 'demo-v1.zip', bundle_version: 1 }
    });
    const res = await lifecycleService.transition(REPO, 'ingest', {});
    expect(res.already).toBe(true);
    expect(mockDb._stores.okf_repositories[REPO].ingested_at).toBe('2026-08-28T09:00:00Z');
  });

  // Spec #1020 §5.4 race 2: the settle CAS serializes concurrent settlers
  // (worker reconcile + finishing job; future multi-worker). The first query
  // of the settle flow IS the lease claim — a not-acquired result is only a
  // delegated SUCCESS when a concurrent settler actually completed the
  // settle (ingested_at set); otherwise it is an honest 409 (review fix #10:
  // never fabricate success for a disarmed repo with no settler).
  test('settle CAS: lease lost but a concurrent settler COMPLETED → delegated success', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 1,
      bundle: { file_id: 'f1', file_name: 'demo-v1.zip', bundle_version: 1 },
      ingested_at: '2026-09-26T10:00:00.000Z' // the concurrent settler's flip
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [] }); // lease NOT acquired
    const res = await lifecycleService.transition(REPO, 'ingest', {});
    expect(res).toMatchObject({ ok: true, settle_delegated: true });
    // The settling caller's record stands.
    expect(mockDb._stores.okf_repositories[REPO].ingested_at).toBe('2026-09-26T10:00:00.000Z');
  });

  test('settle CAS: lease lost and NO settler completed → honest 409 SETTLE_BUSY', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 1,
      bundle: { file_id: 'f1', file_name: 'demo-v1.zip', bundle_version: 1 }
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [] }); // lease NOT acquired
    await expect(lifecycleService.transition(REPO, 'ingest', {})).rejects.toMatchObject({
      code: 'SETTLE_BUSY',
      status: 409
    });
    // Nothing was settled here — no fabricated ingested_at.
    expect(mockDb._stores.okf_repositories[REPO].ingested_at).toBeUndefined();
  });

  test('the settle flip RELEASES the lease (settle_claimed_at cleared)', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 1,
      bundle: { file_id: 'f1', file_name: 'demo-v1.zip', bundle_version: 1 }
    });
    await lifecycleService.transition(REPO, 'ingest', {});
    const repo = mockDb._stores.okf_repositories[REPO];
    expect(repo.ingested_at).toBeTruthy(); // the settle completed
    expect(repo.settle_claimed_at).toBeNull(); // and the lease is released
  });

  // GRAPH GC (2026-09-26, the v2-orphan decision): once a successor version's
  // graph is promoted at settle, the PREVIOUS version's graph is unreachable
  // weight — settle drops it (cascade) and never touches the new serving name.
  test('GRAPH GC: settle drops the PREVIOUS version graph, never the promoted one', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 2,
      bundle: { file_id: 'f2', file_name: 'demo-v2.zip', bundle_version: 2 },
      ingested_graph_name: 'OKF_Demo_v1' // the predecessor being superseded
    });
    const res = await lifecycleService.transition(REPO, 'ingest', {});
    expect(res).toMatchObject({ ok: true, ingested_version: 2, graph_name: 'OKF_demo_v2' });
    const dropCalls = mockDb.route.mock.calls.filter(
      (c) => String(c[0]).indexOf('_api/gharial/OKF_Demo_v1?dropCollections=true') !== -1
    );
    expect(dropCalls).toHaveLength(1); // cascade drop of the predecessor
    // The NEW serving graph is never a drop target.
    expect(mockDb.route.mock.calls.some((c) => String(c[0]).indexOf('_api/gharial/OKF_demo_v2') !== -1)).toBe(false);
    expect(mockDb._stores.okf_repositories[REPO].ingested_graph_name).toBe('OKF_demo_v2');
  });

  test('GRAPH GC: same-name re-settle (born-right) drops NOTHING', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 2,
      bundle: { file_id: 'f2', file_name: 'demo-v2.zip', bundle_version: 2 },
      ingested_graph_name: 'OKF_demo_v2' // the promoted graph IS the recorded one
    });
    await lifecycleService.transition(REPO, 'ingest', {});
    expect(mockDb.route.mock.calls.some((c) => String(c[0]).indexOf('_api/gharial/') !== -1)).toBe(false);
    expect(mockDb._stores.okf_repositories[REPO].ingested_graph_name).toBe('OKF_demo_v2');
  });

  test('GRAPH GC: a drop failure never fails the settle (non-fatal)', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 2,
      bundle: { file_id: 'f2', file_name: 'demo-v2.zip', bundle_version: 2 },
      ingested_graph_name: 'OKF_Demo_v1'
    });
    // The FIRST route call in the settle flow is the GC drop — make it blow up.
    mockDb.route.mockImplementationOnce(() => ({
      delete: jest.fn(async () => {
        throw new Error('arango: graph temporarily busy');
      })
    }));
    const res = await lifecycleService.transition(REPO, 'ingest', {});
    expect(res).toMatchObject({ ok: true, ingested_version: 2 }); // settle succeeded anyway
    expect(mockDb._stores.okf_repositories[REPO].ingested_at).toBeTruthy();
    expect(mockDb._stores.okf_repositories[REPO].ingested_graph_name).toBe('OKF_demo_v2');
  });

  test('retract: publish+serving → retracted (a pulled repo stays VISIBLE)', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 1,
      ingested_at: '2026-08-28T09:00:00Z',
      ingested_version: 1
    });
    const res = await lifecycleService.transition(REPO, 'retract', {});
    expect(res).toMatchObject({ ok: true, lifecycle_state: 'retracted', retracted_version: 1 });
    const repo = mockDb._stores.okf_repositories[REPO];
    expect(repo.lifecycle_state).toBe('retracted');
    expect(repo.ingested_at).toBeNull();
    expect(repo.ingested_version).toBeNull();
  });

  test('retract without a serving version → 409 NOT_INGESTED', async () => {
    seedRepo({ lifecycle_state: 'publish', version: 1 });
    await expect(lifecycleService.transition(REPO, 'retract', {})).rejects.toMatchObject({
      code: 'NOT_INGESTED',
      status: 409
    });
  });

  test('ingest PROMOTES the graph: working → OKF_<slug>_v<N>, registry records it', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 1,
      name: 'Demo Repo',
      bundle: { file_id: 'f1', file_name: 'demo-v1.zip', bundle_version: 1 }
    });
    const res = await lifecycleService.transition(REPO, 'ingest', {});
    expect(res.graph_name).toBe('OKF_demo-repo_v1');
    const repo = mockDb._stores.okf_repositories[REPO];
    expect(repo.ingested_graph_name).toBe('OKF_demo-repo_v1');
    expect(repo.ingested_version).toBe(1);
  });

  test('retract DROPS the serving graph (D-C #981) — registry flags cleared, meta rows KEPT', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 1,
      name: 'Demo Repo',
      ingested_at: 'x',
      ingested_version: 1,
      ingested_graph_name: 'OKF_demo-repo_v1',
      graph_name: 'OKF_demo-repo_v2'
    });
    // A concept meta row that MUST survive the retract (retract ≠ delete).
    mockDb.collection('okf_concepts_meta').save({ _key: 'm1', repo_id: REPO, concept_id: 'index' });
    await lifecycleService.transition(REPO, 'retract', {});
    const repo = mockDb._stores.okf_repositories[REPO];
    expect(repo.ingested_graph_name).toBeNull();
    expect(repo.ingested_at).toBeNull();
    expect(repo.lifecycle_state).toBe('retracted');
    // The graph teardown ran: gharial cascade drops for BOTH candidate names.
    const dropPaths = mockDb.route.mock.calls.map((c) => c[0]).filter((p) => p.includes('_api/gharial/'));
    expect(dropPaths.some((p) => p.includes('OKF_demo-repo_v1'))).toBe(true);
    expect(dropPaths.some((p) => p.includes('OKF_demo-repo_v2'))).toBe(true);
    // The concept meta rows survive (retract ≠ delete cascade).
    expect(Object.keys(mockDb._stores.okf_concepts_meta || {}).length).toBe(1);
  });

  test('publish while SERVING → 409 REPO_READ_ONLY', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 1,
      ingested_at: 'x',
      ingested_version: 1,
      ingested_graph_name: 'OKF_demo-repo_v1'
    });
    await expect(lifecycleService.transition(REPO, 'publish', {})).rejects.toMatchObject({
      code: 'REPO_READ_ONLY',
      status: 409
    });
  });

  test('EVERY transition writes an audit row with user, timestamp and description (David, 2026-08-31)', async () => {
    const actor = { sub: 'steward-9', name: 'Steward Nine' };
    seedRepo({
      lifecycle_state: 'publish',
      version: 1,
      name: 'Demo Repo',
      bundle: { file_id: 'f1', file_name: 'demo-v1.zip', bundle_version: 1 }
    });
    await lifecycleService.transition(REPO, 'ingest', actor);
    await lifecycleService.transition(REPO, 'retract', actor);
    // audit-service is a jest mock in this file — assert the PAYLOADS it received.
    const { writeAudit } = require('../services/audit-service');
    const calls = writeAudit.mock.calls.map((c) => c[0]);
    const ingestRow = calls.find((r) => r.action === 'repo.ingest');
    const retractRow = calls.find((r) => r.action === 'repo.retract');
    for (const row of [ingestRow, retractRow]) {
      expect(row).toBeTruthy();
      expect(row.actor).toBe('steward-9');
      expect(row.actor_name).toBe('Steward Nine');
      expect(typeof row.description).toBe('string');
      expect(row.description.length).toBeGreaterThan(5);
    }
    expect(ingestRow.description).toContain('version 1');
    expect(ingestRow.description).toContain('OKF_demo-repo_v1');
    expect(retractRow.description).toContain('Retracted version 1');
  });
});

describe('delete guard — an ingested repository cannot be deleted', () => {
  test('repository-service.remove refuses while serving (INGESTED_DELETE_BLOCKED)', async () => {
    seedRepo({ lifecycle_state: 'publish', ingested_at: '2026-08-28T09:00:00Z', ingested_version: 1 });
    await expect(repoService.remove(REPO, { sub: 'steward-1' })).rejects.toMatchObject({
      code: 'INGESTED_DELETE_BLOCKED',
      status: 409
    });
  });

  test('remove is still allowed for a retracted repo (not serving)', async () => {
    seedRepo({ lifecycle_state: 'retracted', ingested_at: null, ingested_version: null });
    // The cascade retract (graph drop) runs best-effort; the registry row is removed.
    await expect(repoService.remove(REPO, { sub: 'steward-1' })).resolves.toMatchObject({ status: 'deleted' });
    expect(mockDb._stores.okf_repositories[REPO]).toBeUndefined();
  });
});

describe('delete idempotency — a racing double-fire DELETE must not 500 (David, 2026-09-06)', () => {
  // Live-verified 2026-09-05 17:57: two DELETEs for the same repo raced; the
  // loser 500'd ("Unhandled OKF error") on the registry remove AFTER the
  // winner had fully deleted the repo. The cascade drops were already
  // idempotent — the registry entry remove was the one seam that was not.
  test('loser of the race (registry doc already gone) still resolves {status: deleted}', async () => {
    seedRepo({ lifecycle_state: 'draft' });
    // Both requests passed the existence check; the winner removed the doc by
    // the time the loser reaches its registry remove — 404-class error.
    mockDb
      .collection('okf_repositories')
      .remove.mockRejectedValueOnce(
        Object.assign(new Error('document not found'), { code: 404, errorNum: 1202, status: 404 })
      );
    await expect(repoService.remove(REPO, { sub: 'steward-1' })).resolves.toMatchObject({
      status: 'deleted',
      repo_id: REPO
    });
  });

  test('a draft that never built a graph deletes cleanly (cascade no-op, no 500)', async () => {
    seedRepo({ lifecycle_state: 'draft', graph_name: null, ingested_at: null });
    await expect(repoService.remove(REPO, { sub: 'steward-1' })).resolves.toMatchObject({ status: 'deleted' });
    expect(mockDb._stores.okf_repositories[REPO]).toBeUndefined();
  });

  test('a genuinely broken registry remove (connectivity) still throws', async () => {
    seedRepo({ lifecycle_state: 'draft' });
    mockDb
      .collection('okf_repositories')
      .remove.mockRejectedValueOnce(
        Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8529'), { code: 'ECONNREFUSED' })
      );
    await expect(repoService.remove(REPO, { sub: 'steward-1' })).rejects.toThrow(/ECONNREFUSED/);
  });
});

test('P0: retract REQUEUES the meta rows (the drain queue reset)', async () => {
  seedRepo({
    lifecycle_state: 'publish',
    version: 1,
    ingested_at: 'x',
    ingested_version: 1,
    ingested_graph_name: 'OKF_demo-repo_v1'
  });
  await lifecycleService.transition(REPO, 'retract', {});
  // v9-wedge fix: the requeue re-stamps rows to the NEXT draft name, so the
  // re-drain can never write into a dropped graph's name again.
  expect(require('../services/concept-meta-service').requeueRepoForRedrain).toHaveBeenCalledWith(REPO, {
    graphName: 'OKF_demo_v2'
  });
});

test('v9-wedge: ingest-arms stamps every row to the drain serving name + CAP-1 version', async () => {
  seedRepo({
    lifecycle_state: 'publish',
    version: 3,
    bundle: { file_id: 'f1' },
    rag_drain_active: false
  });
  const meta = require('../services/concept-meta-service');
  meta.countByIndexStatus.mockResolvedValueOnce(2).mockResolvedValueOnce(0); // parsed, then indexed
  await lifecycleService.transition(REPO, 'ingest', { sub: 'steward-1' });
  // CAP-1 (chat-source resolution): the stamp binds rows to the drained
  // version — the retrieval enrichment join reads bundle_version from the
  // meta row (first-class data, never parsed out of the graph name).
  expect(meta.stampRepoGraphName).toHaveBeenCalledWith(REPO, 'OKF_demo_v3', 3);
});

test('retract refuses loudly when the graph teardown fails (no state flip)', async () => {
  seedRepo({
    lifecycle_state: 'publish',
    version: 1,
    ingested_at: 'x',
    ingested_version: 1,
    ingested_graph_name: 'OKF_demo-repo_v1'
  });
  const graphRetract = require('../services/graph-retract-service');
  const spy = jest.spyOn(graphRetract, 'dropRepoGraphsForRepo').mockRejectedValueOnce(new Error('db boom'));
  await expect(lifecycleService.transition(REPO, 'retract', {})).rejects.toMatchObject({
    code: 'GRAPH_TEARDOWN_FAILED'
  });
  spy.mockRestore();
  const doc = mockDb._stores.okf_repositories[REPO];
  expect(doc.lifecycle_state).toBe('publish'); // the state never flips on a half-drop
  expect(doc.ingested_version).toBe(1); // still serving — retry is safe
});
// ── Card-lies fix (David, 2026-09-09): stale failed_concepts must never ──
// ── survive into a fresh record — ArangoDB update() deep-merges nested ───
// ── objects, so every writer writes the COMPLETE shape, every time. ──────
describe('rag_ingestion.failed_concepts ownership (card-lies fix)', () => {
  test('the ingest ARM writes failed_concepts: [] — no carry-over from a prior failed drain', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 2,
      name: 'Demo Repo',
      bundle: { file_id: 'f1', file_name: 'demo-v2.zip', bundle_version: 2 },
      // The stale record from the PREVIOUS failed drain (what leaked before).
      rag_ingestion: {
        status: 'failed',
        requested_at: '2026-09-09T00:00:00Z',
        finished_at: '2026-09-09T00:05:00Z',
        concepts_total: 5,
        concepts_done: 4,
        error: '1 concept(s) failed to index — re-ingest them',
        failed_concepts: [{ concept_id: 'huduma-kenya', error: 'LLM 502' }]
      }
    });
    require('../services/concept-meta-service').countByIndexStatus.mockResolvedValue(0);
    await lifecycleService.transition(REPO, 'ingest', { sub: 'steward-1' });
    const rec = mockDb._stores.okf_repositories[REPO].rag_ingestion;
    expect(rec.failed_concepts).toEqual([]);
    expect(rec.status).toBe('completed'); // nothing pending → settled immediately
  });

  test('a completed settle writes failed_concepts [] — never the stale list', async () => {
    seedRepo({
      lifecycle_state: 'publish',
      version: 2,
      name: 'Demo Repo',
      bundle: { file_id: 'f1', file_name: 'demo-v2.zip', bundle_version: 2 }
    });
    require('../services/concept-meta-service').countByIndexStatus.mockResolvedValue(0);
    await lifecycleService.transition(REPO, 'ingest', { sub: 'steward-1' });
    const rec = mockDb._stores.okf_repositories[REPO].rag_ingestion;
    expect(rec.status).toBe('completed');
    expect(rec.failed_concepts).toEqual([]);
  });
});

// ── THE CONCEPT-DOCUMENT CEILING — the publish gate (the plan's §7) ────────
//
// The load-bearing property is the PLACEMENT, not the refusal: the gate must
// fire BEFORE `mintVersion`, because everything after the mint creates state
// (the version number is bumped, the bundle is stored). A gate that refuses
// after the mint rejects having already burned a version number — the exact
// defect the plan names when it places the gate "alongside the existing count
// check … not after the frontmatter gate".
describe('publish — the concept-document ceiling gate (the plan §7)', () => {
  const ORIGINAL_CEILING = process.env.OKF_MAX_CONCEPT_DOC_CHARS;
  const cms = () => require('../services/concept-meta-service');

  beforeEach(() => {
    // Default: no over-ceiling concept — the gate must not fire.
    cms().listOverCeiling.mockResolvedValue({ count: 0, offenders: [] });
  });

  afterEach(() => {
    if (ORIGINAL_CEILING === undefined) delete process.env.OKF_MAX_CONCEPT_DOC_CHARS;
    else process.env.OKF_MAX_CONCEPT_DOC_CHARS = ORIGINAL_CEILING;
  });

  test('an over-ceiling concept refuses the publish BEFORE the mint, naming the offender', async () => {
    process.env.OKF_MAX_CONCEPT_DOC_CHARS = '1000';
    seedRepo({ lifecycle_state: 'approve', version: null });
    cms().listOverCeiling.mockResolvedValue({
      count: 1,
      offenders: [{ concept_id: 'big-page', chars: 300000 }]
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // the concept-count gate

    await expect(lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' })).rejects.toMatchObject({
      code: 'CONCEPT_TOO_LARGE',
      status: 409
    });
    // THE assertion that matters: no version was minted. A refusal after the
    // mint would burn a version number and strand an orphan manifest.
    expect(mintVersion).not.toHaveBeenCalled();
    expect(exportBundle).not.toHaveBeenCalled();
    // The repo is untouched — still in 'approve', no version.
    expect(mockDb._stores.okf_repositories[REPO].lifecycle_state).toBe('approve');
    expect(mockDb._stores.okf_repositories[REPO].version).toBeNull();
  });

  test('the refusal names the offender, its size and the ceiling', async () => {
    process.env.OKF_MAX_CONCEPT_DOC_CHARS = '1000';
    seedRepo({ lifecycle_state: 'approve' });
    cms().listOverCeiling.mockResolvedValue({
      count: 1,
      offenders: [{ concept_id: 'big-page', chars: 300000 }]
    });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // the concept-count gate

    const err = await lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' }).catch((e) => e);
    expect(err.message).toMatch(/big-page/);
    expect(err.message).toMatch(/300000 characters/);
    expect(err.message).toMatch(/1000-character ceiling/);
    expect(err.message).toMatch(/Split them into smaller concepts/);
  });

  test('a healthy corpus publishes UNCHANGED — the gate never fires', async () => {
    process.env.OKF_MAX_CONCEPT_DOC_CHARS = '1000';
    seedRepo({ lifecycle_state: 'approve', version: null });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] }); // the concept-count gate

    await expect(lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' })).resolves.toMatchObject({
      ok: true,
      action: 'publish'
    });
    expect(mintVersion).toHaveBeenCalled();
    expect(exportBundle).toHaveBeenCalledTimes(1);
  });

  test('the gate reads the SERVER ceiling — the same number the editor is told', async () => {
    process.env.OKF_MAX_CONCEPT_DOC_CHARS = '1234';
    seedRepo({ lifecycle_state: 'approve' });
    cms().listOverCeiling.mockResolvedValue({ count: 0, offenders: [] });
    mockDb.query.mockResolvedValueOnce({ all: async () => [7] });
    await lifecycleService.transition(REPO, 'publish', {});
    expect(cms().listOverCeiling).toHaveBeenCalledWith(REPO, 1234, 10);
  });
});

const { logger } = require('../shared-lib/logger'); // the file mocks it above; bind for assertions

// #2537 — the structural hold bound: past OKF_TRANSITION_HOLD_BOUND_MS the
// CALLER is answered 503 TRANSITION_HOLD_BOUND while the wedged work keeps
// running and the gate stays held until the work actually settles.
describe('#2537 — the repo-transition hold bound', () => {
  test('a hold bound above the timer range clamps to it — it does not invert into a 1ms bound', async () => {
    seedRepo({ lifecycle_state: 'draft' });
    process.env.OKF_TRANSITION_HOLD_BOUND_MS = '9999999999999';
    try {
      await expect(lifecycleService.transition(REPO, 'submit', { sub: 'steward-1' })).resolves.toMatchObject({
        ok: true
      });
      await new Promise((r) => setTimeout(r, 30)); // the 1ms-clamp window would have fired here
    } finally {
      delete process.env.OKF_TRANSITION_HOLD_BOUND_MS;
    }
  });

  test('a transition past the hold bound answers 503 TRANSITION_HOLD_BOUND — the gate stays held until the work settles', async () => {
    seedRepo({ lifecycle_state: 'approve', version: null });
    process.env.OKF_TRANSITION_HOLD_BOUND_MS = '40';
    try {
      let release;
      // the concept-count gate query wedges — the transition body is stuck
      // inside the gate (the suite's idiom: this is the FIRST query a
      // publish makes, cf. the #2536 race test).
      mockDb.query.mockImplementationOnce(
        () =>
          new Promise((r) => {
            release = () =>
              r({
                all: async () => [7]
              });
          })
      );
      const p1 = lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' });
      p1.catch(() => {});
      await new Promise((r) => setTimeout(r, 10));
      const entryCalls = () => logger.info.mock.calls.filter((c) => c[0] === '[OKF-PUBLISH] step=entry').length;
      expect(entryCalls()).toBe(1); // wedged inside the gate
      // the bound answers the caller at ~40ms
      await expect(p1).rejects.toMatchObject({ code: 'TRANSITION_HOLD_BOUND', status: 503 });
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('hold bound'),
        expect.objectContaining({ repo_id: REPO })
      );
      // a second transition MUST NOT start while the wedged work runs
      const p2 = lifecycleService.transition(REPO, 'publish', { sub: 'steward-1' }).catch((e) => e);
      await new Promise((r) => setTimeout(r, 10));
      expect(entryCalls()).toBe(1); // still held — no second body started
      release(); // the wedged work settles, late
      await p2; // now it runs (and fails on its own gates — irrelevant here)
      expect(entryCalls()).toBe(2); // the second body ran, AFTER the settle
      // the second caller's wait is visible...
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('transition gate acquired after waiting'),
        expect.objectContaining({ repo_id: REPO, waited_ms: expect.any(Number) })
      );
      // ...and the late completion is logged, not silent
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('settled after'),
        expect.objectContaining({ repo_id: REPO })
      );
    } finally {
      delete process.env.OKF_TRANSITION_HOLD_BOUND_MS;
    }
  });
});
