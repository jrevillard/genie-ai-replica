'use strict';

/**
 * Story #978 lifecycle UI (David, 2026-08-28) — the dashboard's five lanes +
 * per-card lifecycle actions, the editor shell's lifecycle strip, and the
 * Versions dialog. The machine's CONTEXTUAL action per state is asserted for
 * every state, plus the delete-hidden-while-serving rule.
 */

const { mount, enableAutoUnmount } = require('@vue/test-utils');
// Unmount every wrapper after each test — BuildProgressCard's 5s refresh
// interval otherwise leaks across tests and consumes the next test's
// mockResolvedValueOnce queue (flaky cross-test data bleed).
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

const mockOpsLifecycle = jest.fn().mockResolvedValue({ ok: true });
const mockOpsVersions = jest
  .fn()
  .mockResolvedValue([{ bundle_version: 1, okf_tag: 'okf:v1', trigger: 'publish', concept_count: 2 }]);

jest.mock('@/services/okfRepoOps', () =>
  require('@/__tests__/mocks/okfRepoOps').mockOkfRepoOps({
    exportRepoZip: jest.fn().mockResolvedValue('demo-v1.zip'),
    lifecycle: mockOpsLifecycle,
    deleteRepo: jest.fn().mockResolvedValue({ status: 'deleted' }),
    listVersions: mockOpsVersions,
    // Subject Areas load from the Knowledge Hierarchy — canned for the
    // dashboard mount (no network in jsdom).
    loadSubjectAreaOptions: jest.fn().mockResolvedValue([{ value: 'Water Supply', label: 'Water Supply' }])
  })
);

// The dialog-opening paths reach three network-capable services the suite
// does not mock otherwise (bisection, #2718: the service hierarchy read from
// the RepoEditor grid, the concept reads behind the editor panes, and the
// frontmatter reads behind the store's dynamic import — together they were
// ~15 real localhost XHR attempts per run, each logged by jsdom as an
// AggregateError, and a machine listening on the target port would have
// ANSWERED them). Mocked default: the mounted flows render their empty
// states and nothing leaves the process.
jest.mock('@/services/serviceTreeService', () =>
  require('@/__tests__/mocks/proxyDefaultService').proxyDefaultService()
);
jest.mock('@/services/conceptService', () => require('@/__tests__/mocks/proxyDefaultService').proxyDefaultService());
jest.mock('@/services/frontmatterService', () =>
  require('@/__tests__/mocks/proxyDefaultService').proxyDefaultService()
);

const okfRepoOps = require('@/services/okfRepoOps').default;
const repoOkfService = require('@/services/repoOkfService').default;

/** REAL Vuex store with the okf module — mapGetters needs it (a plain-object
 * mock leaves this.$store.getters undefined inside mapped getters). */
function buildStore() {
  const Vuex = require('vuex');
  const okfModule = require('@/store/modules/okf').default;
  return new Vuex.Store({
    modules: {
      okf: { ...okfModule, state: () => JSON.parse(JSON.stringify(okfModule.state())) }
    }
  });
}

function flush() {
  return new Promise((r) => setTimeout(r, 0));
}

// The bundle download runs through the authenticated client (a browser
// navigation to the protected route carries no Authorization header and
// answers 401) — the service is mocked here so the test asserts the CALL,
// not the network.
const mockDownloadFile = jest.fn();
jest.mock('@/services/documentFileService', () => ({
  __esModule: true,
  default: { downloadFile: (...args) => mockDownloadFile(...args) }
}));

const { eventBus } = require('@/eventBus');

async function seedRepos(store, repos) {
  repoOkfService.list.mockResolvedValueOnce(repos);
  await store.dispatch('okf/fetchRepos', { stage: 'all' });
}

const OkfStudioDashboard = require('@/components/okf/StudioDashboard.vue').default;
const OkfRepoEditorShell = require('@/components/okf/editor/RepoEditorShell.vue').default;
const OkfVersionsDialog = require('@/components/okf/editor/VersionsDialog.vue').default;
const OkfRepoEditor = require('@/components/okf/editor/RepoEditor.vue').default;
const OkfLogsDialog = require('@/components/okf/editor/LogsDialog.vue').default;
const OkfRenameRepoDialog = require('@/components/okf/editor/RenameRepoDialog.vue').default;
const OkfBuildProgressCard = require('@/components/okf/editor/BuildProgressCard.vue').default;

const STUBS = { teleport: true };

