'use strict';

/**
 * FRONTMATTER PANEL — the Suggest-tags flow (1-8g-m, 2026-10-11).
 *
 * Live failure this pins: on the 999-concept Indonesia repo the suggester
 * sampled the FIRST 20 concepts by auto-key, so four of seven subject areas
 * never reached the LLM — and it then proposed `modern-politics` /
 * `contemporary-culture` as FORBIDDEN for a corpus holding 133 Politics and
 * 99 Culture concepts (a live hard-veto trap). The server now returns
 * `coverage` and `forbidden_rejected`; this test pins that BOTH are shown,
 * so neither the sampling breadth nor a silently-dropped tag is invisible.
 *
 * Also pins the pre-existing behaviour this change must NOT regress: the
 * suggestion still REPLACES the local shape, and forbidden chips still flag
 * which values came from the LLM.
 */

jest.mock('@/services/frontmatterService', () => ({
  getFrontmatter: jest.fn(),
  patchFrontmatter: jest.fn(),
  suggestFrontmatter: jest.fn()
}));

jest.mock('@/services/studioService', () => ({
  __esModule: true,
  default: {
    saveDraft: jest.fn().mockRejectedValue({ status: 404 }),
    getDraft: jest.fn().mockRejectedValue({ status: 404 })
  }
}));
jest.mock('@/services/repoOkfService', () =>
  require('@/__tests__/mocks/proxyDefaultService').proxyDefaultService({ ok: true })
);
jest.mock('@/services/crawlerToOkfService', () => ({
  __esModule: true,
  default: { convertCrawlToOkf: jest.fn() }
}));
jest.mock('@/services/conceptService', () => ({
  __esModule: true,
  default: {
    listForRepo: jest.fn().mockResolvedValue([]),
    get: jest.fn().mockResolvedValue({ frontmatter: {}, body: '' }),
    update: jest.fn()
  }
}));
// the REAL isLabelsStale rides the factory — the #932 test pins the pill's
// render condition
jest.mock('@/services/okfRepoOps', () => require('@/__tests__/mocks/okfRepoOps').mockOkfRepoOps());
jest.mock('@/services/headTestService', () => require('@/__tests__/mocks/proxyDefaultService').proxyDefaultService());
jest.mock('@/services/ragasService', () => require('@/__tests__/mocks/proxyDefaultService').proxyDefaultService());
jest.mock('@/services/modelConfigService', () =>
  require('@/__tests__/mocks/proxyDefaultService').proxyDefaultService()
);

const Vuex = require('vuex');
const okfModule = require('@/store/modules/okf').default;
const { mount } = require('@vue/test-utils');
const frontmatterService = require('@/services/frontmatterService');
const OkfFrontmatterPanel = require('@/components/okf/FrontmatterPanel.vue').default;

const REPO = { repo_id: 'r-1', name: 'Indonesia History - LLM' };

// #2240 — the panel's chips now live in the okf store's shared
// frontmatter state, so every mount gets a REAL store.
function buildStore() {
  return new Vuex.Store({
    modules: { okf: { ...okfModule, state: () => JSON.parse(JSON.stringify(okfModule.state())) } }
  });
}

function mountPanel(props = {}, store) {
  return mount(OkfFrontmatterPanel, {
    global: {
      plugins: [store || buildStore()],
      stubs: {
        DsButton: { template: '<button><slot /></button>' },
        DsInput: true,
        DsSelect: true,
        DsTag: { template: '<span><slot /></span>' },
        DsSpinner: true,
        DsInfoTip: true
      }
    },
    props: { repoId: REPO.repo_id, ...props }
  });
}

const SUGGESTION = {
  topic: ['indonesian-history', 'religion', 'archaeology'],
  entity: ['borobudur', 'sailendra'],
  scope: 'historical',
  forbidden: ['tourism'],
  summary: 'Indonesian history.',
  keyword: [],
  forbidden_suggestions: [{ value: 'tourism', suggested: true }],
  coverage: {
    concepts_total: 999,
    concepts_sampled: 21,
    label_count: 7,
    labels_represented: 7,
    labels_unrepresented: [],
    histogram: [{ label: 'History', count: 513 }]
  },
  forbidden_rejected: [
    {
      value: 'modern-politics',
      reason: 'the corpus contains 133 "Politics" concepts — forbidding this would veto valid queries',
      corpus_label: 'Politics',
      corpus_label_count: 133
    }
  ]
};

