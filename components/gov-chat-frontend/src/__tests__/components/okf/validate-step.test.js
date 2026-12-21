'use strict';

/**
 * Step-7 Validate — the #1030/#1036 issue-list behaviours (David,
 * 2026-10-02): every issue lists concept + severity + remedy, and the three
 * new remedies work in place — orphan link suggestions (accept/reject),
 * near-duplicate keep-one-delete-the-rest, and the one-click citation hub
 * wiring (Option 2: wizard-only, no import-side automation).
 */

const { mount } = require('@vue/test-utils');
const Vuex = require('vuex');

jest.mock('@/components/okf/editor/PiiOccurrences.vue', () => ({
  name: 'OkfPiiOccurrences',
  props: ['repoId', 'conceptId', 'revision', 'readOnly'],
  template: '<div class="pii-stub" />'
}));

const OkfStepValidate = require('@/components/okf/steps/Validate.vue').default;

function mountValidate(dispatchOverrides, repo = { repo_id: 'r1', lifecycle_state: 'draft' }) {
  const dispatched = [];
  const store = new Vuex.Store({
    modules: {
      okf: {
        namespaced: true,
        getters: {
          repoById: () => () => repo,
          isExpert: () => false
        }
      }
    }
  });
  store.dispatch = (type, payload) => {
    dispatched.push({ type, payload });
    if (dispatchOverrides[type]) return Promise.resolve(dispatchOverrides[type](payload));
    if (type === 'okf/fetchConcepts') return Promise.resolve({ ok: true, concepts: [] });
    if (type === 'okf/fetchRepoMetrics') return Promise.resolve({ ok: true, metrics: null });
    return Promise.resolve({ ok: false });
  };
  const w = mount(OkfStepValidate, {
    props: { draft: { repo_id: 'r1', concept_count: 10 }, expert: false },
    global: { plugins: [store] }
  });
  return { w, dispatched, store };
}

const settle = async (w) => {
  await w.vm.$nextTick();
  await new Promise((r) => setTimeout(r, 0));
  await w.vm.$nextTick();
};

function reportWith(issues) {
  return {
    issues,
    citations: { citing: [], hub_concept_id: null, needing_link: [] },
    summary: { total: issues.length }
  };
}

describe('OkfStepValidate — issue list (#1030)', () => {
  it('renders nothing to review when the report is clean', async () => {
    const { w } = mountValidate({ 'okf/fetchValidation': () => ({ ok: true, report: reportWith([]) }) });
    await settle(w);
    expect(w.text()).toContain('Looks good. Nothing to fix.');
    expect(w.vm.validationIssues).toHaveLength(0);
  });

  it('lists each issue with severity and a remedy (#1030 bar)', async () => {
    const { w } = mountValidate({
      'okf/fetchValidation': () =>
        Promise.resolve({
          ok: true,
          report: reportWith([
            {
              type: 'conformance',
              severity: 'blocker',
              concept_id: 'c1',
              title: 'Page One',
              code: 'MISSING_TYPE',
              message: 'type missing',
              remedy: 'Run Autocorrect (Step 8) — it fixes frontmatter issues automatically.'
            }
          ])
        })
    });
    await settle(w);
    expect(w.text()).toContain('Page One');
    expect(w.text()).toContain('How to fix');
    expect(w.text()).toContain('Run Autocorrect (Step 8) — it fixes frontmatter issues automatically.');
  });
});

describe('OkfStepValidate — the partial near-dup scan (#2203)', () => {
  it('never reads a partial scan as a clean one', async () => {
    // A capped scan that found no similar pair returns an EMPTY issue list:
    // the all-clear must not say "nothing to fix" when the check that would
    // have found them never finished.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), near_dup_complete: false }
      })
    });
    await settle(w);
    expect(w.text()).not.toContain('Looks good. Nothing to fix.');
    expect(w.text()).toContain('The near-duplicate scan hit its comparison cap');
  });

  it('shows the partial notice beside the issues when there are some', async () => {
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: {
          ...reportWith([
            {
              type: 'orphan',
              severity: 'warning',
              concept_id: 'c1',
              title: 'Page One',
              message: 'no links',
              remedy: 'Link it.'
            }
          ]),
          near_dup_complete: false
        }
      })
    });
    await settle(w);
    expect(w.find('[data-test-id="okf-validate-near-dup-partial"]').exists()).toBe(true);
    expect(w.text()).toContain('The near-duplicate scan hit its comparison cap');
  });

  it('keeps the all-clear when the scan was complete', async () => {
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), near_dup_complete: true }
      })
    });
    await settle(w);
    expect(w.text()).toContain('Looks good. Nothing to fix.');
    expect(w.find('[data-test-id="okf-validate-near-dup-partial"]').exists()).toBe(false);
  });
});

describe('OkfStepValidate — the partial load (#2203)', () => {
  it('never reads a partial load as a clean one', async () => {
    // A load that could not read every row of the repository returns an
    // EMPTY issue list: the rows it never read can hide an issue, so the
    // all-clear must not say "nothing to fix". With nothing else to
    // report, the HEADLINE carries the notice — once, not twice.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), load_complete: false, load_partial_reason: 'rows_missing' }
      })
    });
    await settle(w);
    expect(w.text()).not.toContain('Looks good. Nothing to fix.');
    expect(w.text()).toContain('did not cover every row of the repository');
    expect(w.text().split('did not cover every row of the repository')).toHaveLength(2);
    expect(w.find('[data-test-id="okf-validate-load-partial"]').exists()).toBe(false);
  });

  it('shows BOTH partial notices when the scan and the load are both partial', async () => {
    // The headline carries one sentence; the other partiality must not be
    // lost because of it. The near-dup notice sits in the paragraph, the
    // load notice in the headline — each exactly once.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), near_dup_complete: false, load_complete: false }
      })
    });
    await settle(w);
    expect(w.text()).not.toContain('Looks good. Nothing to fix.');
    expect(w.text()).toContain('The near-duplicate scan hit its comparison cap');
    expect(w.text()).toContain('did not cover every row of the repository');
    expect(w.find('[data-test-id="okf-validate-near-dup-partial"]').exists()).toBe(true);
    expect(w.find('[data-test-id="okf-validate-load-partial"]').exists()).toBe(false);
    // The summary line names BOTH causes, joined by TRANSLATED text: the
    // load changed the count's BASE (the counts are taken over the rows
    // the report read) and the capped scan may have MISSED near-duplicate
    // issues. A line that named only one would let a reader take the
    // other for a clean check; a hardcoded separator would not translate.
    expect(w.text()).toContain(
      "the report read only some of the repository's rows, so the counts cover those rows only, and the near-duplicate check was partial, so near-duplicate issues may be missing"
    );
  });

  it('shows the partial notice beside the issues when there are some', async () => {
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: {
          ...reportWith([
            {
              type: 'orphan',
              severity: 'warning',
              concept_id: 'c1',
              title: 'Page One',
              message: 'no links',
              remedy: 'Link it.'
            }
          ]),
          load_complete: false,
          load_partial_reason: 'duplicate_ids'
        }
      })
    });
    await settle(w);
    expect(w.text()).toContain('Page One');
    expect(w.find('[data-test-id="okf-validate-load-partial"]').exists()).toBe(true);
  });

  it('keeps the all-clear when the load covered the whole repository', async () => {
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), load_complete: true }
      })
    });
    await settle(w);
    expect(w.text()).toContain('Looks good. Nothing to fix.');
    expect(w.find('[data-test-id="okf-validate-load-partial"]').exists()).toBe(false);
  });

  it('does not count the rows it never read as clean', async () => {
    // The draft says the repository holds 10 concepts; the report covered
    // 4 of them. The other 6 are UNEXAMINED — calling them clean is the
    // same lie the all-clear was.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: {
          ...reportWith([]),
          load_complete: false,
          rows_loaded: 4,
          rows_eligible: 10,
          rows_missed: 6
        }
      })
    });
    await settle(w);
    expect(w.text()).toContain('4 clean');
    expect(w.text()).not.toContain('10 clean');
  });

  it('claims no clean row when the server does not say how many it read', async () => {
    // A partial load without rows_loaded: the number of rows read is
    // UNKNOWN, and an unknown number of rows is not a number of clean
    // rows. Falling back to the draft's concept count would claim every
    // unread row is clean — the lie this step stopped telling.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), load_complete: false }
      })
    });
    await settle(w);
    expect(w.text()).toContain('0 clean');
    expect(w.text()).not.toContain('10 clean');
  });
});

