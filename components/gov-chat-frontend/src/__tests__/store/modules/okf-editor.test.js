'use strict';

/**
 * Story #978 — okf store editor actions (openEditor / fetchConcepts /
 * getConcept / patchConcept / resplitRepo / autocorrectRepo / setEditorSubTab).
 * Services are mocked at module level; a real Vuex store is built with just
 * the okf module.
 */

const mockList = jest.fn();
const mockGet = jest.fn();
const mockLifecycle = jest.fn();
const mockDeleteRepo = jest.fn();
const mockListVersions = jest.fn();
const mockCreate = jest.fn();
const mockImport = jest.fn();
const mockListForRepo = jest.fn();
const mockConceptGet = jest.fn();
const mockPatchConcept = jest.fn();
const mockPatchBody = jest.fn();
const mockResplit = jest.fn();
const mockAutocorrect = jest.fn();
const mockSplitConcept = jest.fn();
const mockRenameConcept = jest.fn();
const mockSplitPreview = jest.fn();
const mockDedupAnalyze = jest.fn();
const mockDedupPoll = jest.fn();
const mockDedupPrune = jest.fn();

jest.mock('@/services/conceptService', () => ({
  __esModule: true,
  default: {
    listForRepo: (...a) => mockListForRepo(...a),
    get: (...a) => mockConceptGet(...a),
    update: jest.fn()
  }
}));

jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  default: {
    patchConcept: (...a) => mockPatchConcept(...a),
    patchConceptBody: (...a) => mockPatchBody(...a),
    resplit: (...a) => mockResplit(...a),
    splitConcept: (...a) => mockSplitConcept(...a),
    renameConcept: (...a) => mockRenameConcept(...a),
    splitPreview: (...a) => mockSplitPreview(...a),
    dedupAnalyze: (...a) => mockDedupAnalyze(...a),
    dedupPoll: (...a) => mockDedupPoll(...a),
    dedupPrune: (...a) => mockDedupPrune(...a),
    autocorrect: (...a) => mockAutocorrect(...a),
    list: (...a) => mockList(...a),
    get: (...a) => mockGet(...a),
    lifecycle: (...a) => mockLifecycle(...a),
    deleteRepo: (...a) => mockDeleteRepo(...a),
    listVersions: (...a) => mockListVersions(...a),
    create: (...a) => mockCreate(...a),
    importConcepts: (...a) => mockImport(...a),
    mintVersion: jest.fn()
  }
}));

jest.mock('@/services/studioService', () => ({
  __esModule: true,
  default: {
    saveDraft: jest.fn().mockRejectedValue({ status: 404 }),
    getDraft: jest.fn().mockRejectedValue({ status: 404 })
  }
}));

jest.mock('@/services/crawlerToOkfService', () => ({
  __esModule: true,
  default: { convertCrawlToOkf: jest.fn() }
}));

const Vuex = require('vuex');
const okfModule = require('@/store/modules/okf').default;

function buildStore() {
  return new Vuex.Store({
    modules: {
      okf: {
        ...okfModule,
        // The module exports `state: initialState()` (an object, not a
        // factory) — clone per store so tests don't share mutations.
        state: () => JSON.parse(JSON.stringify(okfModule.state()))
      }
    }
  });
}

const CONCEPTS = [
  { concept_id: 'c-2', title: 'Broken', index_status: 'failed' },
  { concept_id: 'c-1', title: 'Fine', index_status: 'indexed' }
];