describe('OkfStudioDashboard — five lifecycle lanes', () => {
  const REPOS = [
    { repo_id: 'd1', name: 'Drafty', lifecycle_state: 'draft', concept_count: 1 },
    { repo_id: 'rv', name: 'Reviewing', lifecycle_state: 'review', concept_count: 1 },
    { repo_id: 'pb', name: 'Pubby', lifecycle_state: 'publish', version: 2, concept_count: 4 },
    {
      repo_id: 'in',
      name: 'Ingesty',
      lifecycle_state: 'publish',
      version: 2,
      ingested_at: '2026-08-28T10:00:00Z',
      concept_count: 4
    },
    { repo_id: 'rt', name: 'Pully', lifecycle_state: 'retracted', version: 1, concept_count: 2 }
  ];

  // 20s: mounting the whole five-lane dashboard is heavy, and the 104-file
  // suite runs it in parallel with the other component suites — it blew
  // jest's 5s default on the CI runner (2026-10-21, pipeline 14045). A load
  // artefact, not a behaviour change.
  it('renders all five lanes with their repos in the right one', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, {
      global: { mocks: { $store: store }, stubs: STUBS }
    });
    await seedRepos(store, REPOS);
    await flush();
    const headers = wrapper.findAll('.okf-dashboard__lane-header h4').map((h) => h.text());
    expect(headers).toEqual(['Import', 'In review', 'Published', 'Ingested', 'Retracted']);
    const text = wrapper.text();
    expect(text).toContain('Drafty');
    expect(text).toContain('Ingesty');
    expect(text).toContain('Pully');
    expect(text).toContain('Ingested v2');
    expect(text).toContain('Published v2');
    expect(text).toContain('Retracted');
  }, 20000);

  it('offers the machine contextual action per state', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, {
      global: { mocks: { $store: store }, stubs: STUBS }
    });
    await seedRepos(store, REPOS);
    await flush();
    const labels = wrapper.findAll('.okf-dashboard__card-actions button').map((b) => b.text());
    expect(labels).toContain('Submit for review');
    expect(labels).toContain('Approve');
    expect(labels).toContain('Ingest');
    expect(labels).toContain('Retract');
  });

  it('hides Delete while an ingested version is serving, shows it otherwise', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, {
      global: { mocks: { $store: store }, stubs: STUBS }
    });
    await seedRepos(store, REPOS);
    await flush();
    const cards = wrapper.findAll('.okf-dashboard__card-wrap');
    const serving = cards.find((c) => c.text().includes('Ingesty'));
    const draft = cards.find((c) => c.text().includes('Drafty'));
    expect(serving.findAll('button').some((b) => b.text() === 'Delete')).toBe(false);
    expect(draft.findAll('button').some((b) => b.text() === 'Delete')).toBe(true);
  });

  it('dispatches the contextual lifecycle action (ingest on a published repo)', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, { global: { mocks: { $store: store }, stubs: STUBS } });
    await seedRepos(store, REPOS);
    await flush();
    const pubby = wrapper.findAll('.okf-dashboard__card-wrap').find((c) => c.text().includes('Pubby'));
    const ingestBtn = pubby.findAll('button').find((b) => b.text() === 'Ingest');
    await ingestBtn.trigger('click');
    expect(mockOpsLifecycle).toHaveBeenCalledWith('pb', 'ingest', {});
  });

  // Round 18, #80473: the bulk-publish busy guard, exercised with a
  // PENDING promise — the pre-fix code re-entered on the second click and
  // ran a second interleaved publish loop against the same repos.
  it('bulk publish is single-flight: a second click while running is a no-op', async () => {
    const store = buildStore();
    const realDispatch = store.dispatch.bind(store);
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    let transitions = 0;
    store.dispatch = jest.fn((type, payload) => {
      if (type === 'okf/lifecycleTransition') {
        transitions += 1;
        return gate.then(() => ({ ok: true }));
      }
      return realDispatch(type, payload);
    });
    const wrapper = mount(OkfStudioDashboard, { global: { mocks: { $store: store }, stubs: STUBS } });
    await seedRepos(store, REPOS);
    await flush();
    wrapper.vm.selectedIds = ['pb'];
    wrapper.vm.runBulkPublish();
    expect(wrapper.vm.bulkBusy).toBe(true);
    wrapper.vm.runBulkPublish(); // the double-click the guard must absorb
    await flush();
    await flush();
    expect(transitions).toBe(1); // one loop, not two
    release();
    await flush();
    await flush();
    expect(wrapper.vm.bulkBusy).toBe(false);
    expect(wrapper.vm.bulkResults).toHaveLength(1);
  }, 20000);

  // #1043 (David, 2026-10-06): an Ingested repo MUST be retracted before
  // unpublish — unpublishing while ingested would orphan live RAG chunks.
  // The Unpublish button is HIDDEN (not greyed) on the Ingested card;
  // the contextual 'Retract' button on the same card is the path forward.
  // Published-not-yet-ingested repos retain Unpublish; Drafts and Retracted
  // do not (Draft has no Unpublish action; Retracted's path is "Submit for
  // review", not "Unpublish").
  it('offers Unpublish on Published (not-yet-ingested); HIDES it on Ingested, Draft, Retracted', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, {
      global: { mocks: { $store: store }, stubs: STUBS }
    });
    await seedRepos(store, REPOS);
    await flush();
    const cards = wrapper.findAll('.okf-dashboard__card-wrap');
    const pubby = cards.find((c) => c.text().includes('Pubby'));
    const ingesty = cards.find((c) => c.text().includes('Ingesty'));
    const drafty = cards.find((c) => c.text().includes('Drafty'));
    const retracted = cards.find((c) => c.text().includes('Pully'));
    expect(pubby.findAll('button').some((b) => b.text() === 'Unpublish')).toBe(true);
    // #1043: published-but-not-yet-ingested is fine to unpublish; once
    // ingested, the Unpublish button is hidden until the repo retracts.
    expect(ingesty.findAll('button').some((b) => b.text() === 'Unpublish')).toBe(false);
    expect(drafty.findAll('button').some((b) => b.text() === 'Unpublish')).toBe(false);
    expect(retracted.findAll('button').some((b) => b.text() === 'Unpublish')).toBe(false);
  });

  it('shows the cross-repo queue chip while draining with multiple armed repos (spec #1020 §5.7)', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, {
      global: { mocks: { $store: store }, stubs: STUBS }
    });
    await seedRepos(store, [
      {
        repo_id: 'q1',
        name: 'Queued',
        lifecycle_state: 'publish',
        version: 1,
        concept_count: 997,
        rag_ingestion: {
          status: 'draining',
          concepts_done: 5,
          concepts_total: 997,
          queue: { parsed: 992, in_flight: 6, armed_repos: 2 }
        }
      },
      {
        repo_id: 'q2',
        name: 'Solo',
        lifecycle_state: 'publish',
        version: 1,
        concept_count: 9,
        rag_ingestion: {
          status: 'draining',
          concepts_done: 1,
          concepts_total: 9,
          queue: { parsed: 8, in_flight: 0, armed_repos: 1 }
        }
      }
    ]);
    await flush();
    const cards = wrapper.findAll('.okf-dashboard__card-wrap');
    const queued = cards.find((c) => c.text().includes('Queued'));
    const solo = cards.find((c) => c.text().includes('Solo'));
    // Multi-repo drain: the chip renders with the repo's own backlog + the
    // armed-repo count — the visibility whose absence hid the starvation.
    expect(queued.text()).toContain('992 queued · 2 repo(s) ingesting');
    // Single-repo drain: the chip would be noise — hidden.
    expect(solo.text()).not.toContain('repo(s) ingesting');
  });

  // The card gate (dashboard-card-wrap.test.js) reads a chip through the
  // names its element carries: its tag, the marker class, DsPill's two
  // classes and its `data-state`. DsPill owns the chip's cap and its
  // ellipsizing label, and only the rendered element shows them: a template
  // can use <DsPill> without registering it, and the chip then has neither.
  it('the lifecycle chips render through DsPill', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, {
      global: { mocks: { $store: store }, stubs: STUBS }
    });
    await seedRepos(store, [
      {
        repo_id: 'rd',
        name: 'Redraining',
        lifecycle_state: 'publish',
        version: 1,
        concept_count: 1,
        rag_ingestion: { status: 'draining' }
      },
      {
        repo_id: 'fl',
        name: 'Failed',
        lifecycle_state: 'publish',
        version: 1,
        concept_count: 1,
        rag_ingestion: { status: 'failed' }
      }
    ]);
    await flush();
    const cards = wrapper.findAll('.okf-dashboard__card-wrap');
    const chipOf = (name) => cards.find((c) => c.text().includes(name)).find('.okf-dashboard__redrain');
    const redraining = chipOf('Redraining');
    // the gate reads the chip and its label by their tag
    expect(redraining.element.tagName).toBe('SPAN');
    expect(redraining.classes()).toContain('ds-pill');
    expect(redraining.classes()).toContain('ds-pill--info');
    expect(redraining.attributes('data-state')).toBe('info');
    const label = redraining.find('.ds-pill__label');
    expect(label.element.tagName).toBe('SPAN');
    expect(label.text()).toBe('Re-draining…');
    const failed = chipOf('Failed');
    expect(failed.classes()).toContain('ds-pill--danger');
    expect(failed.find('.ds-pill__label').text()).toBe('Ingest failed');
  });

  it('Unpublish opens the confirm dialog; confirm dispatches lifecycle unpublish and closes', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, { global: { mocks: { $store: store }, stubs: STUBS } });
    await seedRepos(store, REPOS);
    await flush();
    // #1043: Unpublish no longer renders on an Ingested card. Use the
    // Published-not-ingested card (Pubby) for the click-happy path.
    const pubby = wrapper.findAll('.okf-dashboard__card-wrap').find((c) => c.text().includes('Pubby'));
    await pubby
      .findAll('button')
      .find((b) => b.text() === 'Unpublish')
      .trigger('click');
    await flush();
    // Confirm via the dialog's action event — immune to DsButton class shapes.
    const dialogs = wrapper.findAllComponents({ name: 'DsDialog' });
    const unpublishDialog = dialogs.find((d) => d.props('visible') === true);
    expect(unpublishDialog).toBeTruthy();
    unpublishDialog.vm.$emit('action', 'confirm');
    await flush();
    expect(mockOpsLifecycle).toHaveBeenCalledWith('pb', 'unpublish', {});
  });

  it('Unpublish cancel closes the dialog WITHOUT dispatching', async () => {
    mockOpsLifecycle.mockClear(); // prior tests dispatched unpublish — start clean
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, { global: { mocks: { $store: store }, stubs: STUBS } });
    await seedRepos(store, REPOS);
    await flush();
    // #1043: same — use the Pubby (Published-not-ingested) card.
    const pubby = wrapper.findAll('.okf-dashboard__card-wrap').find((c) => c.text().includes('Pubby'));
    await pubby
      .findAll('button')
      .find((b) => b.text() === 'Unpublish')
      .trigger('click');
    await flush();
    expect(wrapper.vm.unpublishAsk).toMatchObject({ repo_id: 'pb' });
    // Cancel via the emitted action event (the dialog footer Cancel button).
    const dialogs = wrapper.findAllComponents({ name: 'DsDialog' });
    const unpublishDialog = dialogs.find((d) => d.props('visible') === true);
    unpublishDialog.vm.$emit('action', 'cancel');
    await flush();
    expect(wrapper.vm.unpublishAsk).toBeNull();
    expect(mockOpsLifecycle).not.toHaveBeenCalledWith('in', 'unpublish', {});
  });

  it('export calls the shared library', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, {
      global: { mocks: { $store: store }, stubs: STUBS }
    });
    await seedRepos(store, REPOS);
    await flush();
    const draft = wrapper.findAll('.okf-dashboard__card-wrap').find((c) => c.text().includes('Drafty'));
    const exportBtn = draft.findAll('button').find((b) => b.text() === 'Export');
    await exportBtn.trigger('click');
    expect(okfRepoOps.exportRepoZip).toHaveBeenCalled();
  });

  it('opens the Versions dialog from a card', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, {
      global: { mocks: { $store: store }, stubs: STUBS }
    });
    await seedRepos(store, REPOS);
    await flush();
    const draft = wrapper.findAll('.okf-dashboard__card-wrap').find((c) => c.text().includes('Drafty'));
    await draft
      .findAll('button')
      .find((b) => b.text() === 'Versions')
      .trigger('click');
    expect(wrapper.findComponent(OkfVersionsDialog).props('visible')).toBe(true);
  });

  it('offers Logs between Versions and Export on EVERY card and opens the dialog for that repo (David, 2026-08-31)', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, {
      global: { mocks: { $store: store }, stubs: STUBS }
    });
    await seedRepos(store, REPOS);
    await flush();
    const cards = wrapper.findAll('.okf-dashboard__card-wrap');
    expect(cards.length).toBe(REPOS.length);
    for (const card of cards) {
      const buttons = card.findAll('button').map((b) => b.text());
      expect(buttons).toContain('Logs');
      // BETWEEN Versions and Export (the audit-log directive order)
      expect(buttons.indexOf('Logs')).toBeGreaterThan(buttons.indexOf('Versions'));
      expect(buttons.indexOf('Logs')).toBeLessThan(buttons.indexOf('Export'));
    }
    const drafty = cards.find((c) => c.text().includes('Drafty'));
    await drafty
      .findAll('button')
      .find((b) => b.text() === 'Logs')
      .trigger('click');
    const dialog = wrapper.findComponent(OkfLogsDialog);
    expect(dialog.props('visible')).toBe(true);
    expect(dialog.props('repo')).toMatchObject({ repo_id: 'd1' });
  });

  it('offers Rename between Export and Delete on NON-serving cards only (hidden while serving)', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, {
      global: { mocks: { $store: store }, stubs: STUBS }
    });
    await seedRepos(store, REPOS);
    await flush();
    const cards = wrapper.findAll('.okf-dashboard__card-wrap');
    const serving = cards.find((c) => c.text().includes('Ingesty'));
    const draft = cards.find((c) => c.text().includes('Drafty'));
    expect(serving.findAll('button').some((b) => b.text() === 'Rename')).toBe(false);
    expect(draft.findAll('button').some((b) => b.text() === 'Rename')).toBe(true);
    // order: ... Export · Rename · Delete
    const buttons = draft.findAll('button').map((b) => b.text());
    expect(buttons.indexOf('Rename')).toBeGreaterThan(buttons.indexOf('Export'));
    expect(buttons.indexOf('Rename')).toBeLessThan(buttons.indexOf('Delete'));
  });

  it('Rename opens the dialog prefilled; saving calls update and refreshes', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, {
      global: { mocks: { $store: store }, stubs: STUBS }
    });
    await seedRepos(store, REPOS);
    await flush();
    const draft = wrapper.findAll('.okf-dashboard__card-wrap').find((c) => c.text().includes('Drafty'));
    await draft
      .findAll('button')
      .find((b) => b.text() === 'Rename')
      .trigger('click');
    const dialog = wrapper.findComponent(OkfRenameRepoDialog);
    expect(dialog.props('visible')).toBe(true);
    expect(dialog.props('repo')).toMatchObject({ repo_id: 'd1', name: 'Drafty' });
    await dialog.setData({ name: 'Drafty Renamed' });
    await (
      dialog.find('button').exists()
        ? dialog.findAll('button').find((b) => b.text() === 'Rename')
        : { trigger: () => {} }
    ).trigger('click');
    await flush();
    expect(repoOkfService.update).toHaveBeenCalledWith('d1', { name: 'Drafty Renamed' });
    expect(dialog.props('visible')).toBe(false);
  });
});