describe('OkfStepValidate — the capped near-dup scan is not a clean whole (#2566)', () => {
  it('qualifies the clean count when the near-duplicate check was partial', async () => {
    // The counts are the issues the report FOUND. A capped scan can have
    // MISSED near-duplicate issues, so the clean count is an upper bound:
    // the line says so instead of passing the count off as the
    // repository's verdict.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), near_dup_complete: false }
      })
    });
    await settle(w);
    expect(w.text()).toContain('the near-duplicate check was partial, so near-duplicate issues may be missing');
    expect(w.text()).toContain('10 clean');
  });

  it('keeps the plain count when the near-duplicate check was complete', async () => {
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), near_dup_complete: true }
      })
    });
    await settle(w);
    expect(w.text()).toContain('10 clean');
    expect(w.text()).not.toContain('the near-duplicate check was partial');
  });

  it('shows no health verdict when the near-duplicate check was partial', async () => {
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), near_dup_complete: false }
      })
    });
    await settle(w);
    expect(w.find('.ds-health-ring__bar--muted').exists()).toBe(true);
    // the score carries no verdict, so no percentage is shown
    expect(w.find('.ds-health-ring__label').exists()).toBe(false);
    // and no channel draws it: the ring is empty, not "almost full"
    expect(w.findComponent({ name: 'DsHealthRing' }).props('score')).toBe(0);
    // the screen-reader text says WHY the score carries no verdict
    expect(w.find('.ds-health-ring').attributes('aria-label')).toContain('Health: not established');
    expect(w.find('.ds-health-ring').attributes('aria-label')).toContain(
      'the near-duplicate check was partial, so near-duplicate issues may be missing'
    );
  });

  it('keeps the health verdict when the near-duplicate check was complete', async () => {
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), near_dup_complete: true }
      })
    });
    await settle(w);
    expect(w.find('.ds-health-ring__bar--muted').exists()).toBe(false);
    expect(w.find('.ds-health-ring__label').exists()).toBe(true);
    expect(w.find('.ds-health-ring').attributes('aria-label')).toContain('Health:');
  });
});

describe('OkfStepValidate — a partial load is not a clean whole either (#2566)', () => {
  it('qualifies the clean count when the load was partial', async () => {
    // The count is taken over the rows the report read, so the line has to
    // say so: "58 clean" alone reads as the repository's verdict while 40
    // rows were never examined.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), load_complete: false, rows_loaded: 6, rows_eligible: 10, rows_missed: 4 }
      })
    });
    await settle(w);
    expect(w.text()).toContain(
      "the report read only some of the repository's rows, so the counts cover those rows only"
    );
    expect(w.text()).toContain('6 clean');
  });

  it('shows no health verdict when the load was partial', async () => {
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), load_complete: false, rows_loaded: 6, rows_eligible: 10, rows_missed: 4 }
      })
    });
    await settle(w);
    expect(w.find('.ds-health-ring__bar--muted').exists()).toBe(true);
    expect(w.find('.ds-health-ring__label').exists()).toBe(false);
    expect(w.find('.ds-health-ring').attributes('aria-label')).toContain('Health: not established');
  });
});

describe('OkfStepValidate — the health verdict follows the score’s source (#2566)', () => {
  it('keeps the verdict when the score comes from the whole-corpus metrics', async () => {
    // The server's metrics measure the WHOLE corpus (conformance + stale
    // over the repository's concept count): neither a capped near-dup scan
    // nor a partial walk changes that number, so the score it carries is a
    // verdict even when the report behind it is partial.
    const { w } = mountValidate({
      'okf/fetchRepoMetrics': () => ({
        ok: true,
        metrics: { concept_count: 10, conformance_issue_count: 0, stale_concept_count: 0 }
      }),
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), near_dup_complete: false, load_complete: false }
      })
    });
    await settle(w);
    expect(w.find('.ds-health-ring__bar--muted').exists()).toBe(false);
    expect(w.find('.ds-health-ring__label').exists()).toBe(true);
    expect(w.findComponent({ name: 'DsHealthRing' }).props('score')).toBe(100);
    expect(w.find('.ds-health-ring').attributes('aria-label')).toContain('Health: 100 percent');
  });

  it('carries the caveat with the issue count when the score comes from the metrics', async () => {
    // The percentage measures the WHOLE corpus; the issue count is what
    // the report FOUND, and a capped scan may have missed some. The label
    // states the caveat so the two are not read as one verdict.
    const { w } = mountValidate({
      'okf/fetchRepoMetrics': () => ({
        ok: true,
        metrics: { concept_count: 10, conformance_issue_count: 0, stale_concept_count: 0 }
      }),
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), near_dup_complete: false }
      })
    });
    await settle(w);
    const aria = w.find('.ds-health-ring').attributes('aria-label');
    expect(aria).toContain('Health: 100 percent, 0 issue(s)');
    expect(aria).toContain('the near-duplicate check was partial, so near-duplicate issues may be missing');
  });

  it('states no verdict when the report never loaded', async () => {
    // Nothing was examined, so the panel states nothing: the health block
    // disappears and the error box says why. A ring above it would read
    // as a verdict on a repository nobody looked at.
    const { w } = mountValidate({});
    await settle(w);
    expect(w.find('.okf-step-validate__health').exists()).toBe(false);
    expect(w.text()).not.toContain('Looks good. Nothing to fix.');
    expect(w.text()).not.toContain('10 clean');
    expect(w.text()).toContain('Could not load the validation report.');
  });

  it('states no all-clear when the panel has no report', async () => {
    // The all-clear is a verdict about a REPORT. A panel that holds none
    // (the report came back empty, or the step has no repository to read)
    // has established nothing and states nothing.
    const { w } = mountValidate({ 'okf/fetchValidation': () => ({ ok: true, report: null }) });
    await settle(w);
    expect(w.find('.okf-step-validate__all-clear').exists()).toBe(false);
    expect(w.text()).not.toContain('Looks good. Nothing to fix.');
  });

  it('follows the metrics across a refresh (the verdict is not frozen)', async () => {
    // The metrics land on their own, sometimes after the first load. A
    // verdict computed from a non-reactive field would be decided once and
    // never revisited: the panel would keep muting a score the server has
    // since published.
    let metrics = null;
    const { w } = mountValidate({
      'okf/fetchRepoMetrics': () => ({ ok: true, metrics }),
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), near_dup_complete: false }
      })
    });
    await settle(w);
    // no metrics yet: the score comes from the report's own issue list, and
    // a partial report gives it no verdict
    expect(w.find('.ds-health-ring__bar--muted').exists()).toBe(true);
    metrics = { concept_count: 10, conformance_issue_count: 0, stale_concept_count: 0 };
    await w.vm.refresh();
    await settle(w);
    // the metrics now carry the score, and they measure the whole corpus
    expect(w.find('.ds-health-ring__bar--muted').exists()).toBe(false);
    expect(w.findComponent({ name: 'DsHealthRing' }).props('score')).toBe(100);
    expect(w.find('.ds-health-ring').attributes('aria-label')).toContain('Health: 100 percent');
  });

  it('keeps the verdict across a refresh (the metrics are not cleared mid-flight)', async () => {
    // The refresh keeps the old report until the new one arrives, and the
    // verdict reads the same field: clearing the metrics at the start of a
    // refresh would transiently collapse a verdict the panel is about to
    // re-establish — after every repair click, every prune, every rescan.
    const metrics = { concept_count: 10, conformance_issue_count: 0, stale_concept_count: 0 };
    let gate = null;
    const { w } = mountValidate({
      'okf/fetchRepoMetrics': () => ({ ok: true, metrics }),
      'okf/fetchValidation': () =>
        gate
          ? new Promise((resolve) => gate.push(resolve))
          : Promise.resolve({ ok: true, report: { ...reportWith([]), near_dup_complete: false } })
    });
    await settle(w);
    // the metrics carry the score: a partial report does not mute them
    expect(w.find('.ds-health-ring__bar--muted').exists()).toBe(false);
    // a second refresh that has not answered yet must not collapse the verdict
    gate = [];
    const pending = w.vm.refresh();
    await w.vm.$nextTick();
    expect(w.find('.ds-health-ring__bar--muted').exists()).toBe(false);
    expect(w.findComponent({ name: 'DsHealthRing' }).props('score')).toBe(100);
    gate.forEach((resolve) => resolve({ ok: true, report: { ...reportWith([]), near_dup_complete: false } }));
    await pending;
    await settle(w);
    expect(w.find('.ds-health-ring__bar--muted').exists()).toBe(false);
  });
});

