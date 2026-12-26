'use strict';

/**
 * #3177 — the Studio dashboard's lifecycle chips must render through the
 * Design System DsPill primitive and expose their full label as a `title`.
 *
 * The source-text gate beside this file pins the CSS contract; this suite
 * pins the rendered component. A missing DsPill registration leaves an
 * unknown `<dspill>` element with no `ds-pill` class, which the source gate
 * alone cannot see.
 */

const { mount, enableAutoUnmount } = require('@vue/test-utils');
enableAutoUnmount(afterEach);

jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  default: {
    list: jest.fn().mockResolvedValue([]),
    listConditional: jest.fn().mockResolvedValue({ notModified: true, items: [], validator: 'W/"v1"' }),
    get: jest.fn().mockResolvedValue(null),
    lifecycle: jest.fn().mockResolvedValue({ ok: true }),
    deleteRepo: jest.fn().mockResolvedValue({ status: 'deleted' }),
    listVersions: jest.fn().mockResolvedValue([]),
    getRepoLogs: jest.fn().mockResolvedValue([]),
    create: jest.fn(),
    importConcepts: jest.fn(),
    mintVersion: jest.fn(),
    update: jest.fn().mockResolvedValue({ ok: true })
  }
}));

jest.mock('@/services/okfRepoOps', () =>
  require('@/__tests__/mocks/okfRepoOps').mockOkfRepoOps({
    exportRepoZip: jest.fn(),
    lifecycle: jest.fn().mockResolvedValue({ ok: true }),
    deleteRepo: jest.fn().mockResolvedValue({ ok: true }),
    listVersions: jest.fn().mockResolvedValue([]),
    loadSubjectAreaOptions: jest.fn().mockResolvedValue([])
  })
);

jest.mock('@/services/documentFileService', () => ({
  __esModule: true,
  default: { downloadFile: jest.fn() }
}));

const repoOkfService = require('@/services/repoOkfService').default;
const Vuex = require('vuex');
const okfModule = require('@/store/modules/okf').default;
const StudioDashboard = require('@/components/okf/StudioDashboard.vue').default;

const REPOS = [
  {
    repo_id: 're-draining',
    name: 'Re-draining repo',
    lifecycle_state: 'publish',
    version: 1,
    ingested_at: '2026-12-01T00:00:00Z',
    concept_count: 1,
    rag_ingestion: { status: 'draining' }
  },
  {
    repo_id: 'ingest-failed',
    name: 'Failed repo',
    lifecycle_state: 'publish',
    version: 1,
    ingested_at: '2026-12-01T00:00:00Z',
    concept_count: 1,
    rag_ingestion: { status: 'failed' }
  },
  {
    repo_id: 'queued',
    name: 'Queued repo',
    lifecycle_state: 'publish',
    version: 1,
    ingested_at: '2026-12-01T00:00:00Z',
    concept_count: 1,
    rag_ingestion: { status: 'draining', queue: { armed_repos: 2, parsed: 5 } }
  }
];

function buildStore() {
  return new Vuex.Store({
    modules: {
      okf: { ...okfModule, state: () => JSON.parse(JSON.stringify(okfModule.state())) }
    }
  });
}

async function mountDashboard() {
  const store = buildStore();
  repoOkfService.list.mockResolvedValue(REPOS);
  await store.dispatch('okf/fetchRepos', { stage: 'all' });
  const wrapper = mount(StudioDashboard, {
    global: { plugins: [store], stubs: { teleport: true } }
  });
  await new Promise((r) => setTimeout(r, 0));
  await wrapper.vm.$nextTick();
  await wrapper.vm.$nextTick();
  return wrapper;
}

describe('Studio dashboard lifecycle chips render through DsPill (#3177)', () => {
  it('each lifecycle chip is a ds-pill span with its title equal to its label', async () => {
    const w = await mountDashboard();
    const card = (id) => w.find(`[data-test-id="okf-studio-card-${id}"]`);

    const redraining = card('re-draining').find('.okf-dashboard__redrain');
    expect(redraining.exists()).toBe(true);
    expect(redraining.element.tagName).toBe('SPAN');
    expect(redraining.classes()).toContain('ds-pill');
    expect(redraining.classes()).toContain('ds-pill--info');
    expect(redraining.text()).toBe('Re-draining…');
    expect(redraining.attributes('title')).toBe(redraining.text());

    const failed = card('ingest-failed').find('.okf-dashboard__redrain');
    expect(failed.exists()).toBe(true);
    expect(failed.element.tagName).toBe('SPAN');
    expect(failed.classes()).toContain('ds-pill');
    expect(failed.classes()).toContain('ds-pill--danger');
    expect(failed.text()).toBe('Ingest failed');
    expect(failed.attributes('title')).toBe(failed.text());

    const queued = card('queued').findAll('.okf-dashboard__redrain');
    expect(queued.length).toBe(2);
    for (const chip of queued) {
      expect(chip.element.tagName).toBe('SPAN');
      expect(chip.classes()).toContain('ds-pill');
      expect(chip.classes()).toContain('ds-pill--info');
      expect(chip.attributes('title')).toBe(chip.text());
    }
    expect(queued.map((chip) => chip.text())).toEqual(['Re-draining…', '5 queued · 2 repo(s) ingesting']);
  });
});
