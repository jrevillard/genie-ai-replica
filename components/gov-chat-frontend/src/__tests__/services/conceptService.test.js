'use strict';

/**
 * Regression tests for conceptService URL paths.
 *
 * Bug fix: conceptService originally called `apiClient.read('/api/okf/...')`,
 * producing `…/api/api/okf/...` against the backend. The convention everywhere
 * else in the codebase is no `/api` prefix — the api base URL already ends
 * with `/api`. These tests pin the convention.
 */

const mockGet = jest.fn();
const mockPost = jest.fn();
const mockPut = jest.fn();
const mockDelete = jest.fn();
const mockPatch = jest.fn();

jest.mock('@/adapters/http', () =>
  require('@/__tests__/helpers/httpAdapterMock').createHttpAdapterMock({
    read: (...args) => mockGet(...args),
    create: (...args) => mockPost(...args),
    replace: (...args) => mockPut(...args),
    remove: (...args) => mockDelete(...args),
    amend: (...args) => mockPatch(...args)
  })
);
<<<<<<< HEAD

// The dual-shape status read the service consumes (#2790) — same contract
// as the real helper: envelope `.status` or raw axios `.response.status`.
jest.mock('@/adapters/http/axios-instance', () => ({
  ...jest.requireActual('@/adapters/http/axios-instance'),
  httpErrorStatus: (err) => {
    if (!err || typeof err !== 'object') return null;
    const status = err.status ?? err.response?.status;
    return typeof status === 'number' ? status : null;
  }
}));
=======
>>>>>>> origin/main

const conceptService = require('@/services/conceptService').default;

