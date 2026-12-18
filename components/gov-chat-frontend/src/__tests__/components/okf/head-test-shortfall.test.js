'use strict';

/**
 * #2173 — the panel side of the generation tally: a suite minted SHORT of
 * the requested positives says so (the live 2026-11-25 incident showed a
 * 24-of-25 suite with no signal anywhere). The server carries
 * payload.generation; the dialog renders the shortfall beside the suite.
 */

const { mount } = require('@vue/test-utils');

jest.mock('@/services/headTestService', () => ({
  default: {
    runSuite: jest.fn(),
    getRun: jest.fn(),
    getSuite: jest.fn(),
    listRuns: jest.fn()
  }
}));
jest.mock('oidc-client-ts', () => ({ UserManager: jest.fn() }));

const OkfTestingLabDialog = require('@/components/okf/editor/TestingLabDialog.vue').default;

const REPO = {
  repo_id: 'r-1',
  name: 'Test repo',
  head: { vector: { tags: [] }, updated_at: '2026-01-01T00:00:00Z' }
};

function fakeStore() {
  return {
    getters: { 'okf/isExpert': false },
    dispatch: () => Promise.resolve({ ok: true, result: null, runs: [] })
  };
}

function mountDialog(props = {}) {
  return mount(OkfTestingLabDialog, {
    global: {
      mocks: { $store: fakeStore() },
      stubs: {
        DsDialog: { template: '<div><slot /></div>' },
        DsTabs: { template: '<div><slot /></div>' },
        DsInfoTip: true,
        DsSpinner: true
      }
    },
    props: { visible: true, repo: REPO, ...props }
  });
}

describe('TestingLabDialog — #2173 the generation shortfall is visible', () => {
  it('renders the shortfall when the record says kept < requested', async () => {
    const w = mountDialog({ initialTab: 'suites' });
    await w.vm.$nextTick();
    w.vm.suite = {
      suite_key: 's1',
      payload: {
        positive: [
          { query: 'q1', kind: 'positive' },
          { query: 'q2', kind: 'positive' }
        ],
        negative: [],
        generation: {
          requested: { positive: 3, negative: 0 },
          kept: { positive: 2, negative: 0, boundary_migrated: 0 },
          discarded_invalid: 0,
          stalled: true,
          calls: 2
        }
      }
    };
    await w.vm.$nextTick();
    const text = w.element.textContent || '';
    expect(text).toContain('2 of 3');
  });

  it('the stalled variant renders the TRANSLATED stalled sentence — no hardcoded English suffix', async () => {
    const w = mountDialog({ initialTab: 'suites' });
    await w.vm.$nextTick();
    w.vm.suite = {
      suite_key: 's4',
      payload: {
        positive: [{ query: 'q1', kind: 'positive' }],
        negative: [],
        generation: {
          requested: { positive: 3 },
          kept: { positive: 1 },
          stalled: true,
          calls: 2
        }
      }
    };
    await w.vm.$nextTick();
    const text = w.element.textContent || '';
    expect(text).toContain('1 of 3');
    // the stalled sentence is its OWN translated key — the old
    // hardcoded ' mid-generation' suffix would mix languages in the
    // 13 non-English UIs (exactly when a stalled shortfall is read)
    expect(text).toContain('stalled mid-generation');
  });

  it('renders nothing when the tally is satisfied (or absent — legacy suites)', async () => {
    const w = mountDialog({ initialTab: 'suites' });
    await w.vm.$nextTick();
    w.vm.suite = {
      suite_key: 's2',
      payload: {
        positive: [{ query: 'q1', kind: 'positive' }],
        negative: [],
        generation: { requested: { positive: 1 }, kept: { positive: 1 }, stalled: false, calls: 1 }
      }
    };
    await w.vm.$nextTick();
    expect(w.element.textContent || '').not.toContain('of 1 positives');
    // legacy suite: no generation block at all
    w.vm.suite = { suite_key: 's3', payload: { positive: [], negative: [] } };
    await w.vm.$nextTick();
    expect(w.vm.suiteShortfall).toBeNull();
  });
});

describe('TestingLabDialog — #2476 an ABORTED generation reads as FAILED', () => {
  it('renders the FAILED banner with the error class and the guidance', async () => {
    const w = mountDialog({ initialTab: 'suites' });
    await w.vm.$nextTick();
    w.vm.suite = {
      suite_key: 's5',
      payload: {
        positive: [],
        negative: [],
        generation: {
          requested: { positive: 50 },
          kept: { positive: 0 },
          discarded_invalid: 0,
          stalled: false,
          aborted: true,
          error: 'timeout: timeout of 60000ms exceeded',
          guidance: 'Retry generation once the model endpoint is less loaded. Do NOT retry in a tight loop.',
          status: 'failed',
          calls: 1
        }
      }
    };
    await w.vm.$nextTick();
    const text = w.element.textContent || '';
    expect(text).toContain('FAILED');
    expect(text).toContain('timeout of 60000ms exceeded');
    expect(text).toContain('Retry generation once the model endpoint is less loaded');
  });

  it('a clean generation renders no failure banner (the banner is abort-only)', async () => {
    const w = mountDialog({ initialTab: 'suites' });
    await w.vm.$nextTick();
    w.vm.suite = {
      suite_key: 's6',
      payload: {
        positive: [{ query: 'q1', kind: 'positive' }],
        negative: [],
        generation: { requested: { positive: 1 }, kept: { positive: 1 }, stalled: false, aborted: false, calls: 1 }
      }
    };
    await w.vm.$nextTick();
    expect(w.vm.suiteGenerationFailure).toBeNull();
    expect(w.element.textContent || '').not.toContain('FAILED');
  });

  it('an error containing $-patterns interpolates VERBATIM (replacer function, not value)', async () => {
    const w = mountDialog({ initialTab: 'suites' });
    await w.vm.$nextTick();
    w.vm.suite = {
      suite_key: 's7',
      payload: {
        positive: [],
        negative: [],
        generation: {
          requested: { positive: 5 },
          kept: { positive: 0 },
          stalled: false,
          aborted: true,
          error: 'a$&b — ECONNABORTED',
          guidance: 'g',
          calls: 1
        }
      }
    };
    await w.vm.$nextTick();
    const text = w.element.textContent || '';
    // String.prototype.replace treats $&$ in the VALUE as the matched
    // substring — an error class carrying $&$ rendered as the placeholder
    // text itself. The replacer must be a function.
    expect(text).toContain('a$&b — ECONNABORTED');
    expect(text).not.toContain('{error}');
  });

  it('a FAILED generation is badged in the Saved-suites list (the list cannot offer it as valid)', async () => {
    const w = mountDialog({ initialTab: 'suites' });
    await w.vm.$nextTick();
    w.vm.savedSuites = [
      {
        _key: 's9',
        name: 'hollow',
        created_at: '2026-12-09T00:00:00Z',
        positives: 0,
        negatives: 15,
        generation_status: 'failed'
      },
      {
        _key: 's10',
        name: 'clean',
        created_at: '2026-12-09T00:00:00Z',
        positives: 12,
        negatives: 8,
        generation_status: null
      }
    ];
    await w.vm.$nextTick();
    // The hollow row (0 positives) rides a FAILED badge — the list can no
    // longer offer it as a valid-looking suite.
    expect(w.element.textContent || '').toContain('FAILED');
  });
});
