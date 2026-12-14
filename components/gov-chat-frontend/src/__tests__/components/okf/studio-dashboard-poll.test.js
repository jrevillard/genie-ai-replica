'use strict';

/**
 * The dashboard's poll (#2193) — WHEN it runs, and what it costs.
 *
 * The Studio dashboard polls the repository list so a card flips on its own
 * when a settle or a re-ingest lands. Measured on the venue (2026-11-26):
 * the poll ran every 5 s, unconditionally — including while the dashboard
 * was hidden behind another tab or while the Testing Lab (the editor) was
 * open over it — and every poll shipped and committed the whole list, so a
 * deployment where nothing changed still paid a full re-render every five
 * seconds.
 *
 * The rules pinned here:
 *   1. the interval is 20 s (not 5 s);
 *   2. NO request while the tab is hidden;
 *   3. NO request while the editor (the Testing Lab) is open over it;
 *   4. the poll REVALIDATES (the conditional list), so a quiet deployment
 *      costs a 304 and no commit.
 */

const { mount } = require('@vue/test-utils');

jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  default: {
    list: jest.fn().mockResolvedValue([]),
    listConditional: jest.fn().mockResolvedValue({ notModified: true, items: [], validator: 'W/"v1"' }),
    get: jest.fn().mockResolvedValue(null),
    lifecycle: jest.fn().mockResolvedValue({ ok: true }),
    deleteRepo: jest.fn().mockResolvedValue({ status: 'deleted' }),
    listVersions: jest.fn(),
    getRepoLogs: jest.fn().mockResolvedValue([]),
    create: jest.fn(),
    importConcepts: jest.fn(),
    mintVersion: jest.fn(),
    update: jest.fn().mockResolvedValue({ ok: true })
  }
}));

const mockExportRepoZip = jest.fn();
const mockPublish = jest.fn();
const mockIngest = jest.fn();
const mockRetract = jest.fn();
const mockLifecycle = jest.fn().mockResolvedValue({ ok: true });
const mockDeleteRepo = jest.fn().mockResolvedValue({ ok: true });
const mockListVersions = jest.fn().mockResolvedValue([]);
const mockLoadSubjectAreaOptions = jest
  .fn()
  .mockResolvedValue([{ value: 'Water Supply', label: 'Water Supply' }]);

jest.mock(
  '@/services/okfRepoOps',
  () =>
    require('@/__tests__/mocks/okfRepoOps').mockOkfRepoOps({
      exportRepoZip: mockExportRepoZip,
      publish: mockPublish,
      ingest: mockIngest,
      retract: mockRetract,
      lifecycle: mockLifecycle,
      deleteRepo: mockDeleteRepo,
      listVersions: mockListVersions,
      loadSubjectAreaOptions: mockLoadSubjectAreaOptions
    })
);

const Vuex = require('vuex');
const okfModule = require('@/store/modules/okf').default;
const OkfStudioDashboard = require('@/components/okf/StudioDashboard.vue').default;

function buildStore() {
  return new Vuex.Store({
    modules: {
      okf: { ...okfModule, state: () => JSON.parse(JSON.stringify(okfModule.state())) }
    }
  });
}

function mountDashboard() {
  const store = buildStore();
  const dispatch = jest.spyOn(store, 'dispatch');
  const wrapper = mount(OkfStudioDashboard, {
    global: {
      mocks: { $store: store },
      stubs: {
        teleport: true,
        // The Lab dialog is stubbed: this suite is about the POLL, and the
        // real dialog mounts its own polling children (whose async mounts
        // outlive the suite).
        OkfTestingLabDialog: true
      }
    }
  });
  return { wrapper, store, dispatch };
}

/** Set document.hidden and return the restore function. */
function setHidden(hidden) {
  const original = Object.getOwnPropertyDescriptor(document, 'hidden');
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
  return () => {
    if (original) Object.defineProperty(document, 'hidden', original);
    else delete document.hidden;
  };
}

describe('the Studio dashboard poll (#2193)', () => {
  let restoreHidden = null;

  afterEach(() => {
    if (restoreHidden) restoreHidden();
    restoreHidden = null;
    jest.restoreAllMocks();
  });

  it('polls every 20 s, not every 5 s', () => {
    const spy = jest.spyOn(global, 'setInterval');
    const { wrapper } = mountDashboard();
    expect(spy).toHaveBeenCalledWith(expect.any(Function), 20000);
    wrapper.unmount();
  });

  it('NO request while the tab is hidden', async () => {
    restoreHidden = setHidden(true);
    const { wrapper, dispatch } = mountDashboard();
    dispatch.mockClear();
    await wrapper.vm.pollBuilding();
    // The LIST is not fetched — a hidden tab is not on screen to show the
    // answer.
    expect(dispatch).not.toHaveBeenCalledWith('okf/fetchReposIfChanged', expect.anything());
    expect(dispatch).not.toHaveBeenCalledWith('okf/fetchRepos', expect.anything());
    wrapper.unmount();
  });

  it('NO request while the editor (the Testing Lab) is open over the dashboard', async () => {
    const { wrapper, dispatch } = mountDashboard();
    dispatch.mockClear();
    wrapper.vm.headTestRepo = { repo_id: 'r1', name: 'R' };
    await wrapper.vm.pollBuilding();
    expect(dispatch).not.toHaveBeenCalledWith('okf/fetchReposIfChanged', expect.anything());
    expect(dispatch).not.toHaveBeenCalledWith('okf/fetchRepos', expect.anything());
    wrapper.unmount();
  });

  it('the poll REVALIDATES — the conditional list, not a full fetch', async () => {
    const { wrapper, dispatch } = mountDashboard();
    dispatch.mockClear();
    await wrapper.vm.pollBuilding();
    expect(dispatch).toHaveBeenCalledWith('okf/fetchReposIfChanged', { stage: 'all' });
    wrapper.unmount();
  });

  it('the poll resumes the moment the tab comes back', async () => {
    const { wrapper, dispatch } = mountDashboard();
    dispatch.mockClear();
    restoreHidden = setHidden(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await wrapper.vm.$nextTick();
    expect(dispatch).toHaveBeenCalledWith('okf/fetchReposIfChanged', { stage: 'all' });
    wrapper.unmount();
  });

  it('the poll is torn down with the dashboard — no timer outlives it', () => {
    const clear = jest.spyOn(global, 'clearInterval');
    const { wrapper } = mountDashboard();
    wrapper.unmount();
    expect(clear).toHaveBeenCalled();
  });
});