describe('conceptService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('listForRepo', () => {
    it('GETs /okf/repos/:id/concepts (no /api prefix)', async () => {
      mockGet.mockResolvedValue({ data: [] });
      await conceptService.listForRepo('r-1');
      // #2188: the options slot exists for the caller's AbortSignal (undefined
      // when none was passed)
      expect(mockGet).toHaveBeenCalledWith('/okf/repos/r-1/concepts', {}, { signal: undefined });
      expect(mockGet.mock.calls[0][0].startsWith('/api/')).toBe(false);
    });

    it('appends the since query param correctly', async () => {
      mockGet.mockResolvedValue({ data: [] });
      await conceptService.listForRepo('r-1', { since: '2026-08-01' });
      expect(mockGet).toHaveBeenCalledWith('/okf/repos/r-1/concepts?since=2026-08-01', {}, { signal: undefined });
    });

    it('threads the caller AbortSignal into apiClient options (#2188)', async () => {
      mockGet.mockResolvedValue({ data: [] });
      const controller = new AbortController();
      await conceptService.listForRepo('r-1', { limit: 200, offset: 0, signal: controller.signal });
      expect(mockGet).toHaveBeenCalledWith(
        '/okf/repos/r-1/concepts?limit=200&offset=0',
        {},
        { signal: controller.signal }
      );
    });
  });

  describe('get', () => {
    it('GETs /okf/repos/:id/concepts/:conceptId (no /api prefix), silent (probe-style)', async () => {
      mockGet.mockResolvedValue({ data: { id: 'c-1' } });
      await conceptService.get('r-1', 'c-1');
<<<<<<< HEAD
      // silentStatuses [403, 404, 501] — the refusals every caller maps to a
      // handled state (fetchOkfConcept's honest unavailable arm; the editor
      // catch paths). An unexpected 5xx stays VISIBLE: the interceptor
      // toasts it. The OPTIONS slot carries the flag — the api-client port
      // passes it to the axios adapter; a key in the PARAMS bag is a query parameter.
      expect(mockGet).toHaveBeenCalledWith(
        '/okf/repos/r-1/concepts/c-1',
        { params: {} },
        { silentStatuses: [403, 404, 501] }
      );
=======
      // silent: true — every caller maps a non-success to a handled state
      // (fetchOkfConcept's honest unavailable arm; the editor catch paths),
      // so the interceptor's global error toast stays off.
      expect(mockGet).toHaveBeenCalledWith('/okf/repos/r-1/concepts/c-1', {}, { silent: true });
>>>>>>> origin/main
      expect(mockGet.mock.calls[0][0].startsWith('/api/')).toBe(false);
    });

    it('maps a raw-axios-shaped 404 to the honest null like the envelope one (#2794)', async () => {
      // The 401-retry path re-throws a RAW axios error (httpService.js:238) —
      // the rejection can arrive in either shape. The catch must read the
      // status through the dual-shape helper, not off the envelope field.
      mockGet.mockRejectedValue({ response: { status: 404, data: { error: 'NOT_FOUND' } } });
      await expect(conceptService.get('r-1', 'c-1')).resolves.toBeNull();
      mockGet.mockRejectedValue({ response: { status: 501, data: { error: 'NOT_IMPLEMENTED' } } });
      await expect(conceptService.get('r-1', 'c-1')).resolves.toBeNull();
    });

    it('a carried bundleVersion pins the read (?bundle_version=) — absent carries nothing (#2113)', async () => {
      mockGet.mockResolvedValue({
        data: { id: 'c-1', bundle_version_mismatch: { requested: 'bv-3', served: 'bv-7' } }
      });
      await conceptService.get('r-1', 'c-1', { bundleVersion: 'bv-3' });
      expect(mockGet).toHaveBeenCalledWith(
        '/okf/repos/r-1/concepts/c-1',
        { params: { bundle_version: 'bv-3' } },
        { silentStatuses: [403, 404, 501] }
      );
      // No pin carried: the config carries NO params key (the shipped shape).
      mockGet.mockClear();
      mockGet.mockResolvedValue({ data: { id: 'c-1' } });
      await conceptService.get('r-1', 'c-1');
      expect(mockGet).toHaveBeenCalledWith(
        '/okf/repos/r-1/concepts/c-1',
        { params: {} },
        { silentStatuses: [403, 404, 501] }
      );
      // A null/empty version is NOT a pin (the citation never carried one).
      mockGet.mockClear();
      mockGet.mockResolvedValue({ data: { id: 'c-1' } });
      await conceptService.get('r-1', 'c-1', { bundleVersion: null });
      expect(mockGet).toHaveBeenCalledWith(
        '/okf/repos/r-1/concepts/c-1',
        { params: {} },
        { silentStatuses: [403, 404, 501] }
      );
    });
  });

  // The live repository resolution behind a repo-less citation row (#2184):
  // the 404 refusal is an EXPECTED outcome, so the interceptor's global
  // error toast must stay off — the surfaces own their own answers.
  describe('resolveRepo', () => {
    it('asks the interceptor for a scoped silence, with the concept id as the query param', async () => {
      mockGet.mockResolvedValue({ data: { repo_id: 'r-1' } });
      await conceptService.resolveRepo('c-1');
      expect(mockGet).toHaveBeenCalledWith(
        '/okf/concepts/resolve-repo',
        { params: { concept_id: 'c-1' } },
        { silentStatuses: [404, 501] }
      );
    });
  });

  // W9 (concept tree browse): the paginated tree index — the walker's
  // pagination contract and the honest-null arm for the 404 anti-enumeration
  // refusal (restricted / retracted / absent repo).
  describe('getConceptTree', () => {
    it('GETs /okf/repos/:id/concept-tree with the limit/offset query (no /api prefix), silent', async () => {
      const page = { total: 3, offset: 200, limit: 200, concepts: [{ concept_id: 'c3', title: 'C3', links: [] }] };
      mockGet.mockResolvedValue({ data: page });
      const out = await conceptService.getConceptTree('r-1', { limit: 200, offset: 200 });
      // silent: true — the 404 anti-enumeration refusal is an expected,
      // handled outcome (the browser renders the honest unavailable arm).
<<<<<<< HEAD
      expect(mockGet).toHaveBeenCalledWith(
        '/okf/repos/r-1/concept-tree?limit=200&offset=200',
        {},
        {
          silentStatuses: [404, 501]
        }
      );
=======
      expect(mockGet).toHaveBeenCalledWith('/okf/repos/r-1/concept-tree?limit=200&offset=200', {}, { silent: true });
>>>>>>> origin/main
      expect(mockGet.mock.calls[0][0].startsWith('/api/')).toBe(false);
      expect(out).toBe(page);
    });

    it('omits the query string when no paging opts are passed', async () => {
      mockGet.mockResolvedValue({ data: { total: 0, offset: 0, limit: 200, concepts: [] } });
      await conceptService.getConceptTree('r-1');
<<<<<<< HEAD
      expect(mockGet).toHaveBeenCalledWith('/okf/repos/r-1/concept-tree', {}, { silentStatuses: [404, 501] });
=======
      expect(mockGet).toHaveBeenCalledWith('/okf/repos/r-1/concept-tree', {}, { silent: true });
>>>>>>> origin/main
    });

    it('maps a 404 (the anti-enumeration refusal) to null', async () => {
      const err = new Error('not found');
      err.status = 404;
      mockGet.mockRejectedValue(err);
      expect(await conceptService.getConceptTree('fenced')).toBeNull();
    });

    it('maps a 501 (older backend, no route) to null', async () => {
      const err = new Error('not implemented');
      err.status = 501;
      mockGet.mockRejectedValue(err);
      expect(await conceptService.getConceptTree('r-1')).toBeNull();
    });

    it('rethrows transport failures (they land in the store error arm, not unavailable)', async () => {
      mockGet.mockRejectedValue(new Error('gateway 502'));
      await expect(conceptService.getConceptTree('r-1')).rejects.toThrow('gateway 502');
    });
  });
});

describe('conceptService.update — labels write-through (frontmatter patch, 2026-09-05)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('PATCHes { frontmatter } directly — NO snapshot GET round-trip', async () => {
    mockPatch.mockResolvedValue({ data: { ok: true, content_hash: 'H2', index_status: 'indexed' } });

    const result = await conceptService.update('r-1', 'c-1', { labels: ['Health'] });

    // The old GET→stringify→PATCH round-trip could clobber a just-written
    // label with a stale frontmatter snapshot — the server merges now.
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPatch).toHaveBeenCalledWith('/okf/repos/r-1/concepts/c-1', {
      frontmatter: { labels: ['Health'] }
    });
    expect(result.ok).toBe(true);
    expect(result.index_status).toBe('indexed');
  });

  it('sends an explicit empty labels array as-is (clearing stays explicit)', async () => {
    mockPatch.mockResolvedValue({ data: { ok: true } });
    await conceptService.update('r-1', 'c-1', { labels: [] });
    expect(mockPatch).toHaveBeenCalledWith('/okf/repos/r-1/concepts/c-1', { frontmatter: { labels: [] } });
  });
});