describe('BUILDING GATE (David, 2026-09-02) — building repos stay In progress', () => {
  // lifecycle_state says 'review'/'approve' — the BUILDING state must override
  // the lane, the action button AND the card's health ring.
  const BUILDING = {
    repo_id: 'b1',
    name: 'Builder',
    lifecycle_state: 'review',
    concept_count: 3,
    conversion: { status: 'splitting', stage: 'splitting', pages_done: 12, batches_done: 2 }
  };
  const INDEXING = {
    repo_id: 'b2',
    name: 'Indexer',
    lifecycle_state: 'approve',
    concept_count: 41,
    indexing_pending: 41
  };
  const DONE = {
    repo_id: 'ok1',
    name: 'DoneRepo',
    lifecycle_state: 'review',
    conversion: { status: 'done' },
    concept_count: 5
  };

  it('laneFor follows LIFECYCLE TRUTH — building never overrides it (P0-UI, 2026-09-08)', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, { global: { mocks: { $store: store }, stubs: STUBS } });
    const DRAFT_BUILDING = {
      repo_id: 'db1',
      name: 'DraftBuilder',
      lifecycle_state: 'draft',
      concept_count: 2,
      conversion: { status: 'splitting', stage: 'splitting' }
    };
    await seedRepos(store, [BUILDING, INDEXING, DONE, DRAFT_BUILDING]);
    await flush();
    const lanes = wrapper.findAll('.okf-dashboard__lane');
    // review/approve states sit in In review EVEN IF a conversion/drain flag
    // is stale — the old building pinning threw serving repos into Import.
    const inReview = lanes[1].text();
    expect(inReview).toContain('Builder');
    expect(inReview).toContain('DoneRepo');
    expect(inReview).toContain('Indexer');
    // a DRAFT repo with an active conversion is genuinely importing → Import
    const inProgress = lanes[0].text();
    expect(inProgress).toContain('DraftBuilder');
    const importCards = lanes[0].findAll('.okf-dashboard__card-wrap');
    expect(importCards.length).toBe(1); // only the draft builder, not the review-state one
  });

  it('building cards show the spinner + disabled Building… chip, no lifecycle action', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, { global: { mocks: { $store: store }, stubs: STUBS } });
    await seedRepos(store, [BUILDING]);
    await flush();
    const card = wrapper.findAll('.okf-dashboard__card-wrap').find((c) => c.text().includes('Builder'));
    expect(card.findComponent({ name: 'DsSpinner' }).exists()).toBe(true);
    const chip = card.findAll('button').find((b) => b.text() === 'Building…');
    expect(chip).toBeTruthy();
    expect(chip.attributes('disabled')).toBeDefined();
    expect(card.findAll('button').some((b) => b.text() === 'Approve')).toBe(false);
  });

  it('a done conversion + zero indexing_pending does NOT build-block (the contextual action returns)', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, { global: { mocks: { $store: store }, stubs: STUBS } });
    await seedRepos(store, [DONE]);
    await flush();
    const card = wrapper.findAll('.okf-dashboard__card-wrap').find((c) => c.text().includes('DoneRepo'));
    expect(card.findAll('button').some((b) => b.text() === 'Approve')).toBe(true);
    expect(card.findAll('button').some((b) => b.text() === 'Building…')).toBe(false);
  });

  it('editor shell: lifecycle button shows Building…, disabled, click is a no-op', async () => {
    const store = buildStore();
    await seedRepos(store, [
      {
        repo_id: 'sh1',
        name: 'ShellBuild',
        lifecycle_state: 'review',
        conversion: { status: 'downloading' }
      }
    ]);
    await flush();
    const wrapper = mount(OkfRepoEditorShell, {
      global: { mocks: { $store: store }, stubs: STUBS },
      props: { repoId: 'sh1' }
    });
    const btn = wrapper.findAll('button').find((b) => b.text() === 'Building…');
    expect(btn).toBeTruthy();
    expect(btn.attributes('disabled')).toBeDefined();
    await btn.trigger('click');
    await flush();
    expect(mockOpsLifecycle).not.toHaveBeenCalledWith('sh1', 'approve', {});
  });

  it('hovering a building card opens the live progress metrics card (David, 2026-09-03)', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, { global: { mocks: { $store: store }, stubs: STUBS } });
    await seedRepos(store, [BUILDING]);
    await flush();
    repoOkfService.get.mockResolvedValueOnce({
      repo_id: 'b1',
      name: 'Builder',
      concept_count: 40,
      conversion: { status: 'adding', stage: 'adding', pages_done: 12, batches_done: 3, bytes_total: 2048 }
    });
    const card = wrapper.findAll('.okf-dashboard__card-wrap').find((c) => c.text().includes('Builder'));
    await card.find('.okf-dashboard__card').trigger('mouseenter');
    await flush();
    const pop = wrapper.findComponent(OkfBuildProgressCard);
    expect(pop.exists()).toBe(true);
    await flush(); // the component's own fetch resolves into `fresh`
    const text = wrapper.text();
    // IMPORT phase: conversion metrics only — no RAG "concepts indexed" metric
    expect(text).not.toContain('concepts indexed');
    expect(text).toContain('Adding');
    expect(text).toContain('12'); // pages processed
    expect(text).toContain('3'); // batches stored
    expect(text).toContain('2.0 KB'); // fmtBytes(bytes_total)
    expect(text).toContain('stays in Import');
  });

  it('an approved repo with an active RAG drain shows index progress (import/RAG boundary)', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, { global: { mocks: { $store: store }, stubs: STUBS } });
    await seedRepos(store, [
      {
        repo_id: 'rag1',
        name: 'Draining',
        lifecycle_state: 'approve',
        concept_count: 40,
        rag_drain_active: true,
        rag_ingestion: { status: 'draining', concepts_total: 40, concepts_done: 30 }
      }
    ]);
    await flush();
    repoOkfService.get.mockResolvedValueOnce({
      repo_id: 'rag1',
      name: 'Draining',
      lifecycle_state: 'approve',
      concept_count: 40,
      rag_drain_active: true,
      rag_ingestion: { status: 'draining', concepts_total: 40, concepts_done: 30 }
    });
    const card = wrapper.findAll('.okf-dashboard__card-wrap').find((c) => c.text().includes('Draining'));
    await card.find('.okf-dashboard__card').trigger('mouseenter');
    await flush();
    await flush();
    const text = wrapper.text();
    expect(text).toContain('30 / 40');
    expect(text).toContain('75%');
    expect(text).toContain('concepts indexed');
    expect(text).toContain('RAG index is building');
  });

  it('the drain popup shows the DRAIN start, never the frozen import start (David 222h, 2026-09-08)', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, { global: { mocks: { $store: store }, stubs: STUBS } });
    const doc = {
      repo_id: 'old-start',
      name: 'OldStart',
      lifecycle_state: 'publish',
      concept_count: 5,
      conversion: { status: 'done', started_at: new Date(Date.now() - 9 * 24 * 3600 * 1000).toISOString() },
      rag_drain_active: true,
      rag_ingestion: {
        status: 'draining',
        concepts_total: 5,
        concepts_done: 0,
        requested_at: new Date(Date.now() - 2 * 60000).toISOString()
      }
    };
    await seedRepos(store, [doc]);
    await flush();
    repoOkfService.get.mockResolvedValueOnce(doc);
    const card = wrapper.findAll('.okf-dashboard__card-wrap').find((c) => c.text().includes('OldStart'));
    await card.find('.okf-dashboard__card').trigger('mouseenter');
    await flush();
    await flush();
    const text = wrapper.text();
    expect(text).toContain('Started 2 min ago');
    expect(text).not.toContain('216 h');
  });

  it('EVERY card sprouts the status popup — badges at all stages (David, 2026-09-12)', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, { global: { mocks: { $store: store }, stubs: STUBS } });
    const done = {
      ...DONE,
      classification: 'heuristics',
      lifecycle_state: 'publish',
      domain: 'Education',
      concept_count: 7,
      version: 3
    };
    await seedRepos(store, [done]);
    await flush();
    repoOkfService.get.mockResolvedValueOnce({ ...done });
    const card = wrapper.findAll('.okf-dashboard__card-wrap').find((c) => c.text().includes('DoneRepo'));
    await card.find('.okf-dashboard__card').trigger('mouseenter');
    await flush();
    await flush();
    // The popup exists for a NON-building card now…
    const pop = wrapper.findComponent(OkfBuildProgressCard);
    expect(pop.exists()).toBe(true);
    // …and wears BOTH badges: classification + lifecycle stage.
    const text = wrapper.text();
    expect(text).toContain('heuristics');
    expect(text).toContain('Repository status');
    expect(text).toContain('Education');
    expect(text).toContain('7');
  });

  it('a published repo mid-ingest shows Ingesting… + the drain popup (David, 2026-09-04)', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, { global: { mocks: { $store: store }, stubs: STUBS } });
    const draining = {
      repo_id: 'dr1',
      name: 'Draining',
      lifecycle_state: 'publish',
      version: 2,
      concept_count: 40,
      rag_drain_active: true,
      rag_ingestion: { status: 'draining', concepts_total: 40, concepts_done: 25 }
    };
    await seedRepos(store, [draining]);
    await flush();
    repoOkfService.get.mockResolvedValueOnce({ ...draining });
    const card = wrapper.findAll('.okf-dashboard__card-wrap').find((c) => c.text().includes('Draining'));
    expect(card.findAll('button').some((b) => b.text() === 'Ingesting…')).toBe(true);
    // P0-UI: publish-state repos NEVER render as Building/Import — the
    // mid-ingest between-state shows Published + the Re-draining chip.
    expect(card.text()).toContain('Published v2');
    expect(card.text()).toContain('Re-draining…');
    expect(card.text()).not.toContain('Building…');
    await card.find('.okf-dashboard__card').trigger('mouseenter');
    await flush();
    await flush();
    const text = wrapper.text();
    expect(text).toContain('Ingestion progress');
    expect(text).toContain('25 / 40');
    expect(text).toContain('concepts indexed');
  });

  it('an Ingested (serving) repo carries the serving-status popup (David, 2026-09-04)', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, { global: { mocks: { $store: store }, stubs: STUBS } });
    const serving = {
      repo_id: 'sv1',
      name: 'Server',
      lifecycle_state: 'publish',
      version: 2,
      ingested_at: '2026-09-04T10:00:00Z',
      ingested_graph_name: 'OKF_server_v2',
      concept_count: 12,
      rag_ingestion: { status: 'completed', concepts_total: 12, concepts_done: 12 }
    };
    await seedRepos(store, [serving]);
    await flush();
    repoOkfService.get.mockResolvedValueOnce({ ...serving });
    const card = wrapper.findAll('.okf-dashboard__card-wrap').find((c) => c.text().includes('Server'));
    await card.find('.okf-dashboard__card').trigger('mouseenter');
    await flush();
    await flush();
    const text = wrapper.text();
    expect(text).toContain('Serving status');
    expect(text).toContain('Serving');
    expect(text).toContain('OKF_server_v2');
    expect(text).toContain('v2');
    expect(text).toContain('12 / 12');
    expect(text).toContain('serving RAG traffic');
  });

  it('leaving the card closes the popup after the grace period', async () => {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, { global: { mocks: { $store: store }, stubs: STUBS } });
    await seedRepos(store, [BUILDING]);
    await flush();
    const card = wrapper.findAll('.okf-dashboard__card-wrap').find((c) => c.text().includes('Builder'));
    await card.find('.okf-dashboard__card').trigger('mouseenter');
    await flush();
    expect(wrapper.findComponent(OkfBuildProgressCard).exists()).toBe(true);
    await card.find('.okf-dashboard__card').trigger('mouseleave');
    await new Promise((r) => setTimeout(r, 350)); // > the 250 ms grace
    expect(wrapper.findComponent(OkfBuildProgressCard).exists()).toBe(false);
  });
});