describe('OkfStepValidate — the load’s evidence grade (#2586)', () => {
  it('states the coverage over the eligible rows', async () => {
    // The notice says the load was partial; the grade says how much of it
    // was covered. The grade states COVERAGE over the eligible rows, not
    // the rows the walk read: rows_loaded counts rows and can exceed
    // rows_eligible, so the two counts cannot be added.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), load_complete: false, rows_loaded: 10, rows_eligible: 10, rows_missed: 1 }
      })
    });
    await settle(w);
    const grade = w.find('[data-test-id="okf-validate-load-grade"]');
    expect(grade.exists()).toBe(true);
    expect(grade.text()).toContain('It covered 9 of 10 row(s).');
  });

  it('states the row gap when every eligible id was read', async () => {
    // The 'duplicate_ids' case: every id was read, but one copy of a pair
    // straddling a page boundary was dropped — the gap is in rows, and
    // rows_missed is 0.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), load_complete: false, rows_loaded: 49, rows_eligible: 50, rows_missed: 0 }
      })
    });
    await settle(w);
    const grade = w.find('[data-test-id="okf-validate-load-grade"]');
    expect(grade.exists()).toBe(true);
    expect(grade.text()).toContain('It covered 49 of 50 row(s).');
  });

  it('never states more covered rows than the repository holds', async () => {
    // The walk read 10 rows but only 9 are eligible now (one was deleted
    // after the walk) and one eligible id was never read: 8 of the 9
    // eligible rows are covered. The grade cannot claim more than the
    // repository holds.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), load_complete: false, rows_loaded: 10, rows_eligible: 9, rows_missed: 1 }
      })
    });
    await settle(w);
    const grade = w.find('[data-test-id="okf-validate-load-grade"]');
    expect(grade.exists()).toBe(true);
    expect(grade.text()).toContain('It covered 8 of 9 row(s).');
    expect(grade.text()).not.toContain('10 row(s)');
    // and the clean count beside it states the SAME number, not the stale
    // superset: one panel, one coverage, neither count above the repository
    expect(w.text()).toContain('8 clean');
    expect(w.text()).not.toContain('10 clean');
  });

  it('counts index failures separately from the report rows (#2736)', async () => {
    // The summary's clean/needs-review/blocking counts are the REPORT's
    // findings over the rows it covered. Index-failed pages come from the
    // repository's FULL concept list and are operational state, not report
    // findings: two failed pages outside the covered set must not eat into
    // the covered rows' clean count (the old arithmetic did: 4 covered rows
    // minus 2 foreign index failures = "2 clean", when the report said all
    // 4 covered rows were clean).
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), load_complete: false, rows_loaded: 4, rows_eligible: 8, rows_missed: 4 }
      }),
      'okf/fetchConcepts': () => ({
        ok: true,
        concepts: [
          { concept_id: 'x1', index_status: 'failed', title: 'X1' },
          { concept_id: 'x2', index_status: 'failed', title: 'X2' }
        ]
      })
    });
    await settle(w);
    expect(w.text()).toContain('4 clean');
    expect(w.text()).not.toContain('2 clean');
    // stated in their own clause, not silently dropped
    expect(w.text()).toContain('2 page(s) failed to index');
    // and they stay in the issue list the curator acts on
    expect(w.vm.validationIssues.filter((i) => i.type === 'index_failed')).toHaveLength(2);
  });

  it('on a COMPLETE load, index-failed pages count as review rows, never as clean (#2736 review)', async () => {
    // Complete report over 10 pages, 2 of them index-failed, no report
    // issue: the counts partition the repository (8 clean + 2 review) and
    // never claim more than it holds. The failed pages are not clean from
    // a curator's view, and the headline agrees with the summary.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), load_complete: true, rows_loaded: 10, rows_eligible: 10, rows_missed: 0 }
      }),
      'okf/fetchConcepts': () => ({
        ok: true,
        concepts: [
          { concept_id: 'x1', index_status: 'failed', title: 'X1' },
          { concept_id: 'x2', index_status: 'failed', title: 'X2' }
        ]
      })
    });
    await settle(w);
    expect(w.text()).toContain('8 clean');
    expect(w.text()).toContain('2 needs review');
    expect(w.text()).not.toContain('10 clean');
    expect(w.text()).toContain('2 page(s) failed to index');
    // the headline names the same population as the summary
    expect(w.vm.headline).toContain('2 thing(s) need your review');
  });

  it('joins the index clause with a locale-owned separator (no hardcoded middot)', async () => {
    // The separator rides the translated message, like the partial clause's
    // join: a locale must be able to change it without a code change.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), load_complete: false, rows_loaded: 4, rows_eligible: 8, rows_missed: 4 }
      }),
      'okf/fetchConcepts': () => ({
        ok: true,
        concepts: [{ concept_id: 'x1', index_status: 'failed', title: 'X1' }]
      })
    });
    await settle(w);
    const en = require('@/i18n/locales/en.js').default;
    expect(en.okf.validation.summaryIndexFailed).toContain('·');
    expect(w.vm.summaryLine).toContain(en.okf.validation.summaryIndexFailed.replace('{n}', '1'));
  });

  it('states no grade when the load covered the whole repository', async () => {
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), load_complete: true, rows_loaded: 10, rows_eligible: 10, rows_missed: 0 }
      })
    });
    await settle(w);
    expect(w.find('[data-test-id="okf-validate-load-grade"]').exists()).toBe(false);
  });

  it('states no grade when the report does not say how far it got', async () => {
    // An unknown coverage is not a coverage: the panel never estimates it.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), load_complete: false }
      })
    });
    await settle(w);
    expect(w.find('[data-test-id="okf-validate-load-grade"]').exists()).toBe(false);
  });
});

