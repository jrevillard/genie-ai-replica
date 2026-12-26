'use strict';

/**
 * #2276 Req2 — the Lab guide (the RagasGuideDialog idiom): chapters for the
 * workflow order, the evaluation context, the pairing tiers, the RAGAS data
 * dependency, the superadmin powers and the re-run rules.
 */

const { mount } = require('@vue/test-utils');
const OkfLabGuideDialog = require('@/components/okf/editor/LabGuideDialog.vue').default;
// translateMixin resolves through the injected $tm global property — seed it
// with the REAL en locale (the ragas-guide.test.js harness pattern).
const en = require('@/i18n/locales/en.js').default;
const { rawTm } = require('../../helpers/realI18n');

function mountGuide() {
  return mount(OkfLabGuideDialog, {
    global: {
      mocks: { $i18n: { locale: 'en' }, $tm: rawTm(en) },
      stubs: {
        DsDialog: { template: '<div><slot /></div>' },
        DsTabs: { template: '<div><slot /></div>' },
        DsCard: { template: '<div><slot /></div>' },
        DsPill: true,
        DsTable: true
      }
    },
    props: { visible: true }
  });
}

describe('#2276 — the Lab guide', () => {
  it('renders six chapters covering the required topics, in workflow order', () => {
    const w = mountGuide();
    const keys = w.vm.chapters.map((c) => c.key);
    expect(keys).toEqual(['workflow', 'context', 'pairing', 'ragas', 'superadmin', 'rerun']);
    for (const ch of w.vm.chapters) {
      expect(ch.title).toBeTruthy();
      expect(ch.intro).toBeTruthy();
      expect(ch.do.length).toBeGreaterThanOrEqual(3);
      expect(ch.dont.length).toBeGreaterThanOrEqual(2);
      expect(ch.expect).toBeTruthy();
    }
  });

  it('the pairing chapter names comparable:false, skip-with-reason and the flag outcomes', () => {
    const w = mountGuide();
    const pairing = w.vm.chapters.find((c) => c.key === 'pairing');
    const all = pairing.do.concat(pairing.dont, [pairing.expect]).join(' ');
    expect(all).toMatch(/comparable/i);
    expect(all).toMatch(/skip/i);
    expect(all).toMatch(/carrier/i);
  });

  it('the RAGAS chapter names pool_evaporated and the ingest dependency', () => {
    const w = mountGuide();
    const ragas = w.vm.chapters.find((c) => c.key === 'ragas');
    const all = ragas.do.concat(ragas.dont, [ragas.expect]).join(' ');
    expect(all).toMatch(/pool_evaporated/i);
    expect(all).toMatch(/ingest/i);
  });

  it('the superadmin chapter names the two powers and who holds them', () => {
    const w = mountGuide();
    const sa = w.vm.chapters.find((c) => c.key === 'superadmin');
    const all = [sa.intro].concat(sa.do, sa.dont, [sa.expect]).join(' ');
    expect(all).toMatch(/context/i);
    expect(all).toMatch(/cross-context|cross context/i);
    expect(all).toMatch(/tools-admin|wildcard/i);
  });

  it('#2302 — the superadmin chapter names eval-tuning-admins and the non-transfer rule', () => {
    const w = mountGuide();
    const sa = w.vm.chapters.find((c) => c.key === 'superadmin');
    const all = [sa.intro].concat(sa.do, sa.dont, [sa.expect]).join(' ');
    expect(all).toMatch(/eval-tuning-admins/);
    expect(all).toMatch(/declared groups|declared group/i);
  });
});
