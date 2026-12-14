'use strict';

/**
 * #2257 wave 1 — the Studio dashboard's info-icon vocabulary (David,
 * 2026-12-02: "ALL terms — including the lanes on the dashboard — have
 * information icons so first-time users can understand EVERYTHING").
 *
 * Pins BOTH halves:
 *   1. the mounted dashboard renders its tips: one per lane header (the
 *      lane's meaning + the card anatomy that lives inside the card
 *      button, where a nested icon would be invalid HTML), the page title
 *      tip, and the per-action tips (lifecycle verb, Testing Lab,
 *      Versions, Export);
 *   2. every locale carries the tip keys (tipTitle, the six action tips,
 *      laneTip with all five lane keys) — no language loses the
 *      explanation.
 */

const fs = require('fs');
const path = require('path');
const { mount, enableAutoUnmount } = require('@vue/test-utils');
enableAutoUnmount(afterEach);

jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  default: {
    list: jest.fn().mockResolvedValue([]),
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

const mockExportRepoZip = jest.fn().mockResolvedValue('demo-v1.zip');
const mockPublish = jest.fn();
const mockIngest = jest.fn();
const mockRetract = jest.fn();
const mockLifecycle = jest.fn().mockResolvedValue({ ok: true });
const mockDeleteRepo = jest.fn().mockResolvedValue({ status: 'deleted' });
const mockListVersions = jest.fn().mockResolvedValue([]);
const mockLoadSubjectAreaOptions = jest.fn().mockResolvedValue([]);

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

const repoOkfService = require('@/services/repoOkfService').default;

jest.mock('@/services/documentFileService', () => ({
  __esModule: true,
  default: { downloadFile: jest.fn() }
}));

function buildStore() {
  const Vuex = require('vuex');
  const okfModule = require('@/store/modules/okf').default;
  return new Vuex.Store({
    modules: {
      okf: { ...okfModule, state: () => JSON.parse(JSON.stringify(okfModule.state())) }
    }
  });
}

const StudioDashboard = require('@/components/okf/StudioDashboard.vue').default;

const REPOS = [
  { repo_id: 'd1', name: 'Drafty', lifecycle_state: 'draft', concept_count: 1 },
  {
    repo_id: 'in',
    name: 'Ingesty',
    lifecycle_state: 'publish',
    version: 2,
    ingested_at: '2026-08-28T10:00:00Z',
    concept_count: 4
  }
];

async function mountDashboard() {
  const store = buildStore();
  repoOkfService.list.mockResolvedValue(REPOS);
  await store.dispatch('okf/fetchRepos', { stage: 'all' });
  const w = mount(StudioDashboard, {
    global: { plugins: [store], stubs: { teleport: true } }
  });
  await new Promise((r) => setTimeout(r, 0));
  await w.vm.$nextTick();
  await w.vm.$nextTick();
  return w;
}

const HINT_RE = (key) => new RegExp(key); // the keys already carry their colon

describe('StudioDashboard — the info-icon vocabulary (#2257 wave 1)', () => {
  it('the Expert-mode filter row carries its tips (subject-area filter + search)', async () => {
    const store = buildStore();
    store.state.okf.ui.expertMode = true; // the row renders only in Expert mode
    repoOkfService.list.mockResolvedValue(REPOS);
    await store.dispatch('okf/fetchRepos', { stage: 'all' });
    const w = mount(StudioDashboard, {
      global: {
        plugins: [store],
        stubs: {
          teleport: true,
          // the real DsInfoTip hides its bubble until hover — stub it so the
          // tip copy is assertable as rendered text
          DsInfoTip: {
            props: ['text', 'label'],
            template: '<span class="ds-infotip"><span class="ds-infotip__text">{{ text }}</span></span>'
          }
        }
      }
    });
    await new Promise((r) => setTimeout(r, 0));
    await w.vm.$nextTick();
    await w.vm.$nextTick();
    const row = w.find('.s');
    expect(row.exists()).toBe(true);
    expect(row.findAll('.ds-infotip').length).toBe(2);
    expect(w.text()).toContain('curated Knowledge Hierarchy');
  });

  it('every lane header carries its tip, and the page title carries one', async () => {
    const w = await mountDashboard();
    const laneHeaders = w.findAll('.okf-dashboard__lane-header');
    expect(laneHeaders.length).toBe(5);
    for (const h of laneHeaders) {
      expect(h.find('.ds-infotip').exists()).toBe(true);
    }
    expect(w.find('.okf-dashboard__bar .ds-infotip').exists()).toBe(true);
  });

  it('the card action rows carry their tips (lifecycle + Testing Lab + Versions + Export)', async () => {
    const w = await mountDashboard();
    const rows = w.findAll('.okf-dashboard__card-actions');
    for (const row of rows) {
      // lifecycle tip + Versions + Export on every row; the Testing Lab tip
      // only where the Testing Lab BUTTON renders (publish rows) — a tip
      // never outlives its control (David, 2026-12-03)
      const isPublish = (row.attributes('aria-label') || '').includes('Ingesty');
      expect(row.findAll('.ds-infotip').length).toBeGreaterThanOrEqual(isPublish ? 4 : 3);
    }
  });

  it('every locale carries the tip keys (tipTitle, six action tips, five laneTips)', () => {
    const dir = path.join(__dirname, '../../../i18n/locales');
    const locales = fs.readdirSync(dir).filter((f) => /^[a-z]{2,3}\.js$/.test(f));
    expect(locales.length).toBeGreaterThanOrEqual(14);
    const keys = [
      'tipTitle:',
      'tipLifecycle:',
      'tipTestingLab:',
      'tipVersions:',
      'tipExport:',
      'tipUnpublish:',
      'tipReingest:',
      'laneTip:'
    ];
    for (const f of locales) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const k of keys) {
        expect({ locale: f, key: k, present: HINT_RE(k).test(src) }).toEqual({
          locale: f,
          key: k,
          present: true
        });
      }
      for (const lane of ['draft:', 'in_review:', 'published:', 'ingested:', 'retracted:']) {
        expect({ locale: f, lane, present: src.includes(lane) }).toEqual({
          locale: f,
          lane,
          present: true
        });
      }
    }
  });
});

describe('the per-row Testing Lab tip hides with its button (David, 2026-12-03)', () => {
  it('a draft row carries no Testing Lab tip; the publish row does', async () => {
    const store = buildStore();
    store.state.okf.ui.expertMode = true;
    repoOkfService.list.mockResolvedValue(REPOS);
    await store.dispatch('okf/fetchRepos', { stage: 'all' });
    const w = mount(StudioDashboard, {
      global: {
        plugins: [store],
        stubs: {
          teleport: true,
          DsInfoTip: { props: ['text'], template: '<span class="ds-infotip"><span>{{ text }}</span></span>' }
        }
      }
    });
    await new Promise((r) => setTimeout(r, 0));
    await w.vm.$nextTick();
    await w.vm.$nextTick();
    const rows = w.findAll('.okf-dashboard__card-actions');
    expect(rows.length).toBe(REPOS.length);
    for (const row of rows) {
      // the repo NAME lives in the row's aria-label, not its text
      const isPublish = (row.attributes('aria-label') || '').includes('Ingesty');
      expect(row.text().includes('run it before hand-off')).toBe(isPublish);
    }
    await w.unmount();
  });
});