describe('OkfStepValidate — the load’s partial reason (#2713)', () => {
  it('names the rows_missing cause, both halves of it, on the grade line', async () => {
    // The server names WHY the load was partial ('rows_missing': the walk
    // did not read every eligible id — a row that appeared mid-report, or
    // one whose concept id is missing and which no walk can read). The
    // cause names both halves: the first is covered by a later report, the
    // second stays uncovered until the row is given an id.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: {
          ...reportWith([]),
          load_complete: false,
          load_partial_reason: 'rows_missing',
          rows_loaded: 9,
          rows_eligible: 10,
          rows_missed: 1
        }
      })
    });
    await settle(w);
    const grade = w.find('[data-test-id="okf-validate-load-grade"]');
    expect(grade.exists()).toBe(true);
    expect(grade.text()).toContain('It covered 9 of 10 row(s).');
    expect(grade.text()).toContain('Some eligible rows were never read');
    expect(grade.text()).toContain('a row whose concept id is missing stays uncovered until it is given one');
  });

  it('names the duplicate cause and the action that clears it', async () => {
    // 'duplicate_ids': every eligible id was read, yet the repository holds
    // more rows than the walk read — a duplicate only a curator can clear.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: {
          ...reportWith([]),
          load_complete: false,
          load_partial_reason: 'duplicate_ids',
          rows_loaded: 49,
          rows_eligible: 50,
          rows_missed: 0
        }
      })
    });
    await settle(w);
    const grade = w.find('[data-test-id="okf-validate-load-grade"]');
    expect(grade.text()).toContain('It covered 49 of 50 row(s).');
    expect(grade.text()).toContain('The repository holds more rows than the walk read');
    expect(grade.text()).toContain('only a curator can clear the duplicate');
  });

  it('states the cause even when the report cannot state a coverage', async () => {
    // The cause is the report's own evidence: a partial report that does
    // not carry the row counts states no coverage (the panel never
    // estimates it) but still names the cause.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), load_complete: false, load_partial_reason: 'duplicate_ids' }
      })
    });
    await settle(w);
    const grade = w.find('[data-test-id="okf-validate-load-grade"]');
    expect(grade.exists()).toBe(true);
    expect(grade.text()).not.toContain('It covered');
    expect(grade.text()).toContain('only a curator can clear the duplicate');
  });

  it('states no cause when the report does not name one', async () => {
    // The panel never guesses a cause: a report that names none states
    // none, and the coverage alone stays.
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({
        ok: true,
        report: { ...reportWith([]), load_complete: false, rows_loaded: 9, rows_eligible: 10, rows_missed: 1 }
      })
    });
    await settle(w);
    const grade = w.find('[data-test-id="okf-validate-load-grade"]');
    expect(grade.text()).toContain('It covered 9 of 10 row(s).');
    expect(grade.text()).not.toContain('never read');
  });
});

describe('OkfStepValidate — orphan link suggestions (#1036 Class A)', () => {
  const orphanReport = () => ({
    ok: true,
    report: reportWith([
      {
        type: 'orphan',
        severity: 'warning',
        concept_id: 'lonely',
        title: 'Lonely Page',
        message: 'No page links to this concept.',
        remedy: 'Accept link suggestions.'
      }
    ])
  });

  it('fetches and renders proposals; accept wires the link and marks Done', async () => {
    const { w, dispatched } = mountValidate({
      'okf/fetchValidation': orphanReport,
      'okf/suggestLinks': () => ({
        ok: true,
        result: { concept_id: 'lonely', proposals: [{ to_concept_id: 'who-pen', label: 'PEN package', title: 'PEN' }] }
      }),
      'okf/acceptLink': () => ({ ok: true, result: { success: true } })
    });
    await settle(w);
    await w.find('.okf-step-validate__issue-actions button').trigger('click');
    await settle(w);
    expect(dispatched.some((d) => d.type === 'okf/suggestLinks' && d.payload.conceptId === 'lonely')).toBe(true);
    expect(w.text()).toContain('PEN package');
    const acceptBtn = w.findAll('button').find((b) => b.text() === 'Accept');
    expect(acceptBtn).toBeTruthy();
    await acceptBtn.trigger('click');
    await settle(w);
    expect(dispatched.some((d) => d.type === 'okf/acceptLink' && d.payload.toConceptId === 'who-pen')).toBe(true);
    expect(w.text()).toContain('Done');
  });

  it('shows the manual-fallback note when the LLM returns nothing', async () => {
    const { w } = mountValidate({
      'okf/fetchValidation': orphanReport,
      'okf/suggestLinks': () => ({ ok: true, result: { concept_id: 'lonely', proposals: [] } })
    });
    await settle(w);
    await w.find('.okf-step-validate__issue-actions button').trigger('click');
    await settle(w);
    expect(w.text()).toContain('No suggestions — link it manually in the editor.');
  });

  it('#1510: proposal rows offer Accept and no Dismiss (the dead affordance is gone)', async () => {
    const { w } = mountValidate({
      'okf/fetchValidation': orphanReport,
      'okf/suggestLinks': () => ({
        ok: true,
        result: { concept_id: 'lonely', proposals: [{ to_concept_id: 'who-pen', label: 'PEN package', title: 'PEN' }] }
      })
    });
    await settle(w);
    await w.find('.okf-step-validate__issue-actions button').trigger('click');
    await settle(w);
    const buttons = w.findAll('.okf-step-validate__sug-row button');
    expect(buttons.some((b) => b.text() === 'Accept')).toBe(true);
    expect(buttons.some((b) => b.text() === 'Dismiss')).toBe(false);
  });
});