describe('OkfRepoEditorShell — lifecycle strip', () => {
  it('draft repo: shows Draft + the Submit action; back button emits back', async () => {
    const store = buildStore();
    await seedRepos(store, [{ repo_id: 'r-1', name: 'Repo One', lifecycle_state: 'draft' }]);
    const wrapper = mount(OkfRepoEditorShell, {
      global: { mocks: { $store: store }, stubs: STUBS },
      props: { repoId: 'r-1' }
    });
    expect(wrapper.text()).toContain('Draft');
    const submit = wrapper.findAll('button').find((b) => b.text() === 'Submit for review');
    await submit.trigger('click');
    await flush();
    expect(mockOpsLifecycle).toHaveBeenCalledWith('r-1', 'submit', {});
    await wrapper
      .findAll('button')
      .find((b) => b.text().includes('Studio dashboard'))
      .trigger('click');
    expect(wrapper.emitted('back')).toBeTruthy();
  });

  it('serving repo: Ingested pill + Retract action + no Delete', async () => {
    const store = buildStore();
    await seedRepos(store, [
      {
        repo_id: 'r-2',
        name: 'Served',
        lifecycle_state: 'publish',
        version: 3,
        ingested_at: '2026-08-28T10:00:00Z',
        bundle: { file_id: 'f', file_name: 'served-v3.zip' }
      }
    ]);
    await flush();
    const wrapper = mount(OkfRepoEditorShell, {
      global: { mocks: { $store: store }, stubs: STUBS },
      props: { repoId: 'r-2' }
    });
    expect(wrapper.text()).toContain('Ingested');
    expect(wrapper.text()).toContain('served-v3.zip');
    expect(wrapper.findAll('button').some((b) => b.text() === 'Retract')).toBe(true);
    expect(wrapper.findAll('button').some((b) => b.text() === 'Delete')).toBe(false);
  });

  it('serving repo: READ ONLY pill + serving-graph chip + readOnly wired to the editor', async () => {
    const store = buildStore();
    await seedRepos(store, [
      {
        repo_id: 'r-3',
        name: 'Kenya Government Services',
        lifecycle_state: 'publish',
        version: 2,
        ingested_at: '2026-08-30T10:00:00Z',
        ingested_graph_name: 'OKF_kenya-government-services_v2',
        bundle: { file_id: 'f', file_name: 'kenya-government-services-v2.zip' }
      }
    ]);
    await flush();
    const wrapper = mount(OkfRepoEditorShell, {
      global: { mocks: { $store: store }, stubs: STUBS },
      props: { repoId: 'r-3' }
    });
    expect(wrapper.text()).toContain('READ ONLY');
    expect(wrapper.text()).toContain('OKF_kenya-government-services_v2');
    expect(wrapper.findComponent(OkfRepoEditor).props('readOnly')).toBe(true);
    // #3196 — the Serving pill's info icon rides the suffix slot, beside the
    // ellipsizing label, never inside it (where it would be clipped).
    const servingPill = wrapper.findAll('.ds-pill').find((p) => p.find('.ds-pill__label').text() === 'Serving');
    expect(servingPill).toBeTruthy();
    expect(servingPill.find('.ds-pill__suffix .ds-infotip').exists()).toBe(true);
    expect(servingPill.find('.ds-pill__label .ds-infotip').exists()).toBe(false);
    // the label holds the text alone — a whitespace node before the suffix
    // template would widen it past its visible text
    expect(servingPill.find('.ds-pill__label').element.textContent).toBe('Serving');
  });

  it('non-serving repo: no READ ONLY pill, editor is writable', async () => {
    const store = buildStore();
    await seedRepos(store, [{ repo_id: 'r-4', name: 'Editable', lifecycle_state: 'approve', version: 1 }]);
    await flush();
    const wrapper = mount(OkfRepoEditorShell, {
      global: { mocks: { $store: store }, stubs: STUBS },
      props: { repoId: 'r-4' }
    });
    expect(wrapper.text()).not.toContain('READ ONLY');
    expect(wrapper.findComponent(OkfRepoEditor).props('readOnly')).toBe(false);
  });

  it('Logs opens the activity-log dialog between Versions and Export (David, 2026-08-31)', async () => {
    const repoOkfService = require('@/services/repoOkfService').default;
    repoOkfService.getRepoLogs.mockResolvedValue([
      {
        ts: '2026-08-31T10:00:00Z',
        actor: 'steward-1',
        actor_name: 'Steward One',
        action: 'repo.publish',
        description: 'Published version 1 — bundle "demo-v1.zip" stored in the document repository'
      },
      {
        ts: '2026-08-31T11:00:00Z',
        actor: 'steward-1',
        actor_name: 'Steward One',
        action: 'repo.ingest',
        description: 'Ingested version 1 — graph "OKF_demo_v1" is now serving'
      }
    ]);
    const store = buildStore();
    await seedRepos(store, [{ repo_id: 'r-5', name: 'Logged', lifecycle_state: 'approve', version: 1 }]);
    await flush();
    const wrapper = mount(OkfRepoEditorShell, {
      global: { mocks: { $store: store }, stubs: STUBS },
      props: { repoId: 'r-5' }
    });
    const btns = wrapper.findAll('button').map((b) => b.text());
    const versionsIdx = btns.indexOf('Versions');
    const logsIdx = btns.indexOf('Logs');
    const exportIdx = btns.findIndex((t) => t.includes('Export'));
    expect(logsIdx).toBeGreaterThan(-1);
    expect(logsIdx).toBeGreaterThan(versionsIdx);
    expect(logsIdx).toBeLessThan(exportIdx);
    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Logs')
      .trigger('click');
    await flush();
    const dialog = wrapper.findComponent(OkfLogsDialog);
    expect(dialog.props('visible')).toBe(true);
    expect(repoOkfService.getRepoLogs).toHaveBeenCalledWith('r-5');
    // The rendered rows: user, timestamp, action and the human description.
    const text = wrapper.text();
    expect(text).toContain('Steward One');
    expect(text).toContain('repo.publish');
    expect(text).toContain('Published version 1 — bundle "demo-v1.zip" stored in the document repository');
    expect(text).toContain('Ingested version 1 — graph "OKF_demo_v1" is now serving');
  });
});

