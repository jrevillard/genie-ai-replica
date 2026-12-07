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
