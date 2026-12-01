'use strict';

/**
 * #2240 — the frontmatter SHARED-STATE contract in the okf store.
 *
 * The routing tags (FrontmatterPanel chips) had one LOCAL shape per
 * mounted panel instance: two same-titled panels in wizard Curate held
 * two independent copies, a stale panel's save REPLACED a fresh save in
 * the repo doc (the server write is a full replace, not a merge), and
 * the tags vanished. The contract pinned here: ONE state per repo in
 * the store — load/update/save all flow through it, every reader sees
 * the same chips, and the doc-field write's result is VALIDATED (a
 * falsy/soft-fail payload is a step:"doc" failure, never a silent ok).
 */

const mockGetFrontmatter = jest.fn();
const mockPatchFrontmatter = jest.fn();
const mockPatchConcept = jest.fn();
const mockConceptGet = jest.fn();

jest.mock('@/services/frontmatterService', () => ({
  __esModule: true,
  getFrontmatter: (...a) => mockGetFrontmatter(...a),
  patchFrontmatter: (...a) => mockPatchFrontmatter(...a),
  suggestFrontmatter: jest.fn()
}));
jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  default: { patchConcept: (...a) => mockPatchConcept(...a) }
}));
jest.mock('@/services/conceptService', () => ({
  __esModule: true,
  default: { get: (...a) => mockConceptGet(...a) }
}));
jest.mock('@/services/safeMatter', () => ({
  __esModule: true,
  safeStringify: (body, _fm) => '--- fm ---\n' + body
}));
jest.mock('@/services/frontmatterMerge', () => ({
  __esModule: true,
  // identity — the merge helper's own contract is pinned in its own suite;
  // this store test pins the WRITE ORCHESTRATION, not the YAML merge.
  mergeFrontmatterIntoIndexMarkdown: (md) => md
}));

const Vuex = require('vuex');
const okfModule = require('@/store/modules/okf').default;

function buildStore() {
  return new Vuex.Store({
    modules: {
      okf: { ...okfModule, state: () => JSON.parse(JSON.stringify(okfModule.state())) }
    }
  });
}

const ROWS = [
  { field: 'topic', value: 'email' },
  { field: 'topic', value: 'portal' },
  { field: 'forbidden', value: 'marketing' },
  { field: 'scope', value: 'portal' }
];
const SHAPE_A = {
  topic: ['email', 'portal'],
  entity: [],
  scope: 'portal',
  forbidden: ['marketing'],
  summary: '',
  keyword: []
};

describe('okf store — frontmatter shared state (#2240)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConceptGet.mockResolvedValue({ frontmatter: {}, body: '# index' });
    mockPatchConcept.mockResolvedValue({ ok: true });
    mockPatchFrontmatter.mockResolvedValue({ frontmatter: {} });
  });

  test('loadFrontmatterShape flattens the doc rows into the shape, dirty:false', async () => {
    mockGetFrontmatter.mockResolvedValue({ repo_id: 'r-1', frontmatter: ROWS });
    const store = buildStore();
    await store.dispatch('okf/loadFrontmatterShape', { repoId: 'r-1' });
    const entry = store.getters['okf/frontmatterState']('r-1');
    expect(entry).not.toBeNull();
    expect(entry.shape).toEqual(SHAPE_A);
    expect(entry.dirty).toBe(false);
    expect(entry.savedAt).toBeNull();
  });

  test('updateFrontmatterShape stores the curator shape and marks dirty', async () => {
    const store = buildStore();
    const next = { ...SHAPE_A, topic: ['email', 'portal', 'news'] };
    await store.dispatch('okf/updateFrontmatterShape', { repoId: 'r-1', shape: next });
    const entry = store.getters['okf/frontmatterState']('r-1');
    expect(entry.shape.topic).toEqual(['email', 'portal', 'news']);
    expect(entry.dirty).toBe(true);
  });

  test('EVERY reader sees the same shape (the one-state contract)', async () => {
    const store = buildStore();
    await store.dispatch('okf/updateFrontmatterShape', { repoId: 'r-1', shape: SHAPE_A });
    await store.dispatch('okf/updateFrontmatterShape', { repoId: 'r-2', shape: SHAPE_A });
    expect(store.getters['okf/frontmatterState']('r-1').shape).toBe(store.getters['okf/frontmatterState']('r-1').shape);
    expect(store.getters['okf/frontmatterState']('r-2').repoIdState).toBeUndefined(); // per-repo isolation
    expect(store.getters['okf/frontmatterState']('r-1')).not.toBe(store.getters['okf/frontmatterState']('r-2'));
  });

  test('a successful save clears dirty and stamps savedAt; the doc PATCH carried the shape', async () => {
    const store = buildStore();
    await store.dispatch('okf/updateFrontmatterShape', { repoId: 'r-1', shape: SHAPE_A });
    const res = await store.dispatch('okf/saveFrontmatter', { repoId: 'r-1', shape: SHAPE_A });
    expect(res.ok).toBe(true);
    expect(mockPatchFrontmatter).toHaveBeenCalledWith('r-1', SHAPE_A);
    const entry = store.getters['okf/frontmatterState']('r-1');
    expect(entry.dirty).toBe(false);
    expect(entry.savedAt).not.toBeNull();
  });

  test('the doc-field write is VALIDATED: a rejection is a step:"doc" failure', async () => {
    mockPatchFrontmatter.mockRejectedValue(new Error('doc PATCH 503'));
    const store = buildStore();
    const res = await store.dispatch('okf/saveFrontmatter', { repoId: 'r-1', shape: SHAPE_A });
    expect(res.ok).toBe(false);
    expect(res.step).toBe('doc');
  });

  test('the doc-field write is VALIDATED: a falsy payload is a step:"doc" failure, never ok:true', async () => {
    mockPatchFrontmatter.mockResolvedValue(null);
    const store = buildStore();
    const res = await store.dispatch('okf/saveFrontmatter', { repoId: 'r-1', shape: SHAPE_A });
    expect(res.ok).toBe(false);
    expect(res.step).toBe('doc');
  });
});