describe('OkfVersionsDialog — the versions panel', () => {
  it('lists the ledger and dispatches publish on Create new version', async () => {
    const store = buildStore();
    repoOkfService.listVersions.mockResolvedValue([
      { bundle_version: 1, okf_tag: 'okf:v1', trigger: 'publish', concept_count: 2 }
    ]);
    const wrapper = mount(OkfVersionsDialog, {
      global: { mocks: { $store: store }, stubs: STUBS },
      props: {
        visible: true,
        repo: { repo_id: 'r-1', name: 'Demo', lifecycle_state: 'publish', version: 1 }
      }
    });
    await flush();
    expect(wrapper.text()).toContain('okf:v1');
    const dialog = wrapper.findComponent({ name: 'DsDialog' });
    await dialog.vm.$emit('action', 'publish');
    await flush();
    expect(mockOpsLifecycle).toHaveBeenCalledWith('r-1', 'publish', {});
  });

  it('publish action is DISABLED for a draft repo (approve first)', () => {
    const store = buildStore();
    const wrapper = mount(OkfVersionsDialog, {
      global: { mocks: { $store: store }, stubs: STUBS },
      props: { visible: true, repo: { repo_id: 'r-1', name: 'Demo', lifecycle_state: 'draft', version: 0 } }
    });
    expect(wrapper.vm.canPublish).toBe(false);
  });

  it('publish action is DISABLED while serving (READ ONLY — retract first)', () => {
    const store = buildStore();
    const wrapper = mount(OkfVersionsDialog, {
      global: { mocks: { $store: store }, stubs: STUBS },
      props: {
        visible: true,
        repo: {
          repo_id: 'r-1',
          name: 'Demo',
          lifecycle_state: 'publish',
          version: 1,
          ingested_at: '2026-08-30T10:00:00Z'
        }
      }
    });
    expect(wrapper.vm.canPublish).toBe(false);
  });

  // W6 / EPIC-6 / CAP-5 — the repository → ARTIFACT direction. The bundle
  // zip is a machine artifact with its own labeled view in Document
  // Management; the version row is where the steward reaches it.
  describe('W6 — the "View artifact" link', () => {
    function mountWithVersions(versions) {
      const store = buildStore();
      mockOpsVersions.mockResolvedValueOnce(versions);
      const push = jest.fn().mockResolvedValue();
      const wrapper = mount(OkfVersionsDialog, {
        global: { mocks: { $store: store, $router: { push }, $route: { query: {} } }, stubs: STUBS },
        props: {
          visible: true,
          repo: { repo_id: 'r-1', name: 'Demo', lifecycle_state: 'publish', version: 18 }
        }
      });
      return { wrapper, push };
    }

    const WITH_BUNDLE = [
      {
        bundle_version: 18,
        okf_tag: 'okf:v18',
        trigger: 'publish',
        concept_count: 2,
        bundle_file_id: 'bundle-18',
        bundle_file_name: 'kenya-v18.zip'
      }
    ];
    const WITHOUT_BUNDLE = [
      { bundle_version: 17, okf_tag: 'okf:v17', trigger: 'publish', concept_count: 2, bundle_file_id: null }
    ];

    it('the bundle cell offers "View artifact" and it deep-links to the artifacts view', async () => {
      const { wrapper, push } = mountWithVersions(WITH_BUNDLE);
      await flush();
      const button = wrapper.findAll('button').filter((b) => /view artifact/i.test(b.text()));
      expect(button.length).toBeGreaterThan(0);
      await button[0].trigger('click');
      expect(push).toHaveBeenCalledWith(
        expect.objectContaining({
          path: '/admin',
          query: expect.objectContaining({ tab: 'documents', view: 'artifacts', file: 'bundle-18' })
        })
      );
    });

    it('a version with NO bundle offers no artifact link (nothing to view)', async () => {
      const { wrapper } = mountWithVersions(WITHOUT_BUNDLE);
      await flush();
      const button = wrapper.findAll('button').filter((b) => /view artifact/i.test(b.text()));
      expect(button.length).toBe(0);
      expect(wrapper.text()).toContain('zip missing');
    });

    it('the method itself refuses a row with no bundle (the guard is not only the template)', () => {
      const push = jest.fn();
      const { wrapper } = mountWithVersions(WITH_BUNDLE);
      wrapper.vm.$router = { push };
      wrapper.vm.viewArtifact({ bundle_version: 17, bundle_file_id: null });
      expect(push).not.toHaveBeenCalled();
    });

    // The bundle download runs through the AUTHENTICATED client: doc-repo's
    // download route sits behind `authenticateToken` and is not on the
    // public-path list, so a browser navigation (no Authorization header)
    // answers 401 TOKEN_INVALID. Verified live against the running stack.
    it('the bundle download goes through the service, not a bare link', async () => {
      mockDownloadFile.mockResolvedValue({ blob: { size: 1 }, fileName: 'kenya-v18.zip' });
      const { wrapper } = mountWithVersions(WITH_BUNDLE);
      await flush();
      // No anchor to the protected route in the dialog.
      expect(wrapper.find('a[href*="/download"]').exists()).toBe(false);
      const button = wrapper.findAll('button').filter((b) => /download zip/i.test(b.text()));
      expect(button.length).toBeGreaterThan(0);
      await button[0].trigger('click');
      await flush();
      expect(mockDownloadFile).toHaveBeenCalledWith('bundle-18');
    });

    it('a failed download is REPORTED, never silent', async () => {
      mockDownloadFile.mockRejectedValue({ status: 401, data: { error: 'TOKEN_INVALID' } });
      const emit = jest.spyOn(eventBus, '$emit');
      const { wrapper } = mountWithVersions(WITH_BUNDLE);
      await flush();
      await wrapper.vm.downloadBundle({ bundle_file_id: 'bundle-18' });
      await flush();
      expect(emit).toHaveBeenCalledWith('notification:show', expect.objectContaining({ type: 'error' }));
      expect(wrapper.vm.downloading).toBe(null);
      emit.mockRestore();
    });
  });
});

