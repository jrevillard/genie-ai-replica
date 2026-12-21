'use strict';

/**
 * The dashboard's repository-list poll (#2193).
 *
 * The Studio dashboard polls `GET /okf/repos` every few seconds so a card
 * flips on its own when a settle or a re-ingest lands. Two costs were
 * measured on the venue (2026-11-26):
 *
 *   1. the poll ALWAYS shipped the whole list (the client never sent a
 *      validator, so the server's 304 path never fired) and ALWAYS
 *      committed it — a re-render on a deployment where nothing changed;
 *   2. the poll ran even when the dashboard was not on screen.
 *
 * `fetchReposIfChanged` is the poll's path: it revalidates, and on "not
 * modified" it commits NOTHING (the acceptance is "no main-thread work on
 * 304 polls").
 *
 * The ordinary `fetchRepos` is untouched — it is the FIRST load, and the
 * load path must always have the body.
 */

const mockList = jest.fn();
const mockListConditional = jest.fn();

jest.mock('@/services/repoOkfService', () => ({
  __esModule: true,
  default: {
    list: (...a) => mockList(...a),
    listConditional: (...a) => mockListConditional(...a),
    get: jest.fn()
  }
}));
jest.mock('@/services/studioService', () => ({
  __esModule: true,
  default: { saveDraft: jest.fn(), getDraft: jest.fn() }
}));
jest.mock('@/services/conceptService', () => ({
  __esModule: true,
  default: { listForRepo: jest.fn() }
}));
jest.mock('@/services/crawlerToOkfService', () => ({
  __esModule: true,
  default: { convertCrawlToOkf: jest.fn() }
}));
jest.mock('@/services/okfRepoOps', () => require('@/__tests__/mocks/okfRepoOps').mockOkfRepoOps());
jest.mock('@/services/headTestService', () => ({
  __esModule: true,
  default: { listRuns: jest.fn() }
}));

const Vuex = require('vuex');
const okfModule = require('@/store/modules/okf').default;

function buildStore() {
  return new Vuex.Store({
    modules: {
      okf: {
        ...okfModule,
        state: () => JSON.parse(JSON.stringify(okfModule.state()))
      }
    }
  });
}

describe('the dashboard list poll (#2193)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('a CHANGED list commits it (the cards flip)', async () => {
    mockListConditional.mockResolvedValueOnce({
      notModified: false,
      items: [{ repo_id: 'a', lifecycle_state: 'publish' }],
      validator: 'W/"v1"'
    });
    const store = buildStore();
    const res = await store.dispatch('okf/fetchReposIfChanged', { stage: 'all' });
    expect(res.ok).toBe(true);
    expect(res.notModified).toBe(false);
    expect(store.state.okf.reposById.a).toBeTruthy();
  });

  it('a NOT-MODIFIED list commits NOTHING — the poll costs no main-thread work', async () => {
    const store = buildStore();
    // The first poll has no validator → a full list, committed.
    mockListConditional.mockResolvedValueOnce({
      notModified: false,
      items: [{ repo_id: 'a', lifecycle_state: 'publish' }],
      validator: 'W/"v1"'
    });
    await store.dispatch('okf/fetchReposIfChanged', { stage: 'all' });
    const before = JSON.stringify(store.state.okf.reposById);

    // The second poll: the server says nothing changed.
    mockListConditional.mockResolvedValueOnce({
      notModified: true,
      items: [],
      validator: 'W/"v1"'
    });
    const res = await store.dispatch('okf/fetchReposIfChanged', { stage: 'all' });
    expect(res.notModified).toBe(true);
    // The store is untouched — no upsert, no lane recompute.
    expect(JSON.stringify(store.state.okf.reposById)).toBe(before);
  });

  it('the poll REVALIDATES — the store asks the service to revalidate', async () => {
    const store = buildStore();
    mockListConditional.mockResolvedValueOnce({
      notModified: false,
      items: [{ repo_id: 'a' }],
      validator: 'W/"v1"'
    });
    await store.dispatch('okf/fetchReposIfChanged', { stage: 'all' });
    mockListConditional.mockResolvedValueOnce({ notModified: true, items: [], validator: 'W/"v1"' });
    await store.dispatch('okf/fetchReposIfChanged', { stage: 'all' });
    // The second call asked to revalidate (the store had the list).
    expect(mockListConditional.mock.calls[1][0].revalidate).toBe(true);
  });

  it('an EMPTY store never revalidates — a 304 carries no body to show', async () => {
    // The store asks to revalidate only when it HAS the list. A store with
    // nothing would answer a 304 with an empty dashboard — the exact
    // "Repositories 0" failure the list unwrapping once caused.
    const store = buildStore();
    mockListConditional.mockResolvedValueOnce({
      notModified: false,
      items: [{ repo_id: 'a' }],
      validator: 'W/"v1"'
    });
    await store.dispatch('okf/fetchReposIfChanged', { stage: 'all' });
    // A store that lost its list (a fresh page) asks for the WHOLE list.
    store.state.okf.reposById = {};
    mockListConditional.mockResolvedValueOnce({ notModified: false, items: [{ repo_id: 'a' }] });
    await store.dispatch('okf/fetchReposIfChanged', { stage: 'all' });
    expect(mockListConditional.mock.calls[1][0].revalidate).toBe(false);
  });

  it('a failed poll reports the failure, like the first load does', async () => {
    mockListConditional.mockRejectedValueOnce(new Error('503'));
    const store = buildStore();
    const res = await store.dispatch('okf/fetchReposIfChanged', { stage: 'all' });
    expect(res).toMatchObject({ ok: false, code: 'FETCH_FAILED' });
  });
});