describe('FrontmatterPanel — Suggest tags (1-8g-m)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('#932: the labels-stale pill renders only in the edit-to-drain window', () => {
    const stale = {
      repo_id: 'r-1',
      lifecycle_state: 'publish',
      version: 2,
      ingested_at: null,
      ingested_version: null,
      rag_ingestion: { status: 'completed', requested_at: '2026-11-05T00:00:00Z' }
    };
    const fresh = {
      repo_id: 'r-1',
      lifecycle_state: 'publish',
      version: 1,
      ingested_at: '2026-11-05T01:00:00Z',
      ingested_version: 1,
      rag_ingestion: { status: 'completed', requested_at: '2026-11-05T00:00:00Z' }
    };
    const staleStore = buildStore();
    staleStore.state.okf.reposById[REPO.repo_id] = stale;
    let w = mountPanel({}, staleStore);
    expect(w.text()).toContain('Labels stale — re-ingest to apply');
    w.unmount();
    const freshStore = buildStore();
    freshStore.state.okf.reposById[REPO.repo_id] = fresh;
    w = mountPanel({}, freshStore);
    expect(w.text()).not.toContain('Labels stale — re-ingest to apply');
    w.unmount();
    w = mountPanel();
    expect(w.text()).not.toContain('Labels stale — re-ingest to apply');
  });

  test('the suggestion REPLACES the local shape (curator then edits)', async () => {
    frontmatterService.suggestFrontmatter.mockResolvedValue({ suggested: SUGGESTION });
    const w = mountPanel();
    await w.vm.onSuggestTags();
    expect(w.vm.shape.topic).toEqual(['indonesian-history', 'religion', 'archaeology']);
    expect(w.vm.shape.forbidden).toEqual(['tourism']);
    // forbidden chips still flag which values the LLM proposed
    expect(w.vm.suggestedForbidden).toEqual(['tourism']);
  });

  test('coverage is rendered — the curator sees what the sample was drawn from', async () => {
    frontmatterService.suggestFrontmatter.mockResolvedValue({ suggested: SUGGESTION });
    const w = mountPanel();
    await w.vm.onSuggestTags();
    expect(w.vm.suggestionCoverage).toMatchObject({ concepts_total: 999, concepts_sampled: 21, label_count: 7 });
    const html = w.html();
    expect(html).toContain('999');
    expect(html).toContain('21');
  });

  test('a forbidden tag the server rejected is SHOWN with its reason (never silently dropped)', async () => {
    frontmatterService.suggestFrontmatter.mockResolvedValue({ suggested: SUGGESTION });
    const w = mountPanel();
    await w.vm.onSuggestTags();
    expect(w.vm.suggestionRejected).toHaveLength(1);
    const html = w.html();
    expect(html).toContain('modern-politics');
    expect(html).toContain('Politics');
  });

  test('a legacy server (no coverage / no rejected) renders nothing extra and still applies the set', async () => {
    const legacy = {
      topic: ['a', 'b', 'c'],
      entity: [],
      scope: 's',
      forbidden: ['x'],
      summary: 'sum',
      keyword: []
    };
    frontmatterService.suggestFrontmatter.mockResolvedValue({ suggested: legacy });
    const w = mountPanel();
    await w.vm.onSuggestTags();
    expect(w.vm.shape.topic).toEqual(['a', 'b', 'c']);
    expect(w.vm.suggestionCoverage).toBeNull();
    expect(w.vm.suggestionRejected).toEqual([]);
    // every forbidden value is treated as an LLM proposal (back-compat)
    expect(w.vm.suggestedForbidden).toEqual(['x']);
    expect(w.html()).not.toContain('okf-fmp__rejected');
  });

  test('validation issues and unvalidated tags are surfaced before saving', async () => {
    frontmatterService.suggestFrontmatter.mockResolvedValue({
      suggested: SUGGESTION,
      validation: {
        validated: false,
        inconsistencies: [{ tag: 'tourism', reason: 'corpus contains the forbidden domain' }],
        unvalidated: [{ tag: 'religion', reason: 'truncated_sample' }]
      }
    });
    const w = mountPanel();
    await w.vm.onSuggestTags();
    expect(w.vm.suggestionError).toBeTruthy();
    expect(w.vm.suggestionError).toContain('tourism');
    expect(w.vm.suggestionError).toContain('corpus contains the forbidden domain');
    expect(w.vm.suggestionError).toContain('religion');
    expect(w.html()).toContain('okf-fmp__error');
  });

  test('a budget-exhausted unvalidated entry surfaces its reason and skipped count', async () => {
    frontmatterService.suggestFrontmatter.mockResolvedValue({
      suggested: SUGGESTION,
      validation: {
        validated: true,
        inconsistencies: [],
        unvalidated: [{ tag: null, reason: 'validation_budget_exhausted', skipped_tags: 8 }]
      }
    });
    const w = mountPanel();
    await w.vm.onSuggestTags();
    expect(w.vm.suggestionError).toContain('validation time budget exhausted');
    expect(w.vm.suggestionError).toContain('8 tags skipped');
    expect(w.html()).toContain('okf-fmp__error');
  });

  test('unvalidated reasons are rendered as translated labels, not raw codes', async () => {
    frontmatterService.suggestFrontmatter.mockResolvedValue({
      suggested: SUGGESTION,
      validation: {
        validated: true,
        inconsistencies: [],
        unvalidated: [{ tag: 'religion', reason: 'truncated_sample' }]
      }
    });
    const w = mountPanel();
    await w.vm.onSuggestTags();
    expect(w.vm.suggestionError).toContain('religion');
    expect(w.vm.suggestionError).toContain('sample truncated');
    expect(w.vm.suggestionError).not.toContain('truncated_sample');
  });

  test('editing the tags clears the previous validation warning', async () => {
    frontmatterService.suggestFrontmatter.mockResolvedValue({
      suggested: SUGGESTION,
      validation: {
        validated: false,
        inconsistencies: [{ tag: 'tourism', reason: 'not supported' }]
      }
    });
    const w = mountPanel();
    await w.vm.onSuggestTags();
    expect(w.vm.suggestionError).toBeTruthy();
    w.vm.removeValue('topic', 0);
    expect(w.vm.suggestionError).toBeNull();
  });

  test('a validation_error message from suggest is surfaced before saving', async () => {
    frontmatterService.suggestFrontmatter.mockResolvedValue({
      suggested: SUGGESTION,
      validation: { validated: false, inconsistencies: [], validation_error: 'sample store down' }
    });
    const w = mountPanel();
    await w.vm.onSuggestTags();
    expect(w.vm.suggestionError).toContain('sample store down');
    expect(w.html()).toContain('okf-fmp__error');
  });

  test('a re-suggest clears the previous provenance notes', async () => {
    frontmatterService.suggestFrontmatter.mockResolvedValue({ suggested: SUGGESTION });
    const w = mountPanel();
    await w.vm.onSuggestTags();
    expect(w.vm.suggestionCoverage).not.toBeNull();
    frontmatterService.suggestFrontmatter.mockResolvedValue({
      suggested: { topic: ['z'], entity: [], scope: '', forbidden: [], summary: '', keyword: [] }
    });
    await w.vm.onSuggestTags();
    expect(w.vm.suggestionCoverage).toBeNull();
    expect(w.vm.suggestionRejected).toEqual([]);
  });

  test('an empty suggestion surfaces the existing error and clears the provenance notes', async () => {
    frontmatterService.suggestFrontmatter.mockResolvedValue({ suggested: SUGGESTION });
    const w = mountPanel();
    await w.vm.onSuggestTags();
    expect(w.vm.suggestionCoverage).not.toBeNull();
    // the next suggest comes back empty — error shown, stale notes cleared
    frontmatterService.suggestFrontmatter.mockResolvedValue({ suggested: null });
    await w.vm.onSuggestTags();
    expect(w.vm.suggestionError).toBeTruthy();
    expect(w.vm.suggestionCoverage).toBeNull();
    expect(w.vm.suggestionRejected).toEqual([]);
    expect(w.html()).toContain('okf-fmp__error');
  });
});

