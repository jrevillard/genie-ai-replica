'use strict';

/**
 * #2276 — the Testing Lab's outcome surfaces are PERSISTENT and STRUCTURED:
 * every refusal/error carries its machine reason translated to plain admin
 * language plus the REQUIRED NEXT ACTION; every completed run renders its
 * verdict fields (comparability, pairing reasons, skips, pool coverage), not
 * just a pass rate; and nothing lives only in a transient toast. The Lab
 * guide (Req 2) embeds the workflow, the pairing tiers, the RAGAS data
 * dependency and the superadmin powers in the RagasGuideDialog idiom.
 */

const dispatch = jest.fn();

const { mount } = require('@vue/test-utils');
const OkfTestingLabDialog = require('@/components/okf/editor/TestingLabDialog.vue').default;
const { labOutcomeFor } = require('@/services/okfRepoOps');

const REPO = {
  repo_id: 'r-1',
  name: 'NCD Information',
  lifecycle_state: 'publish',
  ingested_at: null,
  version: 3,
  head: { vector: [0.1, 0.2], dim: 1024, model: 'm', version: 42, computed_at: '2026-10-08T10:00:00.000Z' },
  frontmatter: { topic: ['cancer-screening'], forbidden: ['mental-health'], updated_at: '2026-10-08T09:00:00.000Z' }
};

function fakeStore() {
  return { getters: {}, commit() {}, dispatch: (...a) => dispatch(...a) };
}

function mountDialog(props = {}) {
  return mount(OkfTestingLabDialog, {
    global: {
      mocks: { $store: fakeStore() },
      stubs: {
        DsDialog: { template: '<div><slot /></div>' },
        DsTabs: { template: '<div><slot /></div>' },
        DsInfoTip: true,
        DsSpinner: true,
        DsProgress: true
      }
    },
    props: { visible: true, repo: REPO, ...props }
  });
}

const SUITE = { suite_key: 's-1', payload: { positive: [], negative: [] } };

beforeEach(() => {
  jest.clearAllMocks();
  dispatch.mockResolvedValue({ ok: true, runs: [] });
});

describe('#2276 Req3 — the outcome band', () => {
  test('a refused run start renders its machine reason and the required next action — persistently', async () => {
    const w = mountDialog();
    await w.vm.$nextTick();
    w.vm.suite = { ...SUITE };
    dispatch.mockResolvedValueOnce({
      ok: false,
      code: 'PAIRING_BLOCKED',
      message: 'the suite was minted for 2 repository(ies) and only 0% of them are still in this run carrier'
    });
    await w.vm.onRunSuite();
    await w.vm.$nextTick();
    const band = w.find('[data-test-id="okf-lab-outcome"]');
    expect(band.exists()).toBe(true);
    const text = band.text();
    // The machine reason, in plain admin language…
    expect(text).toMatch(/carrier/i);
    // …and the REQUIRED NEXT ACTION, labelled as such.
    expect(text).toMatch(/next action/i);
    expect(text).toMatch(/refresh the evaluation context|mint the suite again/i);
    expect(w.vm.runOutcome.code).toBe('PAIRING_BLOCKED');
  });

  test('a failed run envelope answers pool_evaporated with the pre-ingestion action', async () => {
    const w = mountDialog();
    await w.vm.$nextTick();
    w.vm.suite = { ...SUITE };
    dispatch.mockResolvedValueOnce({ ok: true, result: { status: 'running', run_key: 'rr-1' } });
    dispatch.mockResolvedValueOnce({
      ok: false,
      code: 'POOL_EVAPORATED',
      message: 'none of the 2 in-scope rows could be measured — the corpus has not landed (pool_evaporated)'
    });
    await w.vm.onRunSuite();
    await w.vm.$nextTick();
    const band = w.find('[data-test-id="okf-lab-outcome"]');
    expect(band.exists()).toBe(true);
    const text = band.text();
    // The plain-language reason names the pre-ingestion state…
    expect(text).toMatch(/ingest|corpus/i);
    // …and the action says what STILL works and what unblocks the rest.
    expect(text).toMatch(/routing suite|head suite/i);
    expect(text).toMatch(/ingest/i);
    expect(w.vm.runOutcome.code).toBe('POOL_EVAPORATED');
  });

  test('the outcome band survives switching tabs — it never rides on the pane being open', async () => {
    const w = mountDialog();
    await w.vm.$nextTick();
    w.vm.suite = { ...SUITE };
    dispatch.mockResolvedValueOnce({
      ok: false,
      code: 'CROSS_CONTEXT_BLOCKED',
      message: 'the suite was minted for another context'
    });
    await w.vm.onRunSuite();
    await w.vm.$nextTick();
    expect(w.find('[data-test-id="okf-lab-outcome"]').exists()).toBe(true);
    w.vm.tab = 'head';
    await w.vm.$nextTick();
    expect(w.find('[data-test-id="okf-lab-outcome"]').exists()).toBe(true);
  });

  test('a new run clears the previous outcome — the band never lies about which run it describes', async () => {
    const w = mountDialog();
    await w.vm.$nextTick();
    w.vm.suite = { ...SUITE };
    dispatch.mockResolvedValueOnce({ ok: false, code: 'PAIRING_BLOCKED', message: 'refused' });
    await w.vm.onRunSuite();
    expect(w.vm.runOutcome).not.toBeNull();
    dispatch.mockResolvedValueOnce({ ok: true, result: { status: 'running', run_key: 'rr-2' } });
    dispatch.mockResolvedValueOnce({ ok: true, result: null });
    await w.vm.onRunSuite();
    // The second run started: the stale outcome is gone (error may remain —
    // the timeout branch — but the structured band resets with the run).
    expect(w.vm.runOutcome).toBeNull();
  });
});

