'use strict';

/**
 * #2240 — the Curate gate owns "always saved": unsaved tag changes CLOSE
 * the Continue gate (the A2 contract — the active step owns the gate)
 * and render the inline unsaved-changes banner; a successful save
 * re-opens the gate and clears the banner.
 */

const mockGetFrontmatter = jest.fn();
const mockPatchFrontmatter = jest.fn();
const mockPatchConcept = jest.fn();
const mockConceptGet = jest.fn();

jest.mock('@/services/frontmatterService', () => ({
  __esModule: true,
  getFrontmatter: (...a) => mockGetFrontmatter(...a),
  patchFrontmatter: (...a) => mockPatchFrontmatter(...a),
  suggestFrontmatter: jest.fn()
}));
jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  default: { patchConcept: (...a) => mockPatchConcept(...a) }
}));
jest.mock('@/services/conceptService', () => ({
  __esModule: true,
  default: { get: (...a) => mockConceptGet(...a) }
}));
jest.mock('@/services/safeMatter', () => ({
  __esModule: true,
  safeStringify: (body, _fm) => '--- fm ---\n' + body
}));
jest.mock('@/services/frontmatterMerge', () => ({
  __esModule: true,
  // identity — this suite pins the GATE, not the YAML merge contract
  mergeFrontmatterIntoIndexMarkdown: (md) => md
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
const OkfStepCurate = require('@/components/okf/steps/Curate.vue').default;

function buildStore() {
  return new Vuex.Store({
    modules: {
      okf: {
        ...okfModule,
        state: () => JSON.parse(JSON.stringify(okfModule.state())),
        getters: {
          ...(okfModule.getters || {}),
          // the wizard reads repoById for the readOnly flag
          repoById: () => () => ({ repo_id: 'r-1', ingested_at: null })
        }
      }
    }
  });
}

function mountCurate(store) {
  const w = mount(OkfStepCurate, {
    global: {
      plugins: [store],
      stubs: {
        OkfRepoEditor: true,
        DsButton: { template: `<button @click="$emit('click')"><slot /></button>` },
        DsInput: true,
        DsSelect: true,
        DsTag: true,
        DsSpinner: true,
        DsInfoTip: true,
        DsPill: { template: '<span><slot /></span>' }
      }
    },
    props: { draft: { repo_id: 'r-1', source_file_id: null } }
  });
  return { w };
}
// Vue 3: $on is gone — the gate events land in the wrapper's emitted array.
const gateCalls = (w) => (w.emitted('gate') || []).map((args) => args[0]);

describe('Curate — the unsaved-tags gate (#2240)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetFrontmatter.mockResolvedValue({ repo_id: 'r-1', frontmatter: [] });
    mockPatchFrontmatter.mockResolvedValue({ frontmatter: {} });
    mockConceptGet.mockResolvedValue({ frontmatter: {}, body: '# index' });
    mockPatchConcept.mockResolvedValue({ ok: true });
  });

  test('clean state: the gate is OPEN and no banner renders', async () => {
    const store = buildStore();
    const { w } = mountCurate(store);
    await new Promise((r) => setTimeout(r, 0));
    expect(gateCalls(w)).toContain(true);
    expect(w.text()).not.toContain('Unsaved tag changes');
    w.unmount();
  });

  test('dirty chips: the gate CLOSES and the banner renders', async () => {
    const store = buildStore();
    const { w } = mountCurate(store);
    await new Promise((r) => setTimeout(r, 0));
    const callsBefore = gateCalls(w).length;
    await store.dispatch('okf/updateFrontmatterShape', {
      repoId: 'r-1',
      shape: { topic: ['x'], entity: [], scope: '', forbidden: [], summary: '', keyword: [] }
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(gateCalls(w).slice(callsBefore)).toContain(false);
    expect(w.text()).toContain('Unsaved tag changes');
    w.unmount();
  });

  test('a save re-opens the gate and clears the banner', async () => {
    const store = buildStore();
    const { w } = mountCurate(store);
    await new Promise((r) => setTimeout(r, 0));
    await store.dispatch('okf/updateFrontmatterShape', {
      repoId: 'r-1',
      shape: { topic: ['x'], entity: [], scope: '', forbidden: [], summary: '', keyword: [] }
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(w.text()).toContain('Unsaved tag changes');
    await store.dispatch('okf/saveFrontmatter', {
      repoId: 'r-1',
      shape: { topic: ['x'], entity: [], scope: '', forbidden: [], summary: '', keyword: [] }
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(gateCalls(w)).toContain(true);
    expect(w.text()).not.toContain('Unsaved tag changes');
    w.unmount();
  });
});