describe('OkfStepValidate — remedy panels outlive the issue they cure (!1075 / Story 10.8)', () => {
  // WHY THE ORIGINAL TEST COULD NOT CATCH THIS
  //
  // The pre-existing suggestion test mocks `fetchValidation` with a STATIC
  // report that always contains the orphan issue. Accepting a proposal calls
  // refresh(), which re-fetches — but the mock hands back the same orphan
  // forever, so the row never unmounts and the destruction never happens. The
  // defect needs a page that stops being an orphan the instant it gets ONE
  // link, so these tests change their answer on the SECOND fetch.
  const orphanIssue = {
    type: 'orphan',
    severity: 'warning',
    concept_id: 'lonely',
    title: 'Lonely Page',
    message: 'No page links to this concept.',
    remedy: 'Accept link suggestions.'
  };

  function reportThatClearsAfterFirstFetch(issue) {
    let fetches = 0;
    return () => {
      fetches += 1;
      return { ok: true, report: reportWith(fetches === 1 ? [issue] : []) };
    };
  }

  it('AC1: accepting one proposal leaves the other proposals rendered', async () => {
    const proposals = [
      { to_concept_id: 'who-pen', label: 'PEN package' },
      { to_concept_id: 'who-tax', label: 'Tax filing' },
      { to_concept_id: 'who-dut', label: 'Duty rules' }
    ];
    const { w } = mountValidate({
      'okf/fetchValidation': reportThatClearsAfterFirstFetch(orphanIssue),
      'okf/suggestLinks': () => ({ ok: true, result: { concept_id: 'lonely', proposals } }),
      'okf/acceptLink': () => ({ ok: true, result: { success: true } })
    });
    await settle(w);
    await w.find('.okf-step-validate__issue-actions button').trigger('click');
    await settle(w);
    expect(w.findAll('.okf-step-validate__sug-row')).toHaveLength(3);

    const firstAccept = w.findAll('button').find((b) => b.text() === 'Accept');
    await firstAccept.trigger('click');
    await settle(w);

    // The orphan row IS gone — the page now has a link, which is the whole
    // point of accepting. That is correct behaviour.
    expect(w.findAll('.okf-step-validate__issue')).toHaveLength(0);

    // ...and the proposals survive it. This is the assertion the defect fails.
    expect(w.findAll('.okf-step-validate__sug-row')).toHaveLength(3);
  });

  it('AC2: the accepted proposal shows Done and the rest still offer Accept', async () => {
    const proposals = [
      { to_concept_id: 'who-pen', label: 'PEN package' },
      { to_concept_id: 'who-tax', label: 'Tax filing' }
    ];
    const { w } = mountValidate({
      'okf/fetchValidation': reportThatClearsAfterFirstFetch(orphanIssue),
      'okf/suggestLinks': () => ({ ok: true, result: { concept_id: 'lonely', proposals } }),
      'okf/acceptLink': () => ({ ok: true, result: { success: true } })
    });
    await settle(w);
    await w.find('.okf-step-validate__issue-actions button').trigger('click');
    await settle(w);

    await w
      .findAll('button')
      .find((b) => b.text() === 'Accept')
      .trigger('click');
    await settle(w);

    // The "Done" affordance for an accepted proposal — built at the old :106,
    // then destroyed one interaction earlier by the nesting this story fixes.
    expect(w.text()).toContain('Done');
    expect(w.findAll('button').filter((b) => b.text() === 'Accept')).toHaveLength(1);
  });

  it('AC3: the remaining proposals are reachable without re-running Suggest links', async () => {
    const proposals = [
      { to_concept_id: 'who-pen', label: 'PEN package' },
      { to_concept_id: 'who-tax', label: 'Tax filing' }
    ];
    const { w, dispatched } = mountValidate({
      'okf/fetchValidation': reportThatClearsAfterFirstFetch(orphanIssue),
      'okf/suggestLinks': () => ({ ok: true, result: { concept_id: 'lonely', proposals } }),
      'okf/acceptLink': () => ({ ok: true, result: { success: true } })
    });
    await settle(w);
    await w.find('.okf-step-validate__issue-actions button').trigger('click');
    await settle(w);
    await w
      .findAll('button')
      .find((b) => b.text() === 'Accept')
      .trigger('click');
    await settle(w);

    // The "Suggest links" BUTTON lives on the orphan row, which is gone — so the
    // second proposal must be reachable from the panel that is left, WITHOUT
    // re-running the suggest call. Assert on the dispatches, not on text: the
    // panel heading reuses the 'Suggest links' label (same verb-phrase section
    // title as 'Cross-link topics' above it), so text is not the signal.
    expect(w.findAll('.okf-step-validate__issue-actions button')).toHaveLength(0);
    const remaining = w.findAll('button').find((b) => b.text() === 'Accept');
    expect(remaining).toBeTruthy();
    await remaining.trigger('click');
    await settle(w);

    const accepted = dispatched.filter((d) => d.type === 'okf/acceptLink');
    expect(accepted).toHaveLength(2);
    expect(accepted.map((d) => d.payload.toConceptId)).toEqual(['who-pen', 'who-tax']);
    // Exactly ONE suggest call — the remaining proposal cost nothing extra.
    expect(dispatched.filter((d) => d.type === 'okf/suggestLinks')).toHaveLength(1);
  });

  it('AC4: the citation wire note outlives the citation issue it clears', async () => {
    const { w } = mountValidate({
      'okf/fetchValidation': reportThatClearsAfterFirstFetch({
        type: 'citation',
        severity: 'warning',
        concept_id: null,
        title: 'Citations not linked to the Sources page',
        message: '3 page(s) cite documents but do not link to the Sources page.',
        remedy: 'Wire the Sources page.',
        citing_count: 3,
        hub_concept_id: null
      }),
      'okf/wireCitations': () => ({ ok: true, result: { wired: 3, hub_concept_id: 'sources', hub_created: true } })
    });
    await settle(w);
    const wireBtn = w.findAll('button').find((b) => b.text().includes('Create the Sources page'));
    expect(wireBtn).toBeTruthy();
    await wireBtn.trigger('click');
    await settle(w);

    // The citation issue clears once the hub exists...
    expect(w.findAll('.okf-step-validate__issue')).toHaveLength(0);
    // ...so a note nested in that row would report the success to nobody.
    expect(w.find('.okf-step-validate__wire-note').exists()).toBe(true);
    expect(w.text()).toContain('Created the Sources page and linked 3 page(s).');
  });
});

describe('OkfStepValidate — near-duplicate remedy (#1036 Class B)', () => {
  it('lists the members and deletes through the store action', async () => {
    const { w, dispatched } = mountValidate({
      'okf/fetchValidation': () =>
        Promise.resolve({
          ok: true,
          report: reportWith([
            {
              type: 'near_duplicate',
              severity: 'warning',
              concept_id: null,
              title: '5 near-identical pages',
              members: ['set-1', 'set-2', 'set-3', 'set-4', 'set-5'],
              message: 'near-identical content',
              remedy: 'Keep one copy and delete the others.'
            }
          ])
        })
    });
    await settle(w);
    expect(w.text()).toContain('Keep one copy — delete the rest.');
    expect(w.text()).toContain('set-3');
    const deleteBtns = w.findAll('button').filter((b) => b.text() === 'Delete');
    expect(deleteBtns.length).toBe(5);
    await deleteBtns[2].trigger('click');
    await settle(w);
    expect(dispatched.some((d) => d.type === 'okf/deleteConcept' && d.payload.conceptId === 'set-3')).toBe(true);
  });
});

describe('OkfStepValidate — citation hub wiring (#1036 Option 2)', () => {
  it('offers one-click create-and-wire when no hub exists, then refreshes', async () => {
    const { w, dispatched } = mountValidate({
      'okf/fetchValidation': () =>
        Promise.resolve({
          ok: true,
          report: reportWith([
            {
              type: 'citation',
              severity: 'warning',
              concept_id: null,
              title: 'Citations have no Sources page',
              message: '46 page(s) cite documents but do not link to the Sources page.',
              remedy: 'Create the Sources page.',
              citing_count: 46,
              hub_concept_id: null
            }
          ])
        }),
      'okf/wireCitations': () => ({ ok: true, result: { hub_concept_id: 'sources', hub_created: true, wired: 46 } })
    });
    await settle(w);
    const btn = w.findAll('button').find((b) => b.text().includes('Create the Sources page'));
    expect(btn).toBeTruthy();
    expect(btn.text()).toContain('46');
    await btn.trigger('click');
    await settle(w);
    expect(dispatched.some((d) => d.type === 'okf/wireCitations')).toBe(true);
    expect(w.text()).toContain('Created the Sources page and linked 46 page(s).');
  });

  it('offers link-to-existing when the bundle shipped its own sources page', async () => {
    const { w } = mountValidate({
      'okf/fetchValidation': () =>
        Promise.resolve({
          ok: true,
          report: reportWith([
            {
              type: 'citation',
              severity: 'warning',
              concept_id: null,
              title: 'Citations not linked',
              message: '12 page(s) cite documents.',
              remedy: 'Link them.',
              citing_count: 12,
              hub_concept_id: 'who-sources'
            }
          ])
        })
    });
    await settle(w);
    const btn = w.findAll('button').find((b) => b.text().includes('who-sources'));
    expect(btn).toBeTruthy();
    expect(btn.text()).toContain('12');
  });
});

