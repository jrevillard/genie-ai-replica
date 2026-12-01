'use strict';

/**
 * #2243 — the editor's persisted drag widths (railWidth/metaWidth px) can
 * exceed a narrow container (the wizard's Review embed): a width persisted
 * on a wide viewport blows the layout in a narrow one. The grid template
 * must CLAMP every fixed track with minmax(0, Npx) so the container rules.
 */

const { shallowMount } = require('@vue/test-utils');
const Vuex = require('vuex');
const okfModule = require('@/store/modules/okf').default;
const OkfRepoEditor = require('@/components/okf/editor/RepoEditor.vue').default;

jest.mock('@/services/studioService', () => ({
  __esModule: true,
  default: {
    saveDraft: jest.fn().mockRejectedValue({ status: 404 }),
    getDraft: jest.fn().mockRejectedValue({ status: 404 })
  }
}));
jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => jest.fn().mockResolvedValue({ ok: true }) })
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
  ...jest.requireActual('@/services/okfRepoOps'),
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

function buildStore() {
  return new Vuex.Store({
    modules: { okf: { ...okfModule, state: () => JSON.parse(JSON.stringify(okfModule.state())) } }
  });
}

function mountEditor() {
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
    propsData: { repoId: 'r-1' }
  });
}

describe('RepoEditor — the grid clamps its persisted pane widths (#2243)', () => {
  test('both fixed tracks are minmax(0, Npx) when the meta pane is open', () => {
    const w = mountEditor();
    const tpl = w.vm.gridStyle.gridTemplateColumns;
    expect(tpl).toBe(`minmax(0, ${w.vm.railWidth}px) 6px minmax(0, 1fr) 6px minmax(0, ${w.vm.metaWidth}px)`);
    w.unmount();
  });

  test('the collapsed variant clamps the rail too', () => {
    const w = mountEditor();
    w.vm.metaCollapsed = true;
    const tpl = w.vm.gridStyle.gridTemplateColumns;
    expect(tpl).toBe(`minmax(0, ${w.vm.railWidth}px) 6px minmax(0, 1fr)`);
    w.unmount();
  });
});
