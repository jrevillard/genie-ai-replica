// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2843 — the operation-wait overlay's failure line renders
// `lastFailure.message` through translateLabError: an okf.labErrors.* KEY
// translates to the locale, a raw English literal stays English on every
// UI language. The dedupAnalyze producers were migrated onto the
// LAB_ERROR_KEYS registry (#2786); the OTHER wait.fail producers kept
// authoring English fallback literals beside a translated dedup sentence.
// This file owns the emission side: each remaining producer, driving the
// REAL operationWaitService (no mock — the same registry the overlay
// subscribes to), must fail its op with a labErrors KEY whenever the
// store authors the message (the `|| fallback` arm), and pass a SERVER
// message through verbatim.
//
// The okf-laberrors-contract walk cannot catch this regression: it owns
// the keys that ARE authored — a producer reverting to a literal authors
// no key and slips past it silently.

const mockList = jest.fn();
const mockListForRepo = jest.fn();
const mockDedupPrune = jest.fn();
const mockGenerateSuite = jest.fn();
const mockGetSuite = jest.fn();
const mockPollJob = jest.fn();
const mockStartTopicLinks = jest.fn();

jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  default: {
    list: (...a) => mockList(...a),
    dedupPrune: (...a) => mockDedupPrune(...a),
    startTopicLinks: (...a) => mockStartTopicLinks(...a),
    get: jest.fn()
  }
}));
jest.mock('@/services/conceptService', () => ({
  __esModule: true,
  default: { listForRepo: (...a) => mockListForRepo(...a) }
}));
jest.mock('@/services/ragasService', () => ({
  __esModule: true,
  default: {
    generateSuite: (...a) => mockGenerateSuite(...a),
    getSuite: (...a) => mockGetSuite(...a)
  }
}));
jest.mock('@/services/pollJob', () => ({
  __esModule: true,
  pollJob: (...a) => mockPollJob(...a)
}));
jest.mock('@/services/studioService', () => ({
  __esModule: true,
  default: { saveDraft: jest.fn(), getDraft: jest.fn() }
}));
jest.mock('@/services/crawlerToOkfService', () => ({
  __esModule: true,
  default: { convertCrawlToOkf: jest.fn() }
}));
jest.mock('@/services/headTestService', () => ({
  __esModule: true,
  default: { listRuns: jest.fn() }
}));
jest.mock('@/services/okfRepoOps', () => require('@/__tests__/mocks/okfRepoOps').mockOkfRepoOps());

const Vuex = require('vuex');
const okfModule = require('@/store/modules/okf').default;
const operationWait = require('@/services/operationWaitService').default;

function buildStore() {
  return new Vuex.Store({
    modules: {
      // The module exports `state: initialState` — a FACTORY Vuex calls per
      // store (Round 21), so each buildStore() gets its own fresh state.
      okf: { ...okfModule }
    }
  });
}

const lastFailureMessage = () => {
  const failure = operationWait.getSnapshot().lastFailure;
  return failure ? failure.message : null;
};

describe('okf wait.fail producers author labErrors keys, not English literals (#2843)', () => {
  beforeEach(() => {
    operationWait.resetForTests();
    jest.clearAllMocks();
  });

  test('fetchRepos — a message-less rejection fails the overlay op with the registry key', async () => {
    mockList.mockRejectedValue({});
    const store = buildStore();
    const out = await store.dispatch('okf/fetchRepos', {});
    expect(out).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
    expect(lastFailureMessage()).toBe('okf.labErrors.fetchReposFailed');
  });

  test('fetchConcepts — a message-less rejection fails the overlay op with the registry key', async () => {
    mockListForRepo.mockRejectedValue({});
    const store = buildStore();
    const out = await store.dispatch('okf/fetchConcepts', 'r-1');
    expect(out).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
    expect(lastFailureMessage()).toBe('okf.labErrors.fetchConceptsFailed');
  });

  test('dedupPrune — a refusal envelope without a message fails the op with the registry key', async () => {
    mockDedupPrune.mockResolvedValue({ ok: false });
    const store = buildStore();
    const out = await store.dispatch('okf/dedupPrune', { repoId: 'r-1', keeper: 'k' });
    expect(out).toMatchObject({ ok: false });
    expect(lastFailureMessage()).toBe('okf.labErrors.dedupPruneFailed');
  });

  test('dedupPrune — a message-less rejection fails the op with the registry key', async () => {
    mockDedupPrune.mockRejectedValue({});
    const store = buildStore();
    const out = await store.dispatch('okf/dedupPrune', { repoId: 'r-1', keeper: 'k' });
    expect(out).toMatchObject({ ok: false, code: 'DEDUP_PRUNE_FAILED' });
    expect(lastFailureMessage()).toBe('okf.labErrors.dedupPruneFailed');
  });

  test('ragasGenerate — a poll envelope without a message fails the op with the generation key', async () => {
    mockGenerateSuite.mockResolvedValue({ suite_key: 'sk-1' });
    mockPollJob.mockResolvedValue({ ok: false, code: 'GENERATION_FAILED' });
    const store = buildStore();
    const out = await store.dispatch('okf/ragasGenerate', { repoId: 'r-1' });
    expect(out).toMatchObject({ ok: false, code: 'GENERATION_FAILED' });
    expect(lastFailureMessage()).toBe('okf.labErrors.generationFailed');
  });

  test('ragasGenerate — a message-less THROW after the wait began fails the op with the generation key', async () => {
    mockGenerateSuite.mockResolvedValue({ suite_key: 'sk-1' });
    mockPollJob.mockRejectedValue({});
    const store = buildStore();
    const out = await store.dispatch('okf/ragasGenerate', { repoId: 'r-1' });
    expect(out).toMatchObject({ ok: false, code: 'GENERATION_FAILED' });
    expect(lastFailureMessage()).toBe('okf.labErrors.generationFailed');
  });

  test('startTopicLinks — a message-less rejection fails the op with the registry key', async () => {
    mockStartTopicLinks.mockRejectedValue({});
    const store = buildStore();
    const out = await store.dispatch('okf/startTopicLinks', { repoId: 'r-1' });
    expect(out).toMatchObject({ ok: false });
    expect(lastFailureMessage()).toBe('okf.labErrors.topicLinkStartFailed');
  });

  test('a SERVER message passes through verbatim — the resolver keeps actionable detail', async () => {
    mockList.mockRejectedValue({ message: 'Network down' });
    const store = buildStore();
    await store.dispatch('okf/fetchRepos', {});
    expect(lastFailureMessage()).toBe('Network down');
  });
});
