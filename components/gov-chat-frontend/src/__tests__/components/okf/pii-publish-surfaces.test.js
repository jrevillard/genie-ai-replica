'use strict';

/**
 * MOUNT POINTS (2026-10-13).
 *
 * A component that is correct but never mounted changes nothing. These pin the
 * two facts the incident turns on:
 *   - the PII verdict renders INSIDE the publish dialogs (before the click),
 *   - the repo-wide re-scan is reachable from the editor's PII area.
 *
 * The dashboard/shell are stubbed heavily: this is about placement, not about
 * their behaviour. Reverting either template edit makes the matching assertion
 * fail — there is no way to pass these while the components sit unused.
 */

const { mount } = require('@vue/test-utils');
const Vuex = require('vuex');

jest.mock('@/services/okfRepoOps', () => {
  // BOTH spellings: components import .default; others use the named exports.
  // The REAL module is spread in (#1523): the pure predicates (isBuilding,
  // isRedraining, isLabelsStale, friendlyLifecycleError) run for real — no
  // stub to drift — and only the I/O exports the mounted stack reaches are
  // overridden.
  const impl = {
    ...jest.requireActual('@/services/okfRepoOps'),
    loadSubjectAreaOptions: jest.fn().mockResolvedValue([]),
    lifecycle: jest.fn().mockResolvedValue({ ok: true }),
    deleteRepo: jest.fn().mockResolvedValue({ status: 'deleted' }),
    listVersions: jest.fn().mockResolvedValue([]),
    exportRepoZip: jest.fn().mockResolvedValue('x.zip')
  };
  delete impl.default; // the namespace's own bundle — impl IS the default now
  // default LAST: impl carries the actual's own `default` key from the
  // spread, and a trailing `...impl` would put the REAL module back.
  return { __esModule: true, ...impl, default: impl };
});
jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  default: {
    list: jest.fn().mockResolvedValue({ items: [], next_cursor: null }),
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

const OkfStudioDashboard = require('@/components/okf/StudioDashboard.vue').default;
const PiiReviewSummary = require('@/components/okf/editor/PiiReviewSummary.vue').default;

/**
 * REAL Vuex store. Vuex getters are non-configurable, so the surfaces are set
 * up through STATE + the module's own mutations, which is what production
 * writes anyway — a redefined-getter mock would let these pass against a store
 * the real code could never be in.
 */
function fakeStore() {
  const dispatched = [];
  const okfModule = require('@/store/modules/okf').default;
  const store = new Vuex.Store({
    modules: { okf: { ...okfModule, state: () => JSON.parse(JSON.stringify(okfModule.state())) } }
  });
  store.__dispatched = dispatched;
  const real = store.dispatch.bind(store);
  store.dispatch = (t, p) => {
    dispatched.push({ type: t, payload: p });
    if (t === 'okf/fetchConcepts') return Promise.resolve({ ok: true, concepts: [] });
    if (t === 'okf/startRepoPiiScan') return Promise.resolve({ ok: true, result: { scan_key: 'sk' } });
    if (t === 'okf/getRepoPiiScan') return Promise.resolve({ ok: true, result: { status: 'done', scanned: 0 } });
    return real(t, p);
  };
  return store;
}

/** Put a repo in the draft lane the way fetchRepos would. */
function seedRepo(store, repo) {
  store.commit('okf/upsertRepo', repo);
  store.commit('okf/setReposByStage', {
    draft: [repo.repo_id],
    in_review: [],
    published: [],
    ingested: [],
    retracted: []
  });
}

// The dashboard's contextual action for 'approve' is 'publish' — that is the
// state a curator is actually in when the publish confirm opens. A 'draft' repo
// would open a SUBMIT confirm, which is a different dialog entirely.
const REPO = { repo_id: 'r1', name: 'Repo One', lifecycle_state: 'approve', pii_scan_status: 'complete' };

const settle = async (w, ticks = 5) => {
  for (let i = 0; i < ticks; i++) {
    await w.vm.$nextTick();
    await Promise.resolve();
  }
};

/**
 * DsModal renders through <Teleport to="body">, so the dialog's DOM lives in
 * document.body and NOT inside the wrapper. Asserting on wrapper.find() would
 * pass against a component that never rendered its dialog at all, so these
 * helpers read the real teleported node.
 *
 * Scoped to the LAST .ds-dialog so a leftover dialog from a previous test in
 * this file cannot satisfy an assertion about a different repository.
 */
const lastDialog = () => {
  const all = document.body.querySelectorAll('.ds-dialog, .ds-dialog__body');
  return all[all.length - 1] || null;
};
const inDialog = (sel) => {
  const d = lastDialog();
  return d ? d.querySelector(sel) || (d.matches && d.matches(sel) ? d : null) : null;
};
const dialogText = () => {
  const d = lastDialog();
  return d ? d.textContent || '' : '';
};

describe('The publish dialog shows the PII verdict BEFORE the publish click', () => {
  it('StudioDashboard renders the summary inside the publish dialog', async () => {
    const store = fakeStore();
    seedRepo(store, REPO);
    const w = mount(OkfStudioDashboard, { global: { plugins: [store] }, propsData: { domain: '' } });
    await settle(w);

    // Open the publish confirm the way a curator does.
    w.vm.onLifecycle(REPO);
    await settle(w);

    expect(w.vm.publishAsk).toBeTruthy();
    // The dialog is visible AND contains the verdict component. A component
    // imported but not rendered inside the dialog would fail both.
    expect(w.findComponent(PiiReviewSummary).exists()).toBe(true);
    expect(inDialog('.okf-dashboard__pii-review')).toBeTruthy();
    expect(dialogText()).toContain('Personal data check');
  });

  it('the verdict names the state, so a flagged repo is not readable as all-clear', async () => {
    const store = fakeStore();
    seedRepo(store, REPO);
    store.commit('okf/setConcepts', {
      repoId: 'r1',
      concepts: Array.from({ length: 107 }, (_, i) => ({ concept_id: `h${i}`, pii_state: 'hit' }))
    });
    const w = mount(OkfStudioDashboard, { global: { plugins: [store] }, propsData: { domain: '' } });
    await settle(w);
    w.vm.onLifecycle(REPO);
    await settle(w);

    const summary = w.findComponent(PiiReviewSummary);
    expect(summary.exists()).toBe(true);
    expect(summary.props('repoId')).toBe('r1');
    // The count the curator must see before confirming, read from the real
    // (teleported) dialog DOM rather than the wrapper tree.
    expect(dialogText()).toContain('107');
  });
});

describe('The editor reaches the repo-wide re-scan from its PII area', () => {
  // #2246 moved the control ONTO the PII panel header (the rail nobody found
  // was the defect David reported). The placement/behavior tests live in
  // pii-repo-rescan-placement.test.js; what is pinned HERE is the one-per-
  // screen rule and the moved wiring:
  it('RepoEditor no longer duplicates the control in its rail', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../../components/okf/editor/RepoEditor.vue'),
      'utf8'
    );
    expect(src).not.toContain('okf-re__pii-rescan');
    expect(src).not.toContain('PiiRepoRescan');
  });

  it('ConceptEditor carries the repo refresh wiring for the panel completion', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../../components/okf/editor/ConceptEditor.vue'),
      'utf8'
    );
    // The old rail handler's contract — refresh the cached repo row after a
    // repo-scoped run — now rides the panel's repo-rescanned event.
    expect(src).toContain('@repo-rescanned="onRepoPiiRescanned"');
    expect(src).toContain("this.$store.dispatch('okf/fetchRepos')");
  });
});