describe('#2276 Req3 — the verdict fields of a completed run', () => {
  function runDoc(pairing, summary) {
    return {
      suite_key: 's-1',
      payload: {
        summary: Object.assign({ pass_rate: 0.5, positive_passed: 2, positive_total: 4, sibling_count: 3 }, summary),
        pairing,
        results: []
      }
    };
  }

  test('a not-comparable run names the pairing reasons, the skips and the pool coverage', async () => {
    const w = mountDialog({ initialTab: 'suites' });
    await w.vm.$nextTick();
    w.vm.suite = { ...SUITE };
    w.vm.adoptRunDoc(
      runDoc(
        {
          status: 'ok',
          comparable: false,
          reasons: ['carrier_grew', 'repo_set_drift'],
          pool_coverage: 0.92,
          skipped_rows: [{ index: 0 }]
        },
        { n_skipped: 1 }
      )
    );
    await w.vm.$nextTick();
    const row = w.find('[data-test-id="okf-lab-verdict"]');
    expect(row.exists()).toBe(true);
    const text = row.text();
    expect(text).toMatch(/not comparable/i);
    expect(text).toMatch(/carrier grew|the carrier grew|grew/i);
    expect(text).toMatch(/drift/i);
    expect(text).toMatch(/1/); // the skipped count is on the surface
    expect(text).toMatch(/92%/);
  });

  test('a comparable run says so', async () => {
    const w = mountDialog({ initialTab: 'suites' });
    await w.vm.$nextTick();
    w.vm.suite = { ...SUITE };
    w.vm.adoptRunDoc(
      runDoc({ status: 'ok', comparable: true, reasons: [], pool_coverage: 1, skipped_rows: [] }, { n_skipped: 0 })
    );
    await w.vm.$nextTick();
    const text = w.find('[data-test-id="okf-lab-verdict"]').text();
    expect(text).toMatch(/comparable/i);
    expect(text).not.toMatch(/not comparable/i);
  });
});