describe('okf store — editor actions (Story #978)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('openEditor + fetchConcepts', () => {
    it('pins the repo, resets selection and stores the concept list', async () => {
      mockListForRepo.mockResolvedValue(CONCEPTS);
      const store = buildStore();
      const result = await store.dispatch('okf/openEditor', { repoId: 'r-1' });
      expect(result.ok).toBe(true);
      expect(store.state.okf.editor.repoId).toBe('r-1');
      expect(store.state.okf.editor.selectedConceptId).toBeNull();
      expect(store.getters['okf/conceptsByRepo']('r-1')).toHaveLength(2);
      // NON-BLOCKING LOAD: the fetch pages the server (legacy array response
      // is still accepted and committed in one piece). #2188: every page rides
      // the crawl's AbortSignal.
      expect(mockListForRepo).toHaveBeenCalledWith('r-1', { limit: 200, offset: 0, signal: expect.any(AbortSignal) });
    });

    it('stores an empty list on fetch failure (never throws)', async () => {
      mockListForRepo.mockRejectedValue(new Error('boom'));
      const store = buildStore();
      const result = await store.dispatch('okf/fetchConcepts', 'r-1');
      expect(result.ok).toBe(false);
      expect(store.getters['okf/conceptsByRepo']('r-1')).toEqual([]);
    });

    // Round 20 (#80803): one transient failure (gateway 502, a failed page N)
    // must NOT blank the rail — the already-loaded rows are known-good data,
    // and the empty-list commit is only for repos that never loaded at all.
    it('a failed REFRESH keeps the last known list (#80803)', async () => {
      mockListForRepo.mockResolvedValueOnce(CONCEPTS);
      const store = buildStore();
      await store.dispatch('okf/fetchConcepts', 'r-1');
      expect(store.getters['okf/conceptsByRepo']('r-1')).toHaveLength(2);
      mockListForRepo.mockRejectedValue(new Error('gateway 502'));
      const result = await store.dispatch('okf/fetchConcepts', 'r-1');
      expect(result.ok).toBe(false);
      expect(result.code).toBe('FETCH_FAILED');
      expect(store.getters['okf/conceptsByRepo']('r-1')).toHaveLength(2); // NOT wiped to []
      expect(store.getters['okf/editorLoadProgress']).toBeNull();
      expect(store.state.okf.editor.loading).toBe(false);
    });

    // Round 20: the stale guard runs BEFORE the first commit too — the repo
    // could switch while page 1 is in flight, and committing then would
    // plant the OLD repo's rows over the NEW repo's editor.
    it('a repo switch DURING page 1 commits nothing for the old repo', async () => {
      const store = buildStore();
      mockListForRepo.mockImplementation(async (_repoId, _opts) => {
        // Page 1 in flight: the editor moved to another repo WITHOUT a new
        // fetch (raw mutation — openEditor would start one).
        store.commit('okf/setEditorRepo', 'r-2');
        return { concepts: CONCEPTS, total: 2 };
      });
      const result = await store.dispatch('okf/fetchConcepts', 'r-1');
      expect(result.stale).toBe(true);
      expect(result.concepts).toEqual([]);
      // Raw state (the getter coerces absent to []): NOTHING was committed
      // for the dead repo, and the new repo's editor was not touched.
      expect(store.state.okf.editor.conceptsByRepo['r-1']).toBeUndefined();
      expect(store.state.okf.editor.conceptsByRepo['r-2']).toBeUndefined();
      expect(store.state.okf.editor.loading).toBe(false);
      expect(store.getters['okf/editorLoadProgress']).toBeNull();
    });

    // NON-BLOCKING LOAD (David, 2026-09-12): a large repository streams in
    // pages — progressive commits, REAL server counts on loadProgress, bar
    // cleared when the load settles.
    it('pages a large repo and reports real progress while streaming', async () => {
      const rows = Array.from({ length: 350 }, (_, i) => ({
        concept_id: 'c' + i,
        title: 'T' + i,
        index_status: 'indexed'
      }));
      let midProgress = null;
      mockListForRepo.mockImplementation(async (_repoId, opts) => {
        const off = (opts && opts.offset) || 0;
        if (off > 0) midProgress = store.getters['okf/editorLoadProgress'];
        return { concepts: rows.slice(off, off + 200), total: 350 };
      });
      const store = buildStore();
      const result = await store.dispatch('okf/fetchConcepts', 'r-1');
      expect(result.ok).toBe(true);
      expect(mockListForRepo).toHaveBeenCalledTimes(2); // offsets 0 and 200
      expect(mockListForRepo).toHaveBeenNthCalledWith(2, 'r-1', {
        limit: 200,
        offset: 200,
        signal: expect.any(AbortSignal)
      });
      expect(store.getters['okf/conceptsByRepo']('r-1')).toHaveLength(350);
      // Mid-flight the bar carried REAL counts (done=200 of 350 after page 1).
      expect(midProgress).toEqual({ repoId: 'r-1', done: 200, total: 350 });
      // Settled: the bar is gone.
      expect(store.getters['okf/editorLoadProgress']).toBeNull();
      expect(store.state.okf.editor.loading).toBe(false);
    });

    it('shows no progress bar for a single-page repo (no flicker)', async () => {
      mockListForRepo.mockResolvedValue({ concepts: CONCEPTS, total: 2 });
      const store = buildStore();
      await store.dispatch('okf/fetchConcepts', 'r-1');
      expect(mockListForRepo).toHaveBeenCalledTimes(1);
      expect(store.getters['okf/conceptsByRepo']('r-1')).toHaveLength(2);
      expect(store.getters['okf/editorLoadProgress']).toBeNull();
    });

    // Round 11 (!622): the stale exit used to return WITHOUT clearing
    // loading/progress, and the finally deliberately skipped the reset for
    // the stale path — an abandoned load left loading=true + a frozen
    // {done,total} bar for the dead repo until some later action cleared it.
    it('a repo switch mid-load (no newer fetch) clears loading + progress on exit', async () => {
      const rows = Array.from({ length: 350 }, (_, i) => ({
        concept_id: 'c' + i,
        title: 'T',
        index_status: 'indexed'
      }));
      const store = buildStore();
      mockListForRepo.mockImplementation(async (_repoId, opts) => {
        const off = (opts && opts.offset) || 0;
        if (off === 0) return { concepts: rows.slice(0, 200), total: 350 };
        // Page 2 in flight: the editor moved to another repo WITHOUT a new
        // fetch (raw mutation — openEditor would start one).
        store.commit('okf/setEditorRepo', 'r-2');
        return { concepts: rows.slice(200), total: 350 };
      });
      const result = await store.dispatch('okf/fetchConcepts', 'r-1');
      expect(result.stale).toBe(true);
      expect(store.state.okf.editor.loading).toBe(false);
      expect(store.getters['okf/editorLoadProgress']).toBeNull();
    });

    it('a fetch superseded by a NEWER fetch leaves the flags to it (never clobbers mid-flight)', async () => {
      const rows = Array.from({ length: 350 }, (_, i) => ({
        concept_id: 'c' + i,
        title: 'T',
        index_status: 'indexed'
      }));
      let releaseR2;
      const r2Gate = new Promise((resolve) => {
        releaseR2 = resolve;
      });
      const store = buildStore();
      mockListForRepo.mockImplementation(async (repoId, opts) => {
        const off = (opts && opts.offset) || 0;
        if (repoId === 'r-2') {
          await r2Gate; // r-2's load stays in flight while r-1 exits
          return { concepts: [{ concept_id: 'x1', title: 'X', index_status: 'indexed' }], total: 1 };
        }
        if (off === 0) return { concepts: rows.slice(0, 200), total: 350 };
        // Page 2 in flight: a NEWER fetch takes over (generation moves).
        store.commit('okf/setEditorRepo', 'r-2');
        store.dispatch('okf/fetchConcepts', 'r-2');
        await new Promise((r) => setTimeout(r, 10));
        return { concepts: rows.slice(200), total: 350 };
      });
      const result = await store.dispatch('okf/fetchConcepts', 'r-1');
      expect(result.stale).toBe(true);
      // The abandoned r-1 exit did NOT clear the in-flight r-2 load's flags.
      expect(store.state.okf.editor.loading).toBe(true);
      releaseR2();
      await new Promise((r) => setTimeout(r, 10));
      expect(store.state.okf.editor.loading).toBe(false);
      expect(store.getters['okf/editorLoadProgress']).toBeNull();
    });

    // Round 20b (#80862): the natural-completion tail now carries the same
    // stale predicate as the in-loop guard. NOTE ON TESTABILITY: with the
    // round-11 guard RETURNING at every page boundary and no await between
    // the last boundary and the tail, no interleaving JS can schedule puts
    // the tail in a stale state today — the sibling tests above (superseded
    // mid-loop, repo-switch mid-loop) pin the reachable arms, and the tail
    // predicate is defense-in-depth for a future await inserted before it.
    // The construction that would prove it (supersede lands between the
    // last in-loop check and the tail) is synchronous code — verified
    // unreachable while writing this.
  });

  describe('getConcept', () => {
    it('returns the full meta row (frontmatter + body)', async () => {
      mockConceptGet.mockResolvedValue({ concept_id: 'c-1', frontmatter: { type: 'topic' }, body: '# B' });
      const store = buildStore();
      const result = await store.dispatch('okf/getConcept', { repoId: 'r-1', conceptId: 'c-1' });
      expect(result.ok).toBe(true);
      expect(result.concept.body).toBe('# B');
    });
  });

  describe('patchConcept', () => {
    it('PATCHes and splices content_hash + index_status into the row', async () => {
      mockListForRepo.mockResolvedValue(CONCEPTS);
      mockPatchConcept.mockResolvedValue({ ok: true, content_hash: 'NEW', index_status: 'parsed', updated_at: 'T2' });
      const store = buildStore();
      await store.dispatch('okf/openEditor', { repoId: 'r-1' });
      const result = await store.dispatch('okf/patchConcept', {
        repoId: 'r-1',
        conceptId: 'c-1',
        markdown: '# updated'
      });
      expect(result.ok).toBe(true);
      const rows = store.getters['okf/conceptsByRepo']('r-1');
      const row = rows.find((c) => c.concept_id === 'c-1');
      expect(row.content_hash).toBe('NEW');
      expect(row.index_status).toBe('parsed');
    });

    it('fails with VALIDATION_ERROR when markdown is missing', async () => {
      const store = buildStore();
      const result = await store.dispatch('okf/patchConcept', { repoId: 'r-1', conceptId: 'c-1' });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('VALIDATION_ERROR');
      expect(mockPatchConcept).not.toHaveBeenCalled();
    });

    it('body-only patch routes through patchConceptBody (labels write-through)', async () => {
      mockListForRepo.mockResolvedValue(CONCEPTS);
      mockPatchBody.mockResolvedValue({ ok: true, content_hash: 'BODY', index_status: 'parsed', updated_at: 'T3' });
      const store = buildStore();
      await store.dispatch('okf/openEditor', { repoId: 'r-1' });
      const result = await store.dispatch('okf/patchConcept', {
        repoId: 'r-1',
        conceptId: 'c-1',
        body: '# body only'
      });
      expect(result.ok).toBe(true);
      expect(mockPatchBody).toHaveBeenCalledWith('r-1', 'c-1', '# body only', undefined);
      expect(mockPatchConcept).not.toHaveBeenCalled();
      const row = store.getters['okf/conceptsByRepo']('r-1').find((c) => c.concept_id === 'c-1');
      expect(row.content_hash).toBe('BODY');
    });

    it('fails with VALIDATION_ERROR when both markdown AND body are given', async () => {
      const store = buildStore();
      const result = await store.dispatch('okf/patchConcept', {
        repoId: 'r-1',
        conceptId: 'c-1',
        markdown: '# a',
        body: 'b'
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('VALIDATION_ERROR');
      expect(mockPatchConcept).not.toHaveBeenCalled();
      expect(mockPatchBody).not.toHaveBeenCalled();
    });
  });

  describe('resplitRepo + autocorrectRepo', () => {
    it('resplit refreshes the concept list after re-ingest', async () => {
      mockResplit.mockResolvedValue({ ok: true, mode: 'B', total: 3 });
      // No openEditor ran — the FIRST list call is resplitRepo's refetch.
      mockListForRepo.mockResolvedValueOnce([{ concept_id: 'b-1', title: 'Page 1', index_status: 'parsed' }]);
      const store = buildStore();
      const result = await store.dispatch('okf/resplitRepo', { repoId: 'r-1', mode: 'B', fileId: 'f-1' });
      expect(result.ok).toBe(true);
      expect(mockResplit).toHaveBeenCalledWith('r-1', 'B', 'f-1', undefined);
      expect(store.getters['okf/conceptsByRepo']('r-1')).toHaveLength(1);
    });

    it('autocorrect dry-run does NOT refetch; apply DOES', async () => {
      mockAutocorrect.mockResolvedValue({ ok: true, changes: [], warnings: [] });
      mockListForRepo.mockResolvedValue(CONCEPTS);
      const store = buildStore();
      await store.dispatch('okf/openEditor', { repoId: 'r-1' });
      mockListForRepo.mockClear();
      await store.dispatch('okf/autocorrectRepo', { repoId: 'r-1', dryRun: true });
      expect(mockListForRepo).not.toHaveBeenCalled();
      await store.dispatch('okf/autocorrectRepo', { repoId: 'r-1', dryRun: false });
      expect(mockListForRepo).toHaveBeenCalledTimes(1);
    });
  });

  // #1577 story 2 — splitConcept: the store contract the confirm dialog
  // rides ({ok, code?, message?, ...summary}, never throws, tree refresh).
  describe('splitConcept (#1577 story 2)', () => {
    it('splits, refreshes the concept list and answers the summary', async () => {
      mockSplitConcept.mockResolvedValue({
        concept_id: 'big',
        parts: [
          { concept_id: 'big', chars: 120 },
          { concept_id: 'big-part-2', chars: 90 }
        ],
        created: 1,
        updated: 1,
        ceiling: 250000
      });
      mockListForRepo.mockResolvedValueOnce(CONCEPTS);
      const store = buildStore();
      const result = await store.dispatch('okf/splitConcept', { repoId: 'r-1', conceptId: 'big' });
      expect(result.ok).toBe(true);
      expect(result.created).toBe(1);
      expect(result.parts).toHaveLength(2);
      expect(mockSplitConcept).toHaveBeenCalledWith('r-1', 'big', {});
      expect(mockListForRepo).toHaveBeenCalled(); // the tree refresh
    });

    it('surfaces a refusal without throwing, with the code and message', async () => {
      mockSplitConcept.mockRejectedValue({
        status: 409,
        data: { error: 'PART_ID_CONFLICT', message: 'would overwrite existing concept(s) big-part-2' },
        message: 'would overwrite existing concept(s) big-part-2'
      });
      const store = buildStore();
      const result = await store.dispatch('okf/splitConcept', { repoId: 'r-1', conceptId: 'big' });
      expect(result).toMatchObject({
        ok: false,
        code: 'PART_ID_CONFLICT',
        message: 'would overwrite existing concept(s) big-part-2'
      });
      expect(mockListForRepo).not.toHaveBeenCalled(); // a refusal refetches nothing
    });

    it('validation guards a missing conceptId', async () => {
      const store = buildStore();
      const result = await store.dispatch('okf/splitConcept', { repoId: 'r-1' });
      expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(mockSplitConcept).not.toHaveBeenCalled();
    });
  });

  describe('dedupAnalyze + dedupPrune (#2232)', () => {
    it('polls a running job to done and answers the result envelope', async () => {
      mockDedupAnalyze.mockResolvedValue({ job_id: 'dd1', status: 'running' });
      mockDedupPoll
        .mockResolvedValueOnce({ job_id: 'dd1', status: 'running', progress: { phase: 'load' } })
        .mockResolvedValueOnce({
          job_id: 'dd1',
          status: 'done',
          result: { groups: [{ keeper: 'k', members: [] }], near_dup_complete: true }
        });
      const store = buildStore();
      const result = await store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
      expect(result).toMatchObject({ ok: true, near_dup_complete: true });
      expect(mockDedupPoll).toHaveBeenCalledWith('r-1', 'dd1');
    });

    it('surfaces a failed job without throwing', async () => {
      mockDedupAnalyze.mockResolvedValue({ job_id: 'dd2', status: 'running' });
      mockDedupPoll.mockResolvedValue({ job_id: 'dd2', status: 'error', error: 'boom' });
      const store = buildStore();
      const result = await store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
      expect(result).toMatchObject({ ok: false, code: 'DEDUP_FAILED', message: 'boom' });
    });

    it('a cache-hit job answers done on the first poll', async () => {
      mockDedupAnalyze.mockResolvedValue({ job_id: 'dd3', status: 'done', cached: true, result: { groups: [] } });
      const store = buildStore();
      const result = await store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
      expect(result).toMatchObject({ ok: true, cached: true });
      expect(mockDedupPoll).not.toHaveBeenCalled();
    });

    it('prunes and refreshes the rail; a refusal carries the server code', async () => {
      mockDedupPrune.mockResolvedValueOnce({ ok: true, keeper: 'k', pruned: ['d1'] });
      mockListForRepo.mockResolvedValueOnce(CONCEPTS);
      const store = buildStore();
      const out = await store.dispatch('okf/dedupPrune', {
        repoId: 'r-1',
        group: ['k', 'd1'],
        keeper: 'k',
        prune: ['d1']
      });
      expect(out).toMatchObject({ ok: true });
      expect(mockListForRepo).toHaveBeenCalled();
      mockDedupPrune.mockRejectedValueOnce({
        status: 400,
        data: { error: 'VALIDATION_ERROR', message: 'prune list must be group members' },
        message: 'prune list must be group members'
      });
      const refused = await store.dispatch('okf/dedupPrune', {
        repoId: 'r-1',
        group: ['k'],
        keeper: 'k',
        prune: ['x']
      });
      expect(refused).toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'prune list must be group members'
      });
    });
  });

  describe('dedupAnalyze — a 404 poll is transient (#2712)', () => {
    it('keeps polling while the job document is not visible yet', async () => {
      // The job document is written to the shared store once at create (and
      // again at the terminal settle), so a poll that lands on a replica that
      // has not seen it yet answers 404 while the job is running. The scan
      // keeps polling instead of ending on the answer.
      mockDedupAnalyze.mockResolvedValue({ job_id: 'dd4', status: 'running' });
      mockDedupPoll
        .mockRejectedValueOnce({
          status: 404,
          data: { error: 'DEDUP_JOB_NOT_FOUND' },
          message: 'No dedup analysis job dd4 for repo r-1'
        })
        .mockResolvedValueOnce({ job_id: 'dd4', status: 'done', result: { groups: [] } });
      const store = buildStore();
      const result = await store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
      expect(result).toMatchObject({ ok: true });
      expect(mockDedupPoll).toHaveBeenCalledTimes(2);
    });

    it('keeps polling a RAW axios-shaped 404 with the typed body (#2790)', async () => {
      // The same transient answer, read off a rejection carrying axios's own
      // shape ({response: {status, data}}) instead of the httpService
      // envelope. The error-shape knowledge is httpService's; the store must
      // see the same 404+code either way.
      mockDedupAnalyze.mockResolvedValue({ job_id: 'dd6', status: 'running' });
      mockDedupPoll
        .mockRejectedValueOnce({
          response: { status: 404, data: { error: 'DEDUP_JOB_NOT_FOUND' } },
          message: 'No dedup analysis job dd6 for repo r-1'
        })
        .mockResolvedValueOnce({ job_id: 'dd6', status: 'done', result: { groups: [] } });
      const store = buildStore();
      const result = await store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
      expect(result).toMatchObject({ ok: true });
      expect(mockDedupPoll).toHaveBeenCalledTimes(2);
    });

    it('words a job that never became visible as such, not as still running (#2786)', async () => {
      // The dedup job mirrors its document once at create and again only at
      // the terminal settle — there is no running-state mirror — so a job
      // whose document is not visible yet keeps being polled for the loop's
      // whole budget (150 polls at the 400 ms cadence). When NO poll ever saw
      // the job, "the analysis is still running" is a guess the scan cannot
      // support: it observed nothing running. The scan says so instead.
      jest.useFakeTimers();
      try {
        mockDedupAnalyze.mockResolvedValue({ job_id: 'dd5', status: 'running' });
        mockDedupPoll.mockRejectedValue({
          status: 404,
          data: { error: 'DEDUP_JOB_NOT_FOUND' },
          message: 'No dedup analysis job dd5 for repo r-1'
        });
        const store = buildStore();
        const pending = store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
        await jest.advanceTimersByTimeAsync(400 * 155);
        const result = await pending;
        expect(result).toMatchObject({
          ok: false,
          code: 'DEDUP_JOB_NOT_VISIBLE',
          message: 'okf.labErrors.dedupJobNotVisible'
        });
        expect(mockDedupPoll).toHaveBeenCalledTimes(150);
      } finally {
        mockDedupPoll.mockReset();
        jest.useRealTimers();
      }
    });

    it('keeps the still-running wording when the job WAS visible but never finished (#2786)', async () => {
      // The other budget-exhaustion path: the job answered every poll as
      // running. Here "still running" is what the scan observed.
      jest.useFakeTimers();
      try {
        mockDedupAnalyze.mockResolvedValue({ job_id: 'dd12', status: 'running' });
        mockDedupPoll.mockResolvedValue({ job_id: 'dd12', status: 'running' });
        const store = buildStore();
        const pending = store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
        await jest.advanceTimersByTimeAsync(400 * 155);
        const result = await pending;
        expect(result).toMatchObject({ ok: false, code: 'DEDUP_TIMEOUT', message: 'okf.labErrors.dedupStillRunning' });
        expect(mockDedupPoll).toHaveBeenCalledTimes(150);
      } finally {
        mockDedupPoll.mockReset();
        jest.useRealTimers();
      }
    });

    it('reads a terminal status on the last poll instead of timing out', async () => {
      // The budget counts polls and the status is checked at the top of the
      // next pass: a job that finishes on poll #150 is read as done.
      jest.useFakeTimers();
      try {
        mockDedupAnalyze.mockResolvedValue({ job_id: 'dd11', status: 'running' });
        let polls = 0;
        mockDedupPoll.mockImplementation(() => {
          polls += 1;
          return Promise.resolve(
            polls === 150
              ? { job_id: 'dd11', status: 'done', result: { groups: [] } }
              : { job_id: 'dd11', status: 'running' }
          );
        });
        const store = buildStore();
        const pending = store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
        await jest.advanceTimersByTimeAsync(400 * 160);
        const result = await pending;
        expect(result).toMatchObject({ ok: true });
        expect(mockDedupPoll).toHaveBeenCalledTimes(150);
      } finally {
        mockDedupPoll.mockReset();
        jest.useRealTimers();
      }
    });

    it('ends the scan at once on a poll rejection that is not a 404', async () => {
      // Only a 404 is the "not visible yet" answer; a 500 is a real failure
      // and must not be retried as if it were transient.
      mockDedupAnalyze.mockResolvedValue({ job_id: 'dd7', status: 'running' });
      mockDedupPoll.mockRejectedValueOnce({ status: 500, message: 'Internal error' });
      const store = buildStore();
      const result = await store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
      expect(result).toMatchObject({ ok: false, code: 'DEDUP_FAILED', message: 'Internal error' });
      expect(mockDedupPoll).toHaveBeenCalledTimes(1);
    });

    it('ends the scan at once on a 404 that is not the controller job-not-found code', async () => {
      // A 404 is "not visible yet" only when the controller answered its
      // typed DEDUP_JOB_NOT_FOUND; a 404 for a missing route or a misroute
      // is a real failure and must end the scan at once.
      mockDedupAnalyze.mockResolvedValue({ job_id: 'dd9', status: 'running' });
      mockDedupPoll.mockRejectedValueOnce({ status: 404, data: { message: 'Not Found' }, message: 'Not Found' });
      const store = buildStore();
      const result = await store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
      expect(result).toMatchObject({ ok: false, code: 'DEDUP_FAILED', message: 'Not Found' });
      expect(mockDedupPoll).toHaveBeenCalledTimes(1);
    });

    it('a poll answering nothing ends the scan with the vanished wording (#2783)', async () => {
      mockDedupAnalyze.mockResolvedValue({ job_id: 'dd13', status: 'running' });
      mockDedupPoll.mockResolvedValueOnce(null);
      const store = buildStore();
      const result = await store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
      expect(result).toMatchObject({ ok: false, code: 'DEDUP_FAILED', message: 'okf.labErrors.dedupJobVanished' });
      expect(mockDedupPoll).toHaveBeenCalledTimes(1);
    });

    it('a rejection with no message falls back to the registry key, never bare English (#2783)', async () => {
      mockDedupAnalyze.mockResolvedValue({ job_id: 'dd14', status: 'running' });
      mockDedupPoll.mockRejectedValueOnce({ status: 500 });
      const store = buildStore();
      const result = await store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
      expect(result).toMatchObject({ ok: false, code: 'DEDUP_FAILED', message: 'okf.labErrors.dedupFailed' });
    });

    it('reads the axios-shaped 404 and its typed code as not ready', async () => {
      mockDedupAnalyze.mockResolvedValue({ job_id: 'dd10', status: 'running' });
      mockDedupPoll
        .mockRejectedValueOnce({
          response: { status: 404, data: { error: 'DEDUP_JOB_NOT_FOUND' } },
          message: 'Request failed with status code 404'
        })
        .mockResolvedValueOnce({ job_id: 'dd10', status: 'done', result: { groups: [] } });
      const store = buildStore();
      const result = await store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
      expect(result).toMatchObject({ ok: true });
      expect(mockDedupPoll).toHaveBeenCalledTimes(2);
    });

    it('falls back to a generic message when a failed job carries no error', async () => {
      mockDedupAnalyze.mockResolvedValue({ job_id: 'dd8', status: 'running' });
      mockDedupPoll.mockResolvedValueOnce({ job_id: 'dd8', status: 'failed' });
      const store = buildStore();
      const result = await store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
      expect(result).toMatchObject({ ok: false, code: 'DEDUP_FAILED', message: 'okf.labErrors.dedupFailed' });
    });

    it('ends the scan on the registry failed status (owner replica gone)', async () => {
      // The shared registry reports a running job whose owner replica died
      // as status 'failed' — terminal, like the service's own 'error'.
      mockDedupAnalyze.mockResolvedValue({ job_id: 'dd6', status: 'running' });
      mockDedupPoll.mockResolvedValueOnce({
        job_id: 'dd6',
        status: 'failed',
        error: 'the replica that ran this job is gone'
      });
      const store = buildStore();
      const result = await store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
      expect(result).toMatchObject({
        ok: false,
        code: 'DEDUP_FAILED',
        message: 'the replica that ran this job is gone'
      });
      expect(mockDedupPoll).toHaveBeenCalledTimes(1);
    });

    it('closes the wait entry when the start call answers no job id', async () => {
      // The scan registers one operation-wait entry before the start call;
      // a start that answers no job id must fail it like every other
      // failure path, not leave it active.
      mockDedupAnalyze.mockResolvedValue({ status: 'running' });
      const store = buildStore();
      const result = await store.dispatch('okf/dedupAnalyze', { repoId: 'r-1' });
      expect(result).toMatchObject({ ok: false, code: 'DEDUP_FAILED', message: 'okf.labErrors.dedupNoJobId' });
      const wait = require('@/services/operationWaitService').default;
      const active = wait.getSnapshot().operations.filter((o) => o.name === 'dedup-analyze' && o.state === 'active');
      expect(active).toHaveLength(0);
    });
  });

  describe('renameConcept (#2231)', () => {
    it('renames and refreshes the concept list — the ids are row identity', async () => {
      mockRenameConcept.mockResolvedValue({ ok: true });
      mockListForRepo.mockResolvedValueOnce(CONCEPTS);
      const store = buildStore();
      const result = await store.dispatch('okf/renameConcept', {
        repoId: 'r-1',
        conceptId: 'c-1',
        newName: 'Renamed'
      });
      expect(result).toMatchObject({ ok: true });
      expect(mockRenameConcept).toHaveBeenCalledWith('r-1', 'c-1', 'Renamed');
      // the refresh rides the REAL fetch path (string repoId — the paging
      // crawl and its staleness guard key on it)
      expect(mockListForRepo).toHaveBeenCalled();
      expect(mockListForRepo.mock.calls[0][0]).toBe('r-1');
    });

    it('surfaces a collision refusal without throwing, with the server code and message', async () => {
      mockRenameConcept.mockRejectedValue({
        status: 409,
        data: { error: 'CONCEPT_ID_COLLISION', message: 'another concept already uses this id' },
        message: 'another concept already uses this id'
      });
      const store = buildStore();
      const result = await store.dispatch('okf/renameConcept', {
        repoId: 'r-1',
        conceptId: 'c-1',
        newName: 'Renamed'
      });
      expect(result).toMatchObject({
        ok: false,
        code: 'CONCEPT_ID_COLLISION',
        message: 'another concept already uses this id'
      });
      expect(mockListForRepo).not.toHaveBeenCalled(); // a refusal refetches nothing
    });

    it('validation guards a missing newName', async () => {
      const store = buildStore();
      const result = await store.dispatch('okf/renameConcept', { repoId: 'r-1', conceptId: 'c-1' });
      expect(result).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(mockRenameConcept).not.toHaveBeenCalled();
    });
  });

  describe('setEditorSubTab', () => {
    it('defaults to editor and coerces unknown values back to editor', () => {
      const store = buildStore();
      expect(store.getters['okf/editorSubTab']).toBe('editor');
      store.dispatch('okf/setEditorSubTab', 'wizard');
      expect(store.getters['okf/editorSubTab']).toBe('wizard');
      store.dispatch('okf/setEditorSubTab', 'nonsense');
      expect(store.getters['okf/editorSubTab']).toBe('editor');
    });
  });

  describe('lifecycle lanes (David, 2026-08-28)', () => {
    it('maps the five lanes: publish+serving → Ingested, retracted stays visible', async () => {
      mockList.mockResolvedValue([
        { repo_id: 'a', lifecycle_state: 'draft' },
        { repo_id: 'b', lifecycle_state: 'register' },
        { repo_id: 'c', lifecycle_state: 'review' },
        { repo_id: 'd', lifecycle_state: 'approve' },
        { repo_id: 'e', lifecycle_state: 'publish' },
        { repo_id: 'f', lifecycle_state: 'publish', ingested_at: '2026-08-28T10:00:00Z' },
        { repo_id: 'g', lifecycle_state: 'retracted' }
      ]);
      const store = buildStore();
      await store.dispatch('okf/fetchRepos', { stage: 'all' });
      const lanes = store.state.okf.reposByStage;
      expect(lanes.draft.sort()).toEqual(['a', 'b']);
      expect(lanes.in_review.sort()).toEqual(['c', 'd']);
      expect(lanes.published).toEqual(['e']);
      expect(lanes.ingested).toEqual(['f']);
      expect(lanes.retracted).toEqual(['g']);
    });

    it('publish lands in the published lane (the old code compared the NEVER-set "published" value)', async () => {
      mockList.mockResolvedValue([{ repo_id: 'p1', lifecycle_state: 'publish' }]);
      const store = buildStore();
      await store.dispatch('okf/fetchRepos', { stage: 'all' });
      expect(store.state.okf.reposByStage.published).toEqual(['p1']);
    });
  });

  describe('lifecycleTransition / deleteRepoAction / fetchVersions / import', () => {
    it('lifecycleTransition dispatches to ops and refreshes the repo row', async () => {
      mockLifecycle.mockResolvedValueOnce({ ok: true, lifecycle_state: 'review' });
      mockGet.mockResolvedValueOnce({ repo_id: 'r-1', lifecycle_state: 'review', version: 0 });
      const store = buildStore();
      const res = await store.dispatch('okf/lifecycleTransition', { repoId: 'r-1', action: 'submit' });
      expect(res.ok).toBe(true);
      expect(mockLifecycle).toHaveBeenCalledWith('r-1', 'submit', {});
      expect(store.state.okf.reposById['r-1'].lifecycle_state).toBe('review');
    });

    it('lifecycleTransition surfaces gate failures without throwing', async () => {
      mockLifecycle.mockRejectedValueOnce(Object.assign(new Error('no PII scan'), { code: 'PUBLISH_GATE_BLOCKED' }));
      const store = buildStore();
      const res = await store.dispatch('okf/lifecycleTransition', { repoId: 'r-1', action: 'publish' });
      expect(res).toMatchObject({ ok: false, code: 'PUBLISH_GATE_BLOCKED' });
    });

    it('deleteRepoAction removes the repo from the cache + lanes', async () => {
      mockList.mockResolvedValueOnce([{ repo_id: 'r-del', lifecycle_state: 'draft' }]);
      const store = buildStore();
      await store.dispatch('okf/fetchRepos', { stage: 'all' });
      mockDeleteRepo.mockResolvedValueOnce({ status: 'deleted' });
      const res = await store.dispatch('okf/deleteRepoAction', { repoId: 'r-del' });
      expect(res.ok).toBe(true);
      expect(store.state.okf.reposById['r-del']).toBeUndefined();
      expect(store.state.okf.reposByStage.draft).not.toContain('r-del');
    });

    it('fetchVersions caches the manifests per repo', async () => {
      mockListVersions.mockResolvedValue([{ bundle_version: 1, okf_tag: 'okf:v1' }]);
      const store = buildStore();
      const res = await store.dispatch('okf/fetchVersions', 'r-1');
      expect(res.ok).toBe(true);
      expect(store.getters['okf/versionsByRepo']('r-1')).toHaveLength(1);
      expect(store.getters['okf/versionsByRepo']('other')).toHaveLength(0);
    });

    it('upsertImported creates the repo from a zip and refreshes the lanes', async () => {
      mockCreate.mockResolvedValueOnce({ repo_id: 'r-imp', name: 'Imported', domain: 'general' });
      mockImport.mockResolvedValueOnce({ ok: true });
      const store = buildStore();
      const file = new File(['zip'], 'bundle.zip', { type: 'application/zip' });
      const res = await store.dispatch('okf/upsertImported', { file, name: 'Imported', domain: 'general' });
      expect(res.ok).toBe(true);
      expect(store.state.okf.reposById['r-imp']).toBeTruthy();
      expect(store.state.okf.reposByStage.draft).toContain('r-imp');
    });
  });
});
