'use strict';

/**
 * STEP-7 BULK DE-DUPLICATION (#2258, David 2026-12-02: "Step 7 of the wizard
 * does not have a bulk de-duplication control. This must be in place during
 * this step in an OBVIOUS location. For near-duplicates, these are not to be
 * de-duped in bulk.").
 *
 * The contract:
 *   - an obvious bulk de-dup card sits at the TOP of the Validate step,
 *     before the issue list;
 *   - it drives the #2232 machinery (okf/dedupAnalyze → groups with the
 *     suggested keeper; okf/dedupPrune per group — the same cascade and the
 *     same one-audit-row-per-group contract as the editor's DedupPanel);
 *   - EXACT groups (signal === 'exact') are bulk-pruneable in ONE action:
 *     every group's non-keeper members, keeper = the server's suggestion;
 *     the destructive click is a two-step confirm (arm, then run);
 *   - NEAR groups are NEVER bulk-pruned — they render review-only, and no
 *     prune dispatch may name a near-group member;
 *   - a capped scan says so (near_dup_complete: false);
 *   - a frozen repo offers nothing (the prune endpoint would 409).
 */

const { mount } = require('@vue/test-utils');
const Vuex = require('vuex');
const { rawTm } = require('../../../helpers/realI18n');

jest.mock('@/components/okf/editor/PiiOccurrences.vue', () => ({
  name: 'OkfPiiOccurrences',
  props: ['repoId', 'conceptId', 'revision', 'readOnly'],
  template: '<div class="pii-stub" />'
}));

const Validate = require('@/components/okf/steps/Validate.vue').default;

const settle = async (w, ticks = 4) => {
  for (let i = 0; i < ticks; i++) {
    await w.vm.$nextTick();
    await Promise.resolve();
  }
};

// Two exact groups (a/b/c keep a; d/e keep d) and one near group (x/y).
const GROUPS = [
  {
    members: [
      { concept_id: 'a', title: 'Alpha', body_len: 100 },
      { concept_id: 'b', title: 'Alpha copy', body_len: 100 },
      { concept_id: 'c', title: 'Alpha copy 2', body_len: 100 }
    ],
    keeper: 'a',
    signal: 'exact'
  },
  {
    members: [
      { concept_id: 'd', title: 'Delta', body_len: 50 },
      { concept_id: 'e', title: 'Delta copy', body_len: 50 }
    ],
    keeper: 'd',
    signal: 'exact'
  },
  {
    members: [
      { concept_id: 'x', title: 'X ray', body_len: 900 },
      { concept_id: 'y', title: 'X ray variant', body_len: 890 }
    ],
    keeper: 'x',
    signal: 'near'
  }
];

const ENVELOPE = { ok: true, repo_id: 'r1', groups: GROUPS, near_dup_complete: true };

function mountStep(overrides = {}, repo = { repo_id: 'r1', lifecycle_state: 'draft' }) {
  const dispatched = [];
  const store = new Vuex.Store({
    modules: {
      okf: {
        namespaced: true,
        getters: { repoById: () => () => repo, isExpert: () => false }
      }
    }
  });
  store.dispatch = (type, payload) => {
    dispatched.push({ type, payload });
    if (type === 'okf/fetchConcepts') return Promise.resolve({ ok: true, concepts: [] });
    if (type === 'okf/fetchRepoMetrics') return Promise.resolve({ ok: true, metrics: null });
    if (type === 'okf/fetchValidation')
      return Promise.resolve({ ok: true, report: { issues: [], summary: { total: 0 } } });
    if (overrides[type]) return Promise.resolve(overrides[type](payload));
    return Promise.resolve({ ok: false });
  };
  const w = mount(Validate, {
    props: { draft: { repo_id: 'r1', concept_count: 5 }, expert: false },
    global: { plugins: [store] }
  });
  return { w, dispatched };
}

const card = (w) => w.find('[data-test-id="okf-validate-dedup"]');