// #1038: the PII vocabulary is 'clean' | 'hit' | 'unknown' — the panel used
// to filter 'flagged', a value that never occurs, so flagged pages were
// invisible in Step 7.
describe('OkfStepValidate — PII panel (#1038)', () => {
  const conceptsShape = () => ({
    ok: true,
    concepts: [
      { concept_id: 'hit-1', title: 'Flagged Page', pii_state: 'hit', index_status: 'parsed' },
      { concept_id: 'clean-1', title: 'Clean Page', pii_state: 'clean', index_status: 'parsed' },
      { concept_id: 'unknown-1', title: 'Unknown Page', pii_state: 'unknown', index_status: 'parsed' }
    ]
  });

  it('shows the remediation panel for pii_state=hit pages only', async () => {
    const { w } = mountValidate({
      'okf/fetchConcepts': conceptsShape,
      'okf/fetchValidation': () => Promise.resolve({ ok: true, report: reportWith([]) })
    });
    await settle(w);
    expect(w.find('.okf-step-validate__pii').exists()).toBe(true);
    expect(w.text()).toContain('Flagged Page');
    expect(w.vm.piiConcepts.map((c) => c.concept_id)).toEqual(['hit-1']);
    expect(w.text()).not.toContain('Clean Page');
    // the occurrences panel mounts for the selected hit concept
    expect(w.find('.pii-stub').exists()).toBe(true);
  });

  it('renders no PII panel when nothing was flagged', async () => {
    const { w } = mountValidate({
      'okf/fetchConcepts': () => ({
        ok: true,
        concepts: [{ concept_id: 'clean-1', title: 'Clean Page', pii_state: 'clean', index_status: 'parsed' }]
      }),
      'okf/fetchValidation': () => Promise.resolve({ ok: true, report: reportWith([]) })
    });
    await settle(w);
    expect(w.find('.okf-step-validate__pii').exists()).toBe(false);
  });
});

// #1039: merged conformance rows — identical findings across many pages
// collapse into one row of concept chips instead of N identical rows.
describe('OkfStepValidate — merged conformance rows (#1039)', () => {
  const conformanceIssue = (cid) => ({
    type: 'conformance',
    severity: 'warning',
    concept_id: cid,
    title: cid,
    code: 'UNPARSEABLE_STALE_AFTER',
    message: 'stale_after is not a YYYY-MM-DD date',
    remedy: 'Run Autocorrect (Step 8).'
  });

  it('merges same code+message into one row with a chip per page', async () => {
    const { w } = mountValidate({
      'okf/fetchValidation': () =>
        Promise.resolve({ ok: true, report: reportWith([conformanceIssue('a1'), conformanceIssue('a2')]) })
    });
    await settle(w);
    expect(w.vm.validationIssues).toHaveLength(1);
    expect(w.vm.validationIssues[0].concepts).toEqual(['a1', 'a2']);
    expect(w.text()).toContain('a1');
    expect(w.text()).toContain('a2');
    expect(w.text()).toContain('2 pages');
  });

  it('keeps distinct codes as separate rows', async () => {
    const other = { ...conformanceIssue('b1'), code: 'MISSING_TYPE', message: 'type missing' };
    const { w } = mountValidate({
      'okf/fetchValidation': () => Promise.resolve({ ok: true, report: reportWith([conformanceIssue('a1'), other]) })
    });
    await settle(w);
    expect(w.vm.validationIssues).toHaveLength(2);
  });
});

// #1039: the steward must SEE the duplicate content before deleting anything.
describe('OkfStepValidate — near-duplicate preview (#1039)', () => {
  const dupIssue = () => ({
    type: 'near_duplicate',
    severity: 'warning',
    concept_id: null,
    title: '2 near-identical pages',
    members: ['dup-a', 'dup-b'],
    message: 'near-identical content',
    remedy: 'Keep one copy and delete the others.'
  });

  it('fetches member bodies on toggle and renders them side by side', async () => {
    const fetched = [];
    const { w } = mountValidate({
      'okf/fetchValidation': () => Promise.resolve({ ok: true, report: reportWith([dupIssue()]) }),
      'okf/getConcept': (p) => {
        fetched.push(p.conceptId);
        return {
          ok: true,
          concept: { concept_id: p.conceptId, title: p.conceptId.toUpperCase(), body: 'BODY-OF-' + p.conceptId }
        };
      }
    });
    await settle(w);
    const previewBtn = w.findAll('button').find((b) => b.text() === 'Preview duplicates');
    expect(previewBtn).toBeTruthy();
    await previewBtn.trigger('click');
    await settle(w);
    await settle(w);
    expect(fetched.sort()).toEqual(['dup-a', 'dup-b']);
    expect(w.text()).toContain('BODY-OF-dup-a');
    expect(w.text()).toContain('First 1500 characters');
    // toggle closed
    const hideBtn = w.findAll('button').find((b) => b.text() === 'Hide preview');
    await hideBtn.trigger('click');
    await settle(w);
    expect(w.text()).not.toContain('BODY-OF-dup-a');
  });

  it('caps the preview at 5 members', async () => {
    const fetched = [];
    const issue = dupIssue();
    issue.members = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'];
    const { w } = mountValidate({
      'okf/fetchValidation': () => Promise.resolve({ ok: true, report: reportWith([issue]) }),
      'okf/getConcept': (p) => {
        fetched.push(p.conceptId);
        return { ok: true, concept: { concept_id: p.conceptId, title: p.conceptId, body: 'x' } };
      }
    });
    await settle(w);
    await w
      .findAll('button')
      .find((b) => b.text() === 'Preview duplicates')
      .trigger('click');
    await settle(w);
    await settle(w);
    expect(fetched).toHaveLength(5);
  });
});

describe('OkfStepValidate — the all-clear states it once (#2735)', () => {
  it('states the all-clear sentence exactly once on a clean repository', async () => {
    // The health block's headline and the paragraph under the issue list
    // both rendered translate('okf.validation.headline.ok') on a clean,
    // fully-scanned repository — the same translated sentence twice, one
    // screen apart. The headline carries it; nothing repeats it. split()
    // counts occurrences: one occurrence yields 2 parts.
    const { w } = mountValidate({ 'okf/fetchValidation': () => ({ ok: true, report: reportWith([]) }) });
    await settle(w);
    expect(w.text().split('Looks good. Nothing to fix.')).toHaveLength(2);
  });
});

