'use strict';

/**
 * #2240 — one frontmatter surface per context. The standalone editor
 * keeps its sidebar FrontmatterPanel; the wizard's Curate step embeds
 * RepoEditor with showFrontmatterPanel:false so the step's OWN top panel
 * is the ONLY surface (the user ruling: suggestions once-and-once-only).
 */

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
  default: new Proxy({}, { get: () => jest.fn().mockResolvedValue({}) })
}));
jest.mock('@/services/crawlerToOkfService', () => ({
  __esModule: true,
  default: { convertCrawlToOkf: jest.fn() }
}));
jest.mock('@/services/conceptService', () => ({
  __esModule: true,
  default: { listForRepo: jest.fn().mockResolvedValue([]), get: jest.fn().mockResolvedValue({}), update: jest.fn() }
}));
jest.mock('@/services/okfRepoOps', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => jest.fn().mockResolvedValue({}) })
}));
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
const okfModule = require('@/store/modules/okf').default;

function buildStore() {
  return new Vuex.Store({
    modules: {
      okf: { ...okfModule, state: () => JSON.parse(JSON.stringify(okfModule.state())) }
    }
  });
}

const { shallowMount } = require('@vue/test-utils');
const OkfRepoEditor = require('@/components/okf/editor/RepoEditor.vue').default;
const OkfFrontmatterPanel = require('@/components/okf/FrontmatterPanel.vue').default;

function mountEditor(extraProps = {}) {
  return shallowMount(OkfRepoEditor, {
    global: {
      plugins: [buildStore()],
      stubs: {
        DsButton: true,
        DsInput: true,
        DsSelect: true,
        DsTag: true,
        DsSpinner: true,
        DsInfoTip: true,
        DsPill: true,
        DsDialog: true
      }
    },
    propsData: { repoId: 'r-1', ...extraProps }
  });
}

describe('RepoEditor — the frontmatter panel mount (#2240)', () => {
  test('default: the sidebar panel renders (the editor context)', () => {
    const w = mountEditor();
    expect(w.findComponent(OkfFrontmatterPanel).exists()).toBe(true);
    w.unmount();
  });

  test('showFrontmatterPanel:false — NO panel (the Curate embedding)', () => {
    const w = mountEditor({ showFrontmatterPanel: false });
    expect(w.findComponent(OkfFrontmatterPanel).exists()).toBe(false);
    w.unmount();
  });
});
