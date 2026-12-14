'use strict';

/**
 * #2240 — TWO FrontmatterPanel instances on the same repo share ONE state.
 *
 * Wizard Curate used to mount the panel twice (top-of-step + embedded
 * editor sidebar), each with its own local shape: editing chips in one
 * left the other stale, and the stale panel's save REPLACED the fresh
 * tags in the repo doc (full-replace write). Pinned here: an edit in
 * panel A is visible in panel B, and a save from panel A is visible
 * (dirty:false, savedAt) in panel B.
 */

const mockGetFrontmatter = jest.fn();
const mockPatchFrontmatter = jest.fn();

jest.mock('@/services/frontmatterService', () => ({
  __esModule: true,
  getFrontmatter: (...a) => mockGetFrontmatter(...a),
  patchFrontmatter: (...a) => mockPatchFrontmatter(...a),
  suggestFrontmatter: jest.fn()
}));

// #2240 — the action wrapper's ensureServices() lazy-requires EVERY
// service on the first dispatch; the component tests must mock the set so
// the require cannot pull the real http/axios stack inside jsdom.
jest.mock('@/services/studioService', () => ({
  __esModule: true,
  default: {
    saveDraft: jest.fn().mockRejectedValue({ status: 404 }),
    getDraft: jest.fn().mockRejectedValue({ status: 404 })
  }
}));
jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  // {ok:true} — the saveFrontmatter two-write checks the YAML leg's ok flag
  default: new Proxy({}, { get: () => jest.fn().mockResolvedValue({ ok: true }) })
}));
jest.mock('@/services/crawlerToOkfService', () => ({
  __esModule: true,
  default: { convertCrawlToOkf: jest.fn() }
}));
jest.mock('@/services/conceptService', () => ({
  __esModule: true,
  default: {
    listForRepo: jest.fn().mockResolvedValue([]),
    get: jest.fn().mockResolvedValue({ frontmatter: {}, body: '# index' }),
    update: jest.fn()
  }
}));
const mockIsLabelsStale = jest.fn(() => false);

jest.mock('@/services/okfRepoOps', () =>
  require('@/__tests__/mocks/okfRepoOps').mockOkfRepoOps({
    // the panel imports isLabelsStale as a NAMED export
    isLabelsStale: mockIsLabelsStale
  })
);
jest.mock('@/services/headTestService', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => jest.fn().mockResolvedValue({}) })
}));
jest.mock('@/services/ragasService', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => jest.fn().mockResolvedValue({}) })
}));
jest.mock('@/services/modelConfigService', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => jest.fn().mockResolvedValue({}) })
}));

const Vuex = require('vuex');
const { mount } = require('@vue/test-utils');
const okfModule = require('@/store/modules/okf').default;
const OkfFrontmatterPanel = require('@/components/okf/FrontmatterPanel.vue').default;

function buildStore() {
  return new Vuex.Store({
    modules: {
      okf: { ...okfModule, state: () => JSON.parse(JSON.stringify(okfModule.state())) }
    }
  });
}

function mountPanel(store, props = {}) {
  return mount(OkfFrontmatterPanel, {
    global: {
      plugins: [store],
      stubs: {
        DsButton: {
          template: `<button :disabled="disabled" @click="$emit('click')"><slot /></button>`,
          props: ['disabled']
        },
        DsInput: true,
        DsSelect: true,
        DsTag: { template: '<span><slot /></span>' },
        DsSpinner: true,
        DsInfoTip: true
      }
    },
    props: { repoId: 'r-1', ...props }
  });
}

describe('FrontmatterPanel — the shared-state contract (#2240)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetFrontmatter.mockResolvedValue({ repo_id: 'r-1', frontmatter: [] });
    mockPatchFrontmatter.mockResolvedValue({ frontmatter: {} });
  });

  test('an edit in panel A is visible in panel B (one state per repo)', async () => {
    const store = buildStore();
    const a = mountPanel(store);
    const b = mountPanel(store);
    await a.vm.loadFrontmatter();
    await b.vm.loadFrontmatter();
    a.vm.addDrafts.topic = 'portal';
    await a.vm.addValue('topic');
    const topicChips = () => b.vm.shape.topic;
    expect(topicChips()).toContain('portal');
    a.unmount();
    b.unmount();
  });

  test('a save from panel A clears dirty for panel B too (same savedAt)', async () => {
    const store = buildStore();
    const a = mountPanel(store);
    const b = mountPanel(store);
    await a.vm.loadFrontmatter();
    await b.vm.loadFrontmatter();
    a.vm.addDrafts.topic = 'portal';
    await a.vm.addValue('topic');
    await a.vm.onSave();
    expect(b.vm.fmState.dirty).toBe(false);
    expect(b.vm.fmState.savedAt).not.toBeNull();
    expect(mockPatchFrontmatter).toHaveBeenCalledWith('r-1', expect.objectContaining({ topic: ['portal'] }));
    a.unmount();
    b.unmount();
  });
});