describe('OkfStudioDashboard — the Browse action (the W9 browser from a card)', () => {
  async function mountedWith(repos) {
    const store = buildStore();
    const wrapper = mount(OkfStudioDashboard, {
      global: { mocks: { $store: store }, stubs: STUBS }
    });
    await seedRepos(store, repos);
    await flush();
    return { store, wrapper };
  }

  it('every lane card offers Browse (read-only — even Building and Draining)', async () => {
    const { wrapper } = await mountedWith([
      { repo_id: 'd1', name: 'Drafty', lifecycle_state: 'draft', concept_count: 1 },
      { repo_id: 'pb', name: 'Pubby', lifecycle_state: 'publish', version: 2, concept_count: 4 },
      {
        repo_id: 'sv',
        name: 'Serving',
        lifecycle_state: 'publish',
        version: 2,
        ingested_at: '2026-11-01T00:00:00Z',
        concept_count: 4
      },
      {
        repo_id: 'bd',
        name: 'Building',
        lifecycle_state: 'draft',
        concept_count: 0,
        conversion: { status: 'processing' }
      }
    ]);
    const browseButtons = wrapper.findAll('[data-test-id="okf-studio-browse"]');
    expect(browseButtons.length).toBe(4);
    expect(browseButtons.map((b) => b.text())).toEqual(['Browse', 'Browse', 'Browse', 'Browse']);
  });

  it('clicking Browse emits the repo id (StudioTab owns the dialog)', async () => {
    const { wrapper } = await mountedWith([
      { repo_id: 'pb', name: 'Pubby', lifecycle_state: 'publish', version: 2, concept_count: 4 }
    ]);
    const browse = wrapper.find('[data-test-id="okf-studio-browse"]');
    await browse.trigger('click');
    expect(wrapper.emitted('browse')).toEqual([['pb']]);
    // The card click (resume → the heavyweight editor) must not fire —
    // @click.stop keeps the browse read separate from the open.
    expect(wrapper.emitted('resume')).toBeUndefined();
  });
});