describe('FrontmatterPanel — pre-save flush (round 18, #80479)', () => {
  beforeEach(() => jest.clearAllMocks());

  // mapActions needs a REAL Vuex store with the okf module (a plain-object
  // mock leaves the namespace map undefined — same reason the lifecycle-ui
  // suite builds a real store).
  const Vuex = require('vuex');
  const okfModule = require('@/store/modules/okf').default;
  function buildStore() {
    return new Vuex.Store({
      modules: { okf: { ...okfModule, state: () => JSON.parse(JSON.stringify(okfModule.state())) } }
    });
  }

  // The data-loss race this pins: the panel's two-write save reads /index.md
  // AFTER dispatching saveFrontmatter — before the fix, the flushed autosave
  // PATCH could still be in flight and the save wrote a STALE body. The
  // flusher prop must be AWAITED: no dispatch until it resolves.
  test('onSave AWAITS the flusher promise before dispatching the save', async () => {
    let releaseFlush;
    const flushGate = new Promise((r) => {
      releaseFlush = r;
    });
    const flusher = jest.fn(() => flushGate);
    const store = buildStore();
    // #2240 — seed the chips through the shared state BEFORE the dispatch
    // replacement below (a replaced dispatch would swallow the action).
    await store.dispatch('okf/updateFrontmatterShape', {
      repoId: REPO.repo_id,
      shape: { topic: ['indonesian-history'], entity: [], scope: '', forbidden: [], summary: '', keyword: [] }
    });
    const dispatch = jest.fn(() => Promise.resolve({ ok: true }));
    store.dispatch = dispatch;
    const w = mount(OkfFrontmatterPanel, {
      global: {
        mocks: { $store: store },
        stubs: {
          DsButton: { template: '<button><slot /></button>' },
          DsInput: true,
          DsSelect: true,
          DsTag: { template: '<span><slot /></span>' },
          DsSpinner: true,
          DsInfoTip: true
        }
      },
      props: { repoId: REPO.repo_id, flusher }
    });
    const saving = w.vm.onSave();
    await Promise.resolve(); // a microtask: the flush call itself runs
    expect(flusher).toHaveBeenCalledTimes(1);
    // still gated on the flush: no SAVE dispatch yet (the seeding dispatch
    // above happened before onSave and does not count)
    expect(dispatch).not.toHaveBeenCalledWith('okf/saveFrontmatter', expect.anything());
    releaseFlush();
    await saving;
    expect(dispatch).toHaveBeenCalledWith('okf/saveFrontmatter', expect.objectContaining({ repoId: REPO.repo_id }));
    expect(w.vm.saving).toBe(false);
  });

  // No flusher prop → the legacy notification event still fires (hosts
  // without a concept editor keep the old best-effort contract).
  test('without a flusher the flush-before-save notification still emits', async () => {
    const store = buildStore();
    await store.dispatch('okf/updateFrontmatterShape', {
      repoId: REPO.repo_id,
      shape: { topic: ['indonesian-history'], entity: [], scope: '', forbidden: [], summary: '', keyword: [] }
    });
    const dispatch = jest.fn(() => Promise.resolve({ ok: true }));
    store.dispatch = dispatch;
    const w = mount(OkfFrontmatterPanel, {
      global: {
        mocks: { $store: store },
        stubs: {
          DsButton: { template: '<button><slot /></button>' },
          DsInput: true,
          DsSelect: true,
          DsTag: { template: '<span><slot /></span>' },
          DsSpinner: true,
          DsInfoTip: true
        }
      },
      props: { repoId: REPO.repo_id }
    });
    await w.vm.onSave();
    expect(w.emitted('flush-before-save')).toHaveLength(1);
    expect(dispatch).toHaveBeenCalledWith('okf/saveFrontmatter', expect.anything());
  });
});
