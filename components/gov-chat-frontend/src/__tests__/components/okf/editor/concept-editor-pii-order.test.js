'use strict';

/**
 * #2242 — the markdown viewer/editor renders ABOVE the PII
 * (flagged-entities) panel, in ALL contexts (wizard embeds + the standalone
 * editor). The template had OkfPiiOccurrences BEFORE the markdown editor —
 * the panel sat on top of the document the curator was reading.
 *
 * Pinned at the OWNER boundary: the rendered DOM order of the two panes.
 */

const mockGetConcept = jest.fn();

jest.mock('@/services/frontmatterService', () => ({
  __esModule: true,
  getFrontmatter: jest.fn().mockResolvedValue({ repo_id: 'r-1', frontmatter: [] }),
  patchFrontmatter: jest.fn().mockResolvedValue({}),
  suggestFrontmatter: jest.fn()
}));
jest.mock('@/services/studioService', () => ({
  __esModule: true,
  default: {
    saveDraft: jest.fn().mockRejectedValue({ status: 404 }),
    getDraft: jest.fn().mockRejectedValue({ status: 404 })
  }
}));
jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => jest.fn().mockResolvedValue({ ok: true }) })
}));
jest.mock('@/services/crawlerToOkfService', () => ({
  __esModule: true,
  default: { convertCrawlToOkf: jest.fn() }
}));
jest.mock('@/services/conceptService', () => ({
  __esModule: true,
  default: {
    listForRepo: jest.fn().mockResolvedValue([]),
    get: (...a) => mockGetConcept(...a),
    update: jest.fn()
  }
}));
jest.mock('@/services/okfRepoOps', () => ({
  __esModule: true,
  ...jest.requireActual('@/services/okfRepoOps'),
  default: new Proxy({}, { get: () => jest.fn().mockResolvedValue({}) })
}));
jest.mock('@/services/headTestService', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => jest.fn().mockResolvedValue({}) })
}));
jest.mock('@/services/ragasService', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => jest.fn().mockResolvedValue({}) })
}));
jest.mock('@/services/modelConfigService', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => jest.fn().mockResolvedValue({}) })
}));

const Vuex = require('vuex');
const { mount } = require('@vue/test-utils');
const okfModule = require('@/store/modules/okf').default;
const ConceptEditor = require('@/components/okf/editor/ConceptEditor.vue').default;

function buildStore() {
  return new Vuex.Store({
    modules: { okf: { ...okfModule, state: () => JSON.parse(JSON.stringify(okfModule.state())) } }
  });
}

describe('ConceptEditor — the markdown sits ABOVE the PII panel (#2242)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // the SERVICE returns the row (the store action wraps it in {ok, concept})
    mockGetConcept.mockResolvedValue({
      concept_id: 'c-1',
      title: 'Doc',
      frontmatter: { type: 'topic' },
      body: 'Hello',
      pii_state: 'hit'
    });
  });

  test('in the rendered DOM the markdown editor precedes the PII panel', async () => {
    const w = mount(ConceptEditor, {
      global: {
        plugins: [buildStore()],
        stubs: {
          DsOkfMarkdownEditor: { template: '<div data-test="md-editor" />' },
          OkfPiiOccurrences: { template: '<div data-test="pii-panel" />' },
          DsButton: true,
          DsInput: true,
          DsSelect: true,
          DsTag: true,
          DsSpinner: true,
          DsInfoTip: true,
          DsPill: true,
          DsProgress: true,
          DsStatusTag: true,
          OkfAutocorrectPanel: true
        }
      },
      props: { repoId: 'r-1', conceptId: 'c-1' }
    });
    await new Promise((r) => setTimeout(r, 0));
    const html = w.html();
    const md = html.indexOf('data-test="md-editor"');
    const pii = html.indexOf('data-test="pii-panel"');
    expect(md).toBeGreaterThan(-1);
    expect(pii).toBeGreaterThan(-1);
    expect(md).toBeLessThan(pii);
    w.unmount();
  });
});

// #2242 follow-up — the shrink guard jsdom cannot exercise: the stacked
// blocks must refuse to shrink inside a bounded scroll container, or the
// markdown editor's overflow:hidden clips its own preview pane (the
// toolbar-only + PII-below screenshot regression). jsdom computes no
// flex-shrink geometry, so this source contract is the only guard.
describe('ConceptEditor — the shrink guard (#2242 follow-up)', () => {
  test('every stacked block refuses to shrink in a bounded center pane', () => {
    const src = require('fs').readFileSync(require.resolve('@/components/okf/editor/ConceptEditor.vue'), 'utf8');
    expect(src).toContain('flex-shrink: 0');
    expect(src).toMatch(/\.okf-ce > \*[\s\S]{0,80}flex-shrink: 0/);
  });
});