describe('OkfStepValidate — a repository switch under the step (#2733)', () => {
  const r1Issue = {
    type: 'orphan',
    severity: 'warning',
    concept_id: 'lonely-r1',
    title: 'Page One',
    message: 'No page links to this concept.',
    remedy: 'Accept link suggestions.'
  };

  it('re-reads the report when the draft switches repository', async () => {
    // The wizard keys the step on the step index, so a draft that switches
    // repository keeps this step mounted: the panel must re-read everything
    // for the new repository instead of keeping the previous report.
    const reports = { r1: reportWith([r1Issue]), r2: reportWith([]) };
    const { w, dispatched } = mountValidate({
      'okf/fetchValidation': (repoId) => ({ ok: true, report: reports[repoId] })
    });
    await settle(w);
    expect(w.text()).toContain('Page One');
    await w.setProps({ draft: { repo_id: 'r2', concept_count: 10 } });
    await settle(w);
    expect(dispatched.some((d) => d.type === 'okf/fetchValidation' && d.payload === 'r2')).toBe(true);
    expect(w.text()).not.toContain('Page One');
    expect(w.text()).toContain('Looks good. Nothing to fix.');
  });

  it('renders no verdict of the previous repository while the new report loads', async () => {
    // The report and metrics are cleared BEFORE the new refresh starts, so
    // the health block cannot carry the previous repository's verdict across
    // the switch — not even for the moment the new report is in flight.
    let release;
    const gated = new Promise((r) => (release = r));
    const { w } = mountValidate({
      'okf/fetchValidation': (repoId) =>
        repoId === 'r2'
          ? gated.then(() => ({ ok: true, report: reportWith([]) }))
          : { ok: true, report: reportWith([r1Issue]) }
    });
    await settle(w);
    expect(w.find('.okf-step-validate__health').exists()).toBe(true);
    await w.setProps({ draft: { repo_id: 'r2', concept_count: 10 } });
    await w.vm.$nextTick();
    expect(w.find('.okf-step-validate__health').exists()).toBe(false);
    release();
    await gated;
    await settle(w);
    expect(w.find('.okf-step-validate__health').exists()).toBe(true);
    expect(w.text()).toContain('Looks good. Nothing to fix.');
  });

  it('clears the per-repo panels the previous repository left mounted', async () => {
    // The PII panel and the bulk-dedup card render OUTSIDE the issue list's
    // loading gate: a switch that clears only the report leaves the previous
    // repository's flagged pages standing under the new one.
    const { w } = mountValidate({
      'okf/fetchConcepts': () => ({
        ok: true,
        concepts: [{ concept_id: 'hit-1', title: 'Flagged Page', pii_state: 'hit', index_status: 'parsed' }]
      }),
      'okf/fetchValidation': () => ({ ok: true, report: reportWith([]) })
    });
    await settle(w);
    expect(w.find('.okf-step-validate__pii').exists()).toBe(true);
    await w.setProps({ draft: { repo_id: 'r2', concept_count: 10 } });
    await w.vm.$nextTick();
    expect(w.find('.okf-step-validate__pii').exists()).toBe(false);
    expect(w.text()).not.toContain('Flagged Page');
  });

  it('renders no previous-repository index-failed row when the draft loses its repository', async () => {
    // Edge of the same defect: with no repo_id the refresh has nothing to
    // fetch and releases the loading flag immediately — the issue list then
    // renders from the STALE indexFailed of the previous repository.
    const { w } = mountValidate({
      'okf/fetchConcepts': () => ({
        ok: true,
        concepts: [{ concept_id: 'broken-1', title: 'Broken Page', pii_state: 'clean', index_status: 'failed' }]
      }),
      'okf/fetchValidation': () => ({ ok: true, report: reportWith([]) })
    });
    await settle(w);
    expect(w.text()).toContain('Re-index failed');
    await w.setProps({ draft: { concept_count: 10 } });
    await settle(w);
    expect(w.text()).not.toContain('Re-index failed');
    expect(w.text()).not.toContain('broken-1');
  });

  it('drops the previous repository proposal panel on a switch', async () => {
    // The proposal panel lives OUTSIDE the cleared issue list and survives
    // refresh(): a switch that does not clear it leaves r1's proposals under
    // r2 — and accepting one dispatches r2's repo id with r1's concept ids.
    const reports = {
      r1: reportWith([r1Issue]),
      r2: reportWith([])
    };
    const { w } = mountValidate({
      'okf/fetchValidation': (repoId) => ({ ok: true, report: reports[repoId] }),
      'okf/suggestLinks': () => ({
        ok: true,
        result: { concept_id: 'lonely-r1', proposals: [{ to_concept_id: 'who-pen', label: 'PEN package' }] }
      })
    });
    await settle(w);
    await w.find('.okf-step-validate__issue-actions button').trigger('click');
    await settle(w);
    expect(w.text()).toContain('PEN package');
    await w.setProps({ draft: { repo_id: 'r2', concept_count: 10 } });
    await settle(w);
    expect(w.text()).not.toContain('PEN package');
    expect(w.vm.suggestion).toBe(null);
  });

  it('a suggestLinks result that lands after a switch writes nothing', async () => {
    let releaseSuggest;
    const gatedSuggest = new Promise((r) => (releaseSuggest = r));
    const reports = {
      r1: reportWith([r1Issue]),
      r2: reportWith([])
    };
    const { w } = mountValidate({
      'okf/fetchValidation': (repoId) => ({ ok: true, report: reports[repoId] }),
      'okf/suggestLinks': () =>
        gatedSuggest.then(() => ({
          ok: true,
          result: { concept_id: 'lonely-r1', proposals: [{ to_concept_id: 'who-pen', label: 'PEN package' }] }
        }))
    });
    await settle(w);
    const pending = w.vm.onSuggestLinks('lonely-r1');
    await w.vm.$nextTick();
    await w.setProps({ draft: { repo_id: 'r2', concept_count: 10 } });
    releaseSuggest();
    await gatedSuggest;
    await pending;
    await settle(w);
    expect(w.vm.suggestion).toBe(null);
    expect(w.vm.suggestBusy).toBe(false);
    expect(w.text()).not.toContain('PEN package');
  });

  it('a wireCitations result that lands after a switch leaves no note', async () => {
    let releaseWire;
    const gatedWire = new Promise((r) => (releaseWire = r));
    const { w } = mountValidate({
      'okf/fetchValidation': () =>
        Promise.resolve({
          ok: true,
          report: reportWith([
            {
              type: 'citation',
              severity: 'warning',
              concept_id: null,
              title: 'Citations not linked',
              message: '3 page(s) cite documents.',
              remedy: 'Wire the Sources page.',
              citing_count: 3,
              hub_concept_id: null
            }
          ])
        }),
      'okf/wireCitations': () =>
        gatedWire.then(() => ({ ok: true, result: { wired: 3, hub_concept_id: 'sources', hub_created: true } }))
    });
    await settle(w);
    const wireBtn = w.findAll('button').find((b) => b.text().includes('Create the Sources page'));
    await wireBtn.trigger('click');
    await w.vm.$nextTick();
    await w.setProps({ draft: { repo_id: 'r2', concept_count: 10 } });
    releaseWire();
    await gatedWire;
    await settle(w);
    expect(w.vm.wireNote).toBe('');
    expect(w.vm.wireBusy).toBe(false);
    expect(w.text()).not.toContain('Created the Sources page');
  });

  it('a switch under an in-flight delete re-arms the new repository rows (#2796)', async () => {
    // The delete flag belongs to the repository the delete was asked on: the
    // watch reset must clear it on a switch, so the NEW repository's same-id
    // row never renders disabled under a stale delete.
    let releaseDelete;
    const gatedDelete = new Promise((r) => (releaseDelete = r));
    const dupIssue = (members) => ({
      type: 'near_duplicate',
      severity: 'warning',
      concept_id: null,
      title: 'near-identical pages',
      members,
      message: 'near-identical content',
      remedy: 'Keep one copy and delete the others.'
    });
    const { w } = mountValidate({
      'okf/fetchValidation': (repoId) => ({
        ok: true,
        report: reportWith([dupIssue(repoId === 'r2' ? ['dup-1', 'dup-9'] : ['dup-1', 'dup-2'])])
      }),
      'okf/deleteConcept': () => gatedDelete.then(() => ({ ok: true }))
    });
    await settle(w);
    const staleDelete = w.vm.onDeleteConcept('dup-1');
    await w.vm.$nextTick();
    expect(w.vm.deleting).toBe('dup-1');
    await w.setProps({ draft: { repo_id: 'r2', concept_count: 10 } });
    await w.vm.$nextTick();
    expect(w.vm.deleting).toBe(null);
    releaseDelete();
    await staleDelete;
    await settle(w);
    expect(w.vm.deleting).toBe(null);
    // the new repository's row is clickable again
    const deleteBtns = w.findAll('button').filter((b) => !b.attributes('disabled'));
    expect(deleteBtns.some((b) => b.text() === 'Delete')).toBe(true);
  });

  it('a stale delete resolving after the switch does not clear the new delete flag (#2796)', async () => {
    // r1's delete resolves while r2's same-id delete is in flight: the stale
    // finally must not lower r2's flag — the double-click guard survives.
    const releases = {};
    const dupIssue = {
      type: 'near_duplicate',
      severity: 'warning',
      concept_id: null,
      title: 'dups',
      members: ['dup-1', 'dup-2'],
      message: '',
      remedy: ''
    };
    const { w } = mountValidate({
      'okf/fetchValidation': () => ({ ok: true, report: reportWith([dupIssue]) }),
      'okf/deleteConcept': (p) => new Promise((r) => (releases[p.repoId] = r)).then(() => ({ ok: true }))
    });
    await settle(w);
    const staleDelete = w.vm.onDeleteConcept('dup-1');
    await w.vm.$nextTick();
    await w.setProps({ draft: { repo_id: 'r2', concept_count: 10 } });
    await w.vm.$nextTick();
    const liveDelete = w.vm.onDeleteConcept('dup-1');
    await w.vm.$nextTick();
    expect(w.vm.deleting).toBe('dup-1');
    releases.r1();
    await staleDelete;
    await w.vm.$nextTick();
    // the stale delete's finally must not clear the LIVE delete's flag
    expect(w.vm.deleting).toBe('dup-1');
    releases.r2();
    await liveDelete;
    await settle(w);
    expect(w.vm.deleting).toBe(null);
  });

  it('a preview that loads after a switch never renders another repository pages', async () => {
    // The narrow race: the old repository's preview load is still in flight,
    // the curator switches, and opens the new repository's own preview — the
    // old flow's late previewMembers write must not park the OLD page bodies
    // under the NEW repository's preview panes.
    let releaseOld;
    const gatedOld = new Promise((r) => (releaseOld = r));
    let conceptCalls = 0;
    const dupIssue = (members) => ({
      type: 'near_duplicate',
      severity: 'warning',
      concept_id: null,
      title: 'near pages',
      members,
      message: 'near-identical content',
      remedy: 'Keep one copy and delete the rest.'
    });
    const reports = {
      r1: reportWith([dupIssue(['dup-a', 'dup-b'])]),
      r2: reportWith([dupIssue(['other-1', 'other-2'])])
    };
    const { w } = mountValidate({
      'okf/fetchValidation': (repoId) => ({ ok: true, report: reports[repoId] }),
      'okf/getConcept': () => {
        conceptCalls += 1;
        if (conceptCalls <= 2)
          return gatedOld.then(() => ({
            ok: true,
            concept: { concept_id: 'dup-a', title: 'dup-a', body: 'OLD-REPO-BODY' }
          }));
        return { ok: true, concept: { concept_id: 'other-1', title: 'other-1', body: 'NEW-REPO-BODY' } };
      }
    });
    await settle(w);
    const oldBtn = w.findAll('button').find((b) => b.text() === 'Preview duplicates');
    await oldBtn.trigger('click');
    await w.vm.$nextTick();
    await w.setProps({ draft: { repo_id: 'r2', concept_count: 10 } });
    await settle(w);
    const newBtn = w.findAll('button').find((b) => b.text() === 'Preview duplicates');
    await newBtn.trigger('click');
    await settle(w);
    await settle(w);
    expect(w.text()).toContain('NEW-REPO-BODY');
    // the old load then lands — it must not overwrite the new preview
    releaseOld();
    await gatedOld;
    await settle(w);
    expect(w.text()).not.toContain('OLD-REPO-BODY');
    expect(w.text()).toContain('NEW-REPO-BODY');
  });

  it('a switch that empties the draft clears the frozen banner', async () => {
    // A draft that loses its repo_id makes refresh() return before it
    // recomputes frozenAt: the previous repository's frozen banner (and the
    // action panels it suppresses) would survive the switch permanently.
    const { w } = mountValidate(
      { 'okf/fetchValidation': () => ({ ok: true, report: reportWith([]) }) },
      { repo_id: 'r1', lifecycle_state: 'publish', version: 3 }
    );
    await settle(w);
    expect(w.find('.okf-step-validate__frozen').exists()).toBe(true);
    await w.setProps({ draft: { concept_count: 10 } });
    await settle(w);
    expect(w.find('.okf-step-validate__frozen').exists()).toBe(false);
  });
});