describe('OkfStepValidate — the bulk de-duplication control (#2258)', () => {
  it('sits at the TOP of the step, before the issue list', async () => {
    const { w } = mountStep();
    await settle(w);
    expect(card(w).exists()).toBe(true);
    const issues = w.element.querySelector('.okf-step-validate__issues');
    expect(issues).not.toBeNull();
    // the issue list FOLLOWS the card in document order
    expect(!!(card(w).element.compareDocumentPosition(issues) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });

  it('scans via okf/dedupAnalyze and renders the group counts', async () => {
    const { w, dispatched } = mountStep({ 'okf/dedupAnalyze': () => ENVELOPE });
    await settle(w);
    await w.vm.onBulkDedupScan();
    await settle(w);
    expect(dispatched.find((d) => d.type === 'okf/dedupAnalyze').payload).toEqual({ repoId: 'r1' });
    // 3 exact prunable copies (b, c, e); the near pair is not counted
    expect(w.vm.exactPrunableCount).toBe(3);
    expect(w.vm.nearGroups.length).toBe(1);
  });

  it('bulk-prunes the EXACT groups only — one dispatch per group, keeper kept', async () => {
    const prunes = [];
    const { w } = mountStep({
      'okf/dedupAnalyze': () => ENVELOPE,
      'okf/dedupPrune': (p) => {
        prunes.push(p);
        return { ok: true, pruned: p.prune, results: [] };
      }
    });
    await settle(w);
    await w.vm.onBulkDedupScan();
    await settle(w);

    // two-step confirm: first click arms, second runs
    await w.vm.onBulkDedupPrune();
    expect(w.vm.dedupArmed).toBe(true);
    expect(prunes.length).toBe(0);
    await w.vm.onBulkDedupPrune();

    expect(prunes.length).toBe(2);
    expect(prunes[0]).toEqual({ repoId: 'r1', group: ['a', 'b', 'c'], keeper: 'a', prune: ['b', 'c'] });
    expect(prunes[1]).toEqual({ repoId: 'r1', group: ['d', 'e'], keeper: 'd', prune: ['e'] });
    // done state: the note names the count, the run re-scanned
    expect(w.vm.dedupNote).toContain('3');
    expect(w.vm.dedupArmed).toBe(false);
  });

  it('never dispatches a prune that names a near-group member', async () => {
    const prunes = [];
    const { w } = mountStep({
      'okf/dedupAnalyze': () => ENVELOPE,
      'okf/dedupPrune': (p) => {
        prunes.push(p);
        return { ok: true, pruned: p.prune, results: [] };
      }
    });
    await settle(w);
    await w.vm.onBulkDedupScan();
    await settle(w);
    await w.vm.onBulkDedupPrune();
    await w.vm.onBulkDedupPrune();

    const touched = prunes.flatMap((p) => p.prune.concat([p.keeper]));
    expect(touched).not.toContain('x');
    expect(touched).not.toContain('y');
    // the near section says the review-only rule out loud
    expect(w.find('[data-test-id="okf-validate-dedup-near-note"]').exists()).toBe(true);
  });

  it('says when the scan hit its comparison cap', async () => {
    const { w } = mountStep({
      'okf/dedupAnalyze': () => ({ ...ENVELOPE, near_dup_complete: false, cap: 20000 })
    });
    await settle(w);
    await w.vm.onBulkDedupScan();
    await settle(w);
    expect(w.vm.dedupComplete).toBe(false);
    expect(w.text()).toContain('comparison cap');
  });

  it('#2694 says when the scan did not cover every row of the repository', async () => {
    const { w } = mountStep({
      'okf/dedupAnalyze': () => ({ ...ENVELOPE, load_complete: false, load_partial_reason: 'rows_missing' })
    });
    await settle(w);
    await w.vm.onBulkDedupScan();
    await settle(w);
    expect(w.vm.dedupLoadComplete).toBe(false);
    // The same notice the editor's DedupPanel renders — both surfaces of
    // the ONE scan say partial, never a clean bill over rows never read.
    expect(w.find('[data-test-id="okf-dedup-load-partial"]').exists()).toBe(true);
  });

  it('a labErrors-keyed scan failure renders the resolved sentence, not the raw key (#2783)', async () => {
    // A REAL $i18n message tree: the assertion below can then only pass if
    // the panel routed the store's key through translateLabError into the
    // mixin's lookup (with no $i18n the fallback IS the key and the test
    // would pass for the wrong reason).
    const store = new Vuex.Store({
      modules: {
        okf: {
          namespaced: true,
          getters: { repoById: () => () => ({ repo_id: 'r1', lifecycle_state: 'draft' }), isExpert: () => false }
        }
      }
    });
    store.dispatch = (type) => {
      if (type === 'okf/dedupAnalyze')
        return Promise.resolve({ ok: false, code: 'DEDUP_FAILED', message: 'okf.labErrors.dedupFailed' });
      if (type === 'okf/fetchConcepts') return Promise.resolve({ ok: true, concepts: [] });
      if (type === 'okf/fetchRepoMetrics') return Promise.resolve({ ok: true, metrics: null });
      if (type === 'okf/fetchValidation')
        return Promise.resolve({ ok: true, report: { issues: [], summary: { total: 0 } } });
      return Promise.resolve({ ok: false });
    };
    const w = mount(Validate, {
      props: { draft: { repo_id: 'r1', concept_count: 5 }, expert: false },
      global: {
        plugins: [store],
        mocks: {
          $i18n: { locale: 'en' },
          $tm: rawTm({ okf: { labErrors: { dedupFailed: 'The scan failed.' } } })
        }
      }
    });
    await settle(w);
    await w.vm.onBulkDedupScan();
    await settle(w);
    expect(w.vm.dedupError).toBe('The scan failed.');
  });

  it('a server-worded scan failure passes through verbatim (#2783)', async () => {
    const { w } = mountStep({
      'okf/dedupAnalyze': () => ({ ok: false, code: 'DEDUP_FAILED', message: 'the repo is locked' })
    });
    await settle(w);
    await w.vm.onBulkDedupScan();
    await settle(w);
    expect(w.vm.dedupError).toBe('the repo is locked');
  });

  it('a failed scan surfaces the failure, a failed prune stops the loop', async () => {
    const { w } = mountStep({ 'okf/dedupAnalyze': () => ({ ok: false, message: 'boom' }) });
    await settle(w);
    await w.vm.onBulkDedupScan();
    await settle(w);
    expect(w.vm.dedupError).toContain('boom');

    const prunes = [];
    const w2 = mountStep({
      'okf/dedupAnalyze': () => ENVELOPE,
      'okf/dedupPrune': (p) => {
        prunes.push(p);
        return p.keeper === 'a' ? { ok: false, message: 'denied' } : { ok: true, pruned: p.prune };
      }
    }).w;
    await settle(w2);
    await w2.vm.onBulkDedupScan();
    await settle(w2);
    await w2.vm.onBulkDedupPrune();
    await w2.vm.onBulkDedupPrune();
    expect(prunes.length).toBe(1); // the loop stopped at the failure
    expect(w2.vm.dedupError).toContain('denied');
  });

  it('a frozen repo offers no bulk controls at all', async () => {
    const { w } = mountStep(
      { 'okf/dedupAnalyze': () => ENVELOPE },
      { repo_id: 'r1', lifecycle_state: 'publish', version: 2 }
    );
    await settle(w);
    expect(card(w).exists()).toBe(false);
  });

  // ── #2733 — a repository switch under the mounted step ──────────────────
  it('a switch under the step clears the previous repository groups', async () => {
    const { w } = mountStep({ 'okf/dedupAnalyze': () => ENVELOPE });
    await settle(w);
    await w.vm.onBulkDedupScan();
    await settle(w);
    expect(w.vm.exactPrunableCount).toBe(3);
    await w.setProps({ draft: { repo_id: 'r2', concept_count: 5 } });
    await settle(w);
    expect(w.vm.dedupGroups).toEqual([]);
    expect(w.vm.exactPrunableCount).toBe(0);
    expect(w.vm.dedupScanned).toBe(false);
  });

  it('a stale scan never clears the scanning flag of the newer scan (#2834)', async () => {
    // Scan A on r1 is in flight when the draft switches to r2 and a scan B
    // starts there. The watch has already lowered the flag for the switch;
    // when A's response lands it must NOT clear the flag B owns — a cleared
    // flag un-arms the re-entrancy guard and a third scan dispatches over
    // B's in-flight one.
    const releases = [];
    const { w } = mountStep({
      'okf/dedupAnalyze': () => new Promise((r) => releases.push(r)).then(() => ENVELOPE)
    });
    await settle(w);
    const scanA = w.vm.onBulkDedupScan();
    await w.vm.$nextTick();
    expect(w.vm.dedupScanning).toBe(true);
    await w.setProps({ draft: { repo_id: 'r2', concept_count: 5 } });
    await settle(w);
    const scanB = w.vm.onBulkDedupScan();
    await w.vm.$nextTick();
    expect(w.vm.dedupScanning).toBe(true);
    releases[0]();
    await scanA;
    await settle(w);
    // A is stale — B still owns the flag.
    expect(w.vm.dedupScanning).toBe(true);
    releases[1]();
    await scanB;
    await settle(w);
    expect(w.vm.dedupScanning).toBe(false);
  });

  it('a scan that lands after a switch does not repopulate the panel', async () => {
    let releaseScan;
    const gatedScan = new Promise((r) => (releaseScan = r));
    const { w } = mountStep({ 'okf/dedupAnalyze': () => gatedScan.then(() => ENVELOPE) });
    await settle(w);
    const scan = w.vm.onBulkDedupScan();
    await w.vm.$nextTick();
    await w.setProps({ draft: { repo_id: 'r2', concept_count: 5 } });
    releaseScan();
    await scan;
    await settle(w);
    expect(w.vm.dedupGroups).toEqual([]);
    expect(w.vm.dedupScanning).toBe(false);
  });

  it('a prune loop aborts when the repository switches mid-prune', async () => {
    const prunes = [];
    let releaseFirst;
    const gatedFirst = new Promise((r) => (releaseFirst = r));
    const { w, dispatched } = mountStep({
      'okf/dedupAnalyze': () => ENVELOPE,
      'okf/dedupPrune': (p) => {
        prunes.push(p);
        return p.keeper === 'a'
          ? gatedFirst.then(() => ({ ok: true, pruned: p.prune }))
          : { ok: true, pruned: p.prune };
      }
    });
    await settle(w);
    await w.vm.onBulkDedupScan();
    await settle(w);
    await w.vm.onBulkDedupPrune(); // arm
    const prune = w.vm.onBulkDedupPrune(); // run — gated on the first group
    await w.vm.$nextTick();
    await w.setProps({ draft: { repo_id: 'r2', concept_count: 5 } });
    releaseFirst();
    await prune;
    await settle(w);
    // the second group is r1 state — it must never be dispatched against r2
    expect(prunes).toHaveLength(1);
    expect(w.vm.dedupPruning).toBe(false);
    // and no uninvited re-scan of the NEW repository either
    expect(dispatched.filter((d) => d.type === 'okf/dedupAnalyze')).toHaveLength(1);
  });

  it('a prune failure after a switch writes no error on the new repository', async () => {
    const prunes = [];
    let releaseFirst;
    const gatedFirst = new Promise((r) => (releaseFirst = r));
    const { w } = mountStep({
      'okf/dedupAnalyze': () => ENVELOPE,
      'okf/dedupPrune': (p) => {
        prunes.push(p);
        return p.keeper === 'a'
          ? gatedFirst.then(() => ({ ok: false, message: 'denied' }))
          : { ok: true, pruned: p.prune };
      }
    });
    await settle(w);
    await w.vm.onBulkDedupScan();
    await settle(w);
    await w.vm.onBulkDedupPrune(); // arm
    const prune = w.vm.onBulkDedupPrune(); // run — gated on the first group
    await w.vm.$nextTick();
    await w.setProps({ draft: { repo_id: 'r2', concept_count: 5 } });
    releaseFirst();
    await prune;
    await settle(w);
    // the loop stopped at the failed group — no further dispatch
    expect(prunes).toHaveLength(1);
    expect(w.vm.dedupError).toBe('');
    expect(w.vm.dedupPruning).toBe(false);
  });
});