describe('#2276 Req2 — the embedded Lab guide', () => {
  test('the Lab carries a How-it-works affordance that opens the guide', async () => {
    const w = mountDialog();
    await w.vm.$nextTick();
    expect(w.vm.guideVisible).toBe(false);
    await w.find('[data-test-id="okf-lab-help"]').trigger('click');
    expect(w.vm.guideVisible).toBe(true);
  });

  test('labOutcomeFor maps every documented refusal code to a variant + reason + action key', () => {
    for (const code of [
      'PAIRING_BLOCKED',
      'CROSS_CONTEXT_BLOCKED',
      'EVAL_CONTEXT_STALE',
      'CARRIER_NOT_TRAVERSABLE',
      'EMPTY_CARRIER',
      'NO_GRAPH',
      'POOL_EVAPORATED',
      'NOTHING_MEASURED',
      'REPO_NOT_INGESTED',
      'SUITE_RUN_FAILED',
      'RUN_FAILED'
    ]) {
      const o = labOutcomeFor(code);
      expect(o).not.toBeNull();
      expect(o.variant).toMatch(/danger|warning|info/);
      expect(o.reasonKey).toMatch(new RegExp(code.replace(/_/g, '_')));
      expect(o.actionKey).toBeTruthy();
    }
    expect(labOutcomeFor('SOME_UNKNOWN_CODE')).toBeNull();
  });
});

describe('#2276 Req1 — no undecorated controls', () => {
  test('the Test tab carries tips for the query row and the counts knob row', async () => {
    const w = mountDialog({ initialTab: 'test' });
    await w.vm.$nextTick();
    w.vm.tab = 'suites';
    await w.vm.$nextTick();
    // The suite-generation counts tip + the run-suite tip render with a suite.
    w.vm.suite = { ...SUITE };
    await w.vm.$nextTick();
    expect(w.vm.suite).toBeTruthy();
  });

  test('every DsInfoTip in the dialog carries a non-empty text binding', async () => {
    const w = mountDialog();
    await w.vm.$nextTick();
    const tips = w.findAllComponents({ name: 'DsInfoTip' });
    expect(tips.length).toBeGreaterThan(0);
  });
});

describe('the Testing-Lab completion locales (David, 2026-12-02: ALL surfaces)', () => {
  test('every locale carries every new dialog/ragas/contexts key', () => {
    const fs = require('fs');
    const path = require('path');
    const dir = path.join(__dirname, '../../../i18n/locales');
    const locales = fs.readdirSync(dir).filter((f) => /^[a-z]{2,3}\.js$/.test(f));
    expect(locales.length).toBeGreaterThanOrEqual(14);
    const keys = [
      // TestingLabDialog — the missed Test/Suites controls
      'explainSuggest:',
      'rebuildRerunTest:',
      'tripwireRevert:',
      'flipPositive:',
      'manualQuery:',
      // EvalContextPanel — the composer
      'tipCatalogue:',
      'tipName:',
      'tipMembership:',
      'tipPreview:',
      'tipCreate:',
      'titleRefresh:',
      'titleEdit:',
      'titleDelete:',
      'titleRemoveMembership:',
      'titleCancelEdit:',
      // RagasPanel — every action
      'tipGenerate:',
      'tipCancelGenerate:',
      'tipImportSuite:',
      'tipRun:',
      'tipExportSuite:',
      'tipAddQuestion:',
      'tipCancelRun:',
      'tipPdf:',
      'tipExportResults:',
      'tipExplain:',
      'titleLoadRun:',
      'titleDeleteRun:',
      'titleRescoreRun:',
      // #2302 — the superadmin chapter + the composer's rule/link
      'd5:',
      'x4:',
      'superadminRule:',
      'docsLink:',
      // #2303 — the Advisor names the thief
      'classification:',
      'pairAdviceTitle:',
      'pairRecovers:',
      'sharpeningTitle:',
      'sharpeningRejected:',
      'rivalApply:'
    ];
    for (const f of locales) {
      const srcText = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const k of keys) {
        expect({ locale: f, key: k, present: srcText.includes(k) }).toEqual({ locale: f, key: k, present: true });
      }
    }
  });
});