describe('OkfStepValidate — refresh ordering (#2734)', () => {
  const staleIssue = {
    type: 'orphan',
    severity: 'warning',
    concept_id: 'stale',
    title: 'Stale Page',
    message: 'No page links to this concept.',
    remedy: 'Accept link suggestions.'
  };

  it('drops a superseded refresh that resolves after a newer one', async () => {
    // The mounted refresh is still in flight when a newer refresh fires (the
    // same unawaited call a remedy handler makes) and completes first with
    // the cured report. When the earlier refresh then resolves, its writes
    // must be dropped: the panel keeps the cured report instead of flashing
    // the pre-cure issues back.
    let releaseStale;
    const stale = new Promise((r) => (releaseStale = r));
    let calls = 0;
    const { w } = mountValidate({
      'okf/fetchValidation': () => {
        calls += 1;
        if (calls === 1) return stale.then(() => ({ ok: true, report: reportWith([staleIssue]) }));
        return Promise.resolve({ ok: true, report: reportWith([]) });
      }
    });
    await settle(w);
    expect(w.find('.okf-step-validate__health').exists()).toBe(false);
    const second = w.vm.refresh();
    await second;
    await settle(w);
    expect(w.text()).not.toContain('Stale Page');
    releaseStale();
    await stale;
    await settle(w);
    expect(w.text()).not.toContain('Stale Page');
    expect(w.text()).toContain('Looks good. Nothing to fix.');
  });

  it('a refresh that resolves after unmount writes nothing', async () => {
    let release;
    const gated = new Promise((r) => (release = r));
    const { w } = mountValidate({
      'okf/fetchValidation': () => gated.then(() => ({ ok: true, report: reportWith([staleIssue]) }))
    });
    w.unmount();
    release();
    await gated;
    await w.vm.$nextTick();
    await new Promise((r) => setTimeout(r, 0));
    expect(w.vm.report).toBe(null);
  });
});
