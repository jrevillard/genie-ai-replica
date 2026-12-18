'use strict';

/**
 * Regression tests for repoOkfService URL paths.
 *
 * Bug fix: the OKF service originally called `apiClient.read('/api/okf/...')`.
 * the api base URL already ends with `/api` (injected at container start
 * via `window.APP_CONFIG.apiUrl` or `process.env.VUE_APP_API_URL`), so the
 * final URL became `…/api/api/okf/repos?lifecycle=all` → backend logged 404.
 *
 * The convention used everywhere else in the codebase is for services to call
 * `apiClient.read('/admin/...')` etc. (no `/api` prefix); these tests pin
 * that convention for the OKF services so future refactors can't reintroduce
 * the double prefix.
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

const repoOkfService = require('@/services/repoOkfService').default;

describe('repoOkfService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('list', () => {
    it('calls /okf/repos (NOT /api/okf/repos — baseUrl already provides /api)', async () => {
      mockGet.mockResolvedValue({ data: [] });
      await repoOkfService.list({ stage: 'all' });
      const url = mockGet.mock.calls[0][0];
      // The FIRST page asks for the catalogue's version (#2193 + #2200):
      // the server stamps the marker over the WHOLE authorised set as the
      // response's validator, so the poll's revalidation of this ONE url
      // answers for every page of the catalogue.
      expect(url).toBe('/okf/repos?lifecycle=all&limit=100&catalogue_version=1');
      expect(url.startsWith('/api/')).toBe(false);
    });
  });

  // #2193 — the CONDITIONAL list. The dashboard polls the repository list
  // every few seconds; the server answers a matched validator with 304 and
  // NO body (#2191's explicit conditional GET), so the poll must be able to
  // (a) send the validator it holds, and (b) treat a 304 as an ANSWER, not
  // an error — axios rejects anything outside 2xx by default.
  describe('listConditional (#2193)', () => {
    it('sends NO validator on the first read, and returns the items + the validator', async () => {
      mockGet.mockResolvedValue({
        status: 200,
        data: { items: [{ repo_id: 'a' }] },
        headers: { etag: 'W/"abc"' }
      });
      const res = await repoOkfService.listConditional({ stage: 'all' });
      expect(res.notModified).toBe(false);
      expect(res.items).toEqual([{ repo_id: 'a' }]);
      expect(res.validator).toBe('W/"abc"');
      const options = mockGet.mock.calls[0][2];
      expect(options.headers).toBeUndefined();
    });

    it('the validator the FIRST answer carried is the one the next read sends', async () => {
      // The ETag is an HTTP concern, so the HTTP boundary keeps it: the
      // mount's load primes the poll's revalidation.
      mockGet.mockResolvedValue({
        status: 200,
        data: { items: [{ repo_id: 'a' }] },
        headers: { etag: 'W/"abc"' }
      });
      await repoOkfService.list({ stage: 'all' });
      mockGet.mockResolvedValue({ status: 304, data: '', headers: {} });
      const res = await repoOkfService.listConditional({ stage: 'all' });
      expect(res.notModified).toBe(true);
      const options = mockGet.mock.calls[1][2];
      expect(options.headers['If-None-Match']).toBe('W/"abc"');
    });

    it('a caller that does NOT revalidate sends no validator', async () => {
      // A store with nothing must not revalidate: a 304 carries no body.
      mockGet.mockResolvedValue({
        status: 200,
        data: { items: [{ repo_id: 'a' }] },
        headers: { etag: 'W/"abc"' }
      });
      await repoOkfService.list({ stage: 'all' });
      mockGet.mockResolvedValue({ status: 200, data: { items: [] }, headers: { etag: 'W/"abc"' } });
      await repoOkfService.listConditional({ stage: 'all', revalidate: false });
      const options = mockGet.mock.calls[1][2];
      expect(options.headers).toBeUndefined();
    });

    it('a 304 is RESOLVED, never rejected (axios rejects anything outside 2xx)', async () => {
      mockGet.mockResolvedValue({ status: 304, data: '', headers: {} });
      const options = await repoOkfService.listConditional({ stage: 'all' });
      expect(options).toBeTruthy();
      const passed = mockGet.mock.calls[0][2];
      expect(passed.validateStatus(304)).toBe(true);
      expect(passed.validateStatus(200)).toBe(true);
      expect(passed.validateStatus(500)).toBe(false);
    });

    it('the CONTENT HASH: a 200 carrying the same ETag is "not modified"', async () => {
      // The server's ETag is a hash of the body it sends. The same
      // validator means the same body — the cards cannot change, so the
      // caller skips the commit (and the re-render with it).
      mockGet.mockResolvedValue({
        status: 200,
        data: { items: [{ repo_id: 'a' }] },
        headers: { etag: 'W/"abc"' }
      });
      await repoOkfService.list({ stage: 'all' });
      mockGet.mockResolvedValue({
        status: 200,
        data: { items: [{ repo_id: 'a' }] },
        headers: { etag: 'W/"abc"' }
      });
      const res = await repoOkfService.listConditional({ stage: 'all' });
      expect(res.notModified).toBe(true);
    });

    it('a 200 with a DIFFERENT ETag is a change', async () => {
      mockGet.mockResolvedValue({
        status: 200,
        data: { items: [{ repo_id: 'a' }] },
        headers: { etag: 'W/"abc"' }
      });
      await repoOkfService.list({ stage: 'all' });
      mockGet.mockResolvedValue({
        status: 200,
        data: { items: [{ repo_id: 'b' }] },
        headers: { etag: 'W/"def"' }
      });
      const res = await repoOkfService.listConditional({ stage: 'all' });
      expect(res.notModified).toBe(false);
      expect(res.validator).toBe('W/"def"');
      expect(res.items).toEqual([{ repo_id: 'b' }]);
    });

    it('a response with NO ETag is a change, and carries no validator', async () => {
      // A server that does not stamp a validator answers 200 every time —
      // the poll must read that as "no idea", not as "unchanged".
      mockGet.mockResolvedValue({ status: 200, data: { items: [] }, headers: {} });
      const res = await repoOkfService.listConditional({ stage: 'all' });
      expect(res.notModified).toBe(false);
      expect(res.validator).toBeNull();
      expect(res.items).toEqual([]);
    });
  });

  describe('get', () => {
    it('uses /okf/repos/:id (no /api prefix)', async () => {
      mockGet.mockResolvedValue({ data: { repo_id: 'r-1' } });
      await repoOkfService.get('r-1');
      const url = mockGet.mock.calls[0][0];
      expect(url).toBe('/okf/repos/r-1');
      expect(url.startsWith('/api/')).toBe(false);
    });
  });

  describe('create', () => {
    it('POSTs to /okf/repos (no /api prefix)', async () => {
      mockPost.mockResolvedValue({ data: { repo_id: 'r-2' } });
      await repoOkfService.create({ name: 'x' });
      const url = mockPost.mock.calls[0][0];
      expect(url).toBe('/okf/repos');
      expect(url.startsWith('/api/')).toBe(false);
    });
  });

  describe('update', () => {
    it('PATCHes /okf/repos/:id (no /api prefix)', async () => {
      mockPatch.mockResolvedValue({ data: { ok: true } });
      await repoOkfService.update('r-3', { name: 'y' });
      const url = mockPatch.mock.calls[0][0];
      expect(url).toBe('/okf/repos/r-3');
      expect(url.startsWith('/api/')).toBe(false);
    });
  });

  describe('getManifest', () => {
    it('GETs /okf/repos/:id/manifest (no /api prefix)', async () => {
      mockGet.mockResolvedValue({ data: {} });
      await repoOkfService.getManifest('r-4');
      const url = mockGet.mock.calls[0][0];
      expect(url).toBe('/okf/repos/r-4/manifest');
      expect(url.startsWith('/api/')).toBe(false);
    });
  });

  describe('getMetrics', () => {
    it('GETs /okf/repos/:id/metrics (no /api prefix)', async () => {
      mockGet.mockResolvedValue({ data: {} });
      await repoOkfService.getMetrics('r-5');
      const url = mockGet.mock.calls[0][0];
      expect(url).toBe('/okf/repos/r-5/metrics');
      expect(url.startsWith('/api/')).toBe(false);
    });
  });

  describe('mintVersion', () => {
    it('POSTs /okf/repos/:id/versions (no /api prefix)', async () => {
      mockPost.mockResolvedValue({ data: { ok: true } });
      await repoOkfService.mintVersion('r-6', { notes: 'hi' }, { sub: 'user-1' });
      const url = mockPost.mock.calls[0][0];
      expect(url).toBe('/okf/repos/r-6/versions');
      expect(url.startsWith('/api/')).toBe(false);
    });
  });

  describe('dedup (#2232)', () => {
    it('POSTs the analyze start with no /api prefix, silent', async () => {
      mockPost.mockResolvedValue({ data: { job_id: 'dd1', status: 'running' } });
      const res = await repoOkfService.dedupAnalyze('r-1');
      const [url, body, config] = mockPost.mock.calls[0];
      expect(url).toBe('/okf/repos/r-1/concepts/dedup/analyze');
      expect(body).toEqual({});
      expect(config.silent).toBe(true);
      expect(res).toMatchObject({ job_id: 'dd1' });
    });

    it('GETs the poll url with the encoded job id', async () => {
      mockGet.mockResolvedValue({ data: { status: 'done', result: {} } });
      const res = await repoOkfService.dedupPoll('r-1', 'dd 9');
      expect(mockGet.mock.calls[0][0]).toBe('/okf/repos/r-1/concepts/dedup/analyze/dd%209');
      expect(res).toMatchObject({ status: 'done' });
    });

    it('polls SILENT in the axios OPTIONS (3rd arg), not in params (#2583)', async () => {
      // The poll asks about a job that may still be settling: a refusal is
      // an expected outcome the caller handles, not an error to toast. The
      // silent flag rides the OPTIONS slot — in the params bag it became a
      // query parameter and the global error toast fired on every refusal.
      // #2728: the silence is scoped to the 404 the caller expects — a 500
      // on the poll must still reach the operator.
      mockGet.mockResolvedValue({ data: { status: 'running' } });
      await repoOkfService.dedupPoll('r-1', 'dd1');
      expect(mockGet).toHaveBeenCalledWith('/okf/repos/r-1/concepts/dedup/analyze/dd1', {}, { silentStatuses: [404] });
    });

    it('POSTs the prune selection', async () => {
      mockPost.mockResolvedValue({ data: { ok: true } });
      await repoOkfService.dedupPrune('r-1', { group: ['k', 'd1'], keeper: 'k', prune: ['d1'] });
      const [url, body] = mockPost.mock.calls[0];
      expect(url).toBe('/okf/repos/r-1/concepts/dedup/prune');
      expect(body).toEqual({ group: ['k', 'd1'], keeper: 'k', prune: ['d1'] });
    });
  });

  describe('renameConcept (#2231)', () => {
    it('PUTs /okf/repos/:id/concepts/:cid/rename with the new name, SILENT (the dialog renders the refusal)', async () => {
      mockPut.mockResolvedValue({ data: { ok: true } });
      await repoOkfService.renameConcept('r-1', 'c-1', 'Renamed');
      const [url, body, config] = mockPut.mock.calls[0];
      expect(url).toBe('/okf/repos/r-1/concepts/c-1/rename');
      expect(url.startsWith('/api/')).toBe(false);
      expect(body).toEqual({ new_name: 'Renamed' });
      expect(config.silent).toBe(true);
    });
  });

  describe('clone', () => {
    it('POSTs /okf/repos/:id/clone (no /api prefix)', async () => {
      mockPost.mockResolvedValue({ data: { repo_id: 'r-7' } });
      await repoOkfService.clone('r-src', { name: 'fork' });
      const url = mockPost.mock.calls[0][0];
      expect(url).toBe('/okf/repos/r-src/clone');
      expect(url.startsWith('/api/')).toBe(false);
    });
  });

  describe('getRepoValidation (#1650-C — the debt-panel issue viewer)', () => {
    it('GETs /okf/repos/:id/validation (no /api prefix), encoding the id', async () => {
      mockGet.mockResolvedValue({ data: { issues: [], summary: {}, generated_at: 't' } });
      await repoOkfService.getRepoValidation('r/1 x');
      const url = mockGet.mock.calls[0][0];
      expect(url).toBe('/okf/repos/r%2F1%20x/validation');
      expect(url.startsWith('/api/')).toBe(false);
    });

    it('unwraps { issues, summary, generated_at } from the response body', async () => {
      const issues = [
        { type: 'conformance', severity: 'warning', concept_id: 'c-1', code: 'X', message: 'm', remedy: 'r' }
      ];
      mockGet.mockResolvedValue({ data: { issues, summary: { total: 1 }, generated_at: '2026-11-09T00:00:00Z' } });
      const out = await repoOkfService.getRepoValidation('r-1');
      expect(out.issues).toEqual(issues);
      expect(out.summary).toEqual({ total: 1 });
      expect(out.generated_at).toBe('2026-11-09T00:00:00Z');
    });

    it('degrades a malformed body to empty issues / null summary instead of throwing in the caller', async () => {
      mockGet.mockResolvedValue({ data: null });
      const out = await repoOkfService.getRepoValidation('r-1');
      expect(out).toEqual({ issues: [], summary: null, generated_at: null });
      mockGet.mockResolvedValue({ data: { issues: 'not-an-array' } });
      const out2 = await repoOkfService.getRepoValidation('r-1');
      expect(out2.issues).toEqual([]);
    });
  });
});

describe('repoOkfService — Story #978 editor methods', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('patchConcept', () => {
    it('PATCHes /okf/repos/:rid/concepts/:cid with { markdown } and x-actor-sub header', async () => {
      mockPatch.mockResolvedValue({
        data: { ok: true, concept_id: 'c-1', content_hash: 'h1', index_status: 'parsed' }
      });
      await repoOkfService.patchConcept('r-1', 'c-1', '---\ntype: topic\n---\n# body', { sub: 'steward-1' });
      expect(mockPatch).toHaveBeenCalledWith(
        '/okf/repos/r-1/concepts/c-1',
        { markdown: '---\ntype: topic\n---\n# body' },
        // 2026-09-09 lockup fix: the PATCH re-scans server-side — 180s client timeout
        { headers: { 'x-actor-sub': 'steward-1' }, timeout: 180000 }
      );
    });

    it('omits the actor header when no actor is given', async () => {
      mockPatch.mockResolvedValue({ data: { ok: true } });
      await repoOkfService.patchConcept('r-1', 'c-1', '# body');
      expect(mockPatch.mock.calls[0][2]).toEqual({ headers: {}, timeout: 180000 });
    });
  });

  describe('resplit', () => {
    it('POSTs /okf/repos/:rid/resplit with { mode, file_id }', async () => {
      mockPost.mockResolvedValue({ data: { ok: true, mode: 'B', total: 3 } });
      await repoOkfService.resplit('r-1', 'B', 'file-9', { sub: 'steward-1' });
      expect(mockPost).toHaveBeenCalledWith(
        '/okf/repos/r-1/resplit',
        { mode: 'B', file_id: 'file-9' },
        { headers: { 'x-actor-sub': 'steward-1' } }
      );
    });

    it('omits file_id when not provided', async () => {
      mockPost.mockResolvedValue({ data: { ok: true, mode: 'A' } });
      await repoOkfService.resplit('r-1', 'A');
      expect(mockPost.mock.calls[0][1]).toEqual({ mode: 'A' });
    });
  });

  describe('autocorrect', () => {
    it('POSTs /okf/repos/:rid/autocorrect with dry_run=true by default', async () => {
      mockPost.mockResolvedValue({ data: { ok: true, changes: [], warnings: [] } });
      await repoOkfService.autocorrect('r-1');
      expect(mockPost).toHaveBeenCalledWith('/okf/repos/r-1/autocorrect', { dry_run: true }, { headers: {} });
    });

    it('sends dry_run=false when applying', async () => {
      mockPost.mockResolvedValue({ data: { ok: true, changes: [] } });
      await repoOkfService.autocorrect('r-1', { dryRun: false }, { sub: 's-1' });
      expect(mockPost).toHaveBeenCalledWith(
        '/okf/repos/r-1/autocorrect',
        { dry_run: false },
        { headers: { 'x-actor-sub': 's-1' } }
      );
    });
  });
});

describe('getManifest silence (Story #978 — expected not-settled 404)', () => {
  it('passes the scoped silence in the axios OPTIONS (3rd arg), not params', async () => {
    mockGet.mockRejectedValue({ status: 404 });
    await expect(repoOkfService.getManifest('r-9')).rejects.toMatchObject({ code: 'NOT_READY' });
    // #2728: only the 404/501 the caller handles is silenced.
    expect(mockGet).toHaveBeenCalledWith('/okf/repos/r-9/manifest', {}, { silentStatuses: [404, 501] });
  });
});

// #2193 + #2200 — the two waves meet on ONE contract: the catalogue.
// #2200's list() follows the endpoint's cursor, so the catalogue spans
// PAGES; #2193's poll asks the server one question — "did the catalogue
// change?" — and the SERVER answers it for the whole set: the first page
// asks for the catalogue's marker, and the server stamps that marker as
// the response's validator, so a 304 means "no repository changed", not
// "page 1 did not change".
//
// So the poll is ONE request, a change anywhere is seen, and a catalogue
// that was never read WHOLE is never certified as "unchanged".
describe('repoOkfService — the catalogue contract (#2193 + #2200)', () => {
  beforeEach(() => {
    mockGet.mockReset();
    console.warn.mockClear();
  });
  afterEach(() => {
    mockGet.mockReset();
  });

  const page = (items, next, etag, marker) => ({
    status: 200,
    data: { items, next_cursor: next, ...(marker ? { catalogue_version: marker } : {}) },
    headers: { etag }
  });

  // The validator is the server's MARKER, and the server stamps it as a
  // STRONG entity tag (`"<sha512>"`). The fixtures use that form on
  // purpose: a weak fixture would exercise a tag the marker path never
  // produces, and a client-side regression that mangled the strong tag
  // would still pass every pin.
  it("the poll is ONE request — the first page's validator answers for the catalogue", async () => {
    mockGet
      .mockResolvedValueOnce(page([{ repo_id: 'a' }], 'c2', 'W/"p1"', 'v1'))
      .mockResolvedValueOnce(page([{ repo_id: 'b' }], null, 'W/"p2"'));
    await repoOkfService.list({ stage: 'all' });
    expect(mockGet).toHaveBeenCalledTimes(2);

    mockGet.mockResolvedValue({ status: 304, data: '', headers: {} });
    const res = await repoOkfService.listConditional({ stage: 'all' });

    expect(res.notModified).toBe(true);
    // ONE revalidation — the FIRST PAGE's url, with the FIRST PAGE's
    // validator. A poll that walked the chain would cost one request per
    // page, and a 2,000-repository deployment would pay 21 of them every
    // twenty seconds.
    expect(mockGet).toHaveBeenCalledTimes(3);
    expect(mockGet.mock.calls[2][0]).toBe('/okf/repos?lifecycle=all&limit=100&catalogue_version=1');
    // The validator round-trips UNCHANGED — the strong tag the server
    // stamped is the tag the poll sends back.
    expect(mockGet.mock.calls[2][2].headers['If-None-Match']).toBe('W/"p1"');
  });

  it('a change hands back the WHOLE catalogue, not the page that changed', async () => {
    mockGet
      .mockResolvedValueOnce(page([{ repo_id: 'a' }], 'c2', 'W/"p1"', 'v1'))
      .mockResolvedValueOnce(page([{ repo_id: 'b' }], null, 'W/"p2"'));
    await repoOkfService.list({ stage: 'all' });

    // The catalogue changed (the marker moved) → the poll reads it again.
    // The revalidation ALREADY fetched the first page: it is the walk's
    // seed, so the change costs ONE request for page 1 (not two) plus the
    // pages after it.
    mockGet
      .mockResolvedValueOnce(page([{ repo_id: 'a' }], 'c2', 'W/"p1-new"', 'v2'))
      .mockResolvedValueOnce(page([{ repo_id: 'b' }], null, 'W/"p2"'));
    const res = await repoOkfService.listConditional({ stage: 'all' });

    expect(res.notModified).toBe(false);
    // The store recomputes its lanes from this list — a partial one would
    // drop every repository it did not carry.
    expect(res.items).toEqual([{ repo_id: 'a' }, { repo_id: 'b' }]);
    // TWO requests for the first read, TWO for the change — and the
    // change's second request is page 2 (it carries the cursor), never a
    // second fetch of page 1.
    expect(mockGet).toHaveBeenCalledTimes(4);
    expect(mockGet.mock.calls[3][0]).toBe('/okf/repos?lifecycle=all&limit=100&cursor=c2');
  });

  it('a catalogue that was never read WHOLE is never certified as "unchanged"', async () => {
    // The first page loads; the second fails. The walk throws, and the
    // next poll must READ the catalogue rather than certify the partial
    // state — the defect that made one transient 503 permanent.
    mockGet
      .mockResolvedValueOnce(page([{ repo_id: 'a' }], 'c2', 'W/"p1"', 'v1'))
      .mockRejectedValueOnce(Object.assign(new Error('503'), { status: 503 }));
    await expect(repoOkfService.list({ stage: 'all' })).rejects.toThrow('503');

    mockGet.mockResolvedValue(page([{ repo_id: 'a' }], null, 'W/"p1"', 'v1'));
    const res = await repoOkfService.listConditional({ stage: 'all' });

    expect(res.notModified).toBe(false);
    expect(res.items).toEqual([{ repo_id: 'a' }]);
  });

  it('a validator that is not an entity tag is never echoed back', async () => {
    // The server treats "If-None-Match: *" as a match for ANY body — a
    // wildcard reaching it would make the poll answer 304 forever, with
    // no error anywhere.
    mockGet.mockResolvedValue(page([{ repo_id: 'a' }], null, '*'));
    await repoOkfService.list({ stage: 'all' });

    mockGet.mockResolvedValue(page([{ repo_id: 'a' }], null, '*'));
    await repoOkfService.listConditional({ stage: 'all' });

    expect(mockGet.mock.calls[1][2].headers).toBeUndefined();
  });

  it('a cursor that is not a cursor stops the walk loudly', async () => {
    mockGet.mockResolvedValue(page([{ repo_id: 'a' }], { not: 'a string' }, 'W/"p1"'));
    const repos = await repoOkfService.list({ stage: 'all' });
    expect(repos).toEqual([{ repo_id: 'a' }]);
    expect(console.warn).toHaveBeenCalled();
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it('a catalogue that continues past the cap is not certified as "unchanged"', async () => {
    // The cap is a ceiling the operator is told about; the poll must not
    // answer "unchanged" about a catalogue it did not read to the end.
    const cap = repoOkfService.LIST_PAGE_CAP;
    for (let p = 0; p <= cap; p++) {
      mockGet.mockResolvedValueOnce(page([{ repo_id: `r${p}` }], `c${p + 1}`, `W/"p${p}"`));
    }
    mockGet.mockResolvedValueOnce(page([{ repo_id: 'more' }], null, 'W/"probe"'));
    await repoOkfService.list({ stage: 'all' });

    mockGet.mockResolvedValue(page([{ repo_id: 'r0' }], null, 'W/"p0"'));
    const res = await repoOkfService.listConditional({ stage: 'all' });
    expect(res.notModified).toBe(false);
  });
});

describe('repoOkfService.list — {items} unwrap (dashboard regression)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('unwraps the { items, next_cursor } body the list endpoint returns', async () => {
    mockGet.mockResolvedValue({ data: { items: [{ repo_id: 'a' }, { repo_id: 'b' }], next_cursor: null } });
    const repos = await repoOkfService.list({ stage: 'all' });
    expect(repos).toEqual([{ repo_id: 'a' }, { repo_id: 'b' }]);
  });

  it('still accepts a legacy bare-array body', async () => {
    mockGet.mockResolvedValue({ data: [{ repo_id: 'a' }] });
    expect(await repoOkfService.list()).toEqual([{ repo_id: 'a' }]);
  });

  it('returns [] for any other shape instead of a non-iterable', async () => {
    mockGet.mockResolvedValue({ data: { unexpected: true } });
    expect(await repoOkfService.list()).toEqual([]);
  });
});

// #2200 — the picker (and the store's registry) must see the WHOLE
// catalogue: the endpoint pages (server default 50), so repos past page 1
// silently vanished from the RAGAS picker past 50 repositories. Follow the
// cursor with a hard cap; hitting the cap warns (never silent).
describe('repoOkfService.list — cursor-following (#2200)', () => {
  beforeEach(() => {
    // mockReset (not clearAllMocks): the mockResolvedValueOnce queues of the
    // paging tests must not leak into the sibling describes
    mockGet.mockReset();
    // setup.js installs a FILE-LIFETIME jest.fn for console.warn — spyOn on
    // it leaks call history across tests. Assert on the shared mock and
    // clear its history per test instead.
    console.warn.mockClear();
  });
  afterEach(() => {
    mockGet.mockReset();
  });

  it('follows next_cursor across pages at limit=100 and concatenates the items', async () => {
    mockGet
      .mockResolvedValueOnce({ data: { items: [{ repo_id: 'a' }, { repo_id: 'b' }], next_cursor: 'c2' } })
      .mockResolvedValueOnce({ data: { items: [{ repo_id: 'c' }], next_cursor: null } });
    const repos = await repoOkfService.list({ stage: 'all' });
    expect(repos).toEqual([{ repo_id: 'a' }, { repo_id: 'b' }, { repo_id: 'c' }]);
    expect(mockGet.mock.calls[1][0]).toBe('/okf/repos?lifecycle=all&limit=100&cursor=c2');
  });

  it('stops after one request when there is no cursor (single-page venue)', async () => {
    mockGet.mockResolvedValue({ data: { items: [{ repo_id: 'a' }], next_cursor: null } });
    await repoOkfService.list();
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it('caps the loop and warns only when the catalogue truly continues', async () => {
    // LIST_PAGE_CAP + 1 full pages consumed by the loop, then the boundary
    // probe answers WITH items: a real truncation — warned.
    const pages = repoOkfService.LIST_PAGE_CAP + 2;
    for (let p = 0; p < pages; p++) {
      mockGet.mockResolvedValueOnce({ data: { items: [{ repo_id: `r${p}` }], next_cursor: `c${p + 1}` } });
    }
    const repos = await repoOkfService.list();
    expect(mockGet).toHaveBeenCalledTimes(pages);
    expect(repos).toHaveLength(pages);
    expect(console.warn).toHaveBeenCalled();
  });

  it('does not warn at an exact-multiple boundary (next_cursor on a full last page)', async () => {
    // pages 0..CAP come back FULL with a cursor (the server sets one on
    // every full page); the boundary probe (call CAP+2) answers EMPTY —
    // an exact multiple, not a truncation.
    let calls = 0;
    mockGet.mockImplementation(() => {
      calls += 1;
      const isProbe = calls > repoOkfService.LIST_PAGE_CAP + 1;
      return Promise.resolve(
        isProbe
          ? { data: { items: [], next_cursor: null } }
          : { data: { items: [{ repo_id: 'r' }], next_cursor: 'next' } }
      );
    });
    const repos = await repoOkfService.list();
    expect(repos.length).toBeGreaterThan(0);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('a mid-loop failure THROWS — the store must never be handed a partial catalogue', async () => {
    // The store replaces its lanes with exactly what it is handed, so a
    // partial catalogue silently drops the repositories it did not carry
    // — and the poll would then certify that partial catalogue as
    // "unchanged" forever. An error the operator can see is the honest
    // outcome; the poll reads the catalogue again on its next tick.
    mockGet
      .mockResolvedValueOnce({ data: { items: [{ repo_id: 'a' }], next_cursor: 'c2' } })
      .mockRejectedValueOnce(Object.assign(new Error('503'), { status: 503 }));
    await expect(repoOkfService.list({ stage: 'all' })).rejects.toThrow('503');
  });

  it('a first-page failure throws into the caller’s error path (nothing in hand)', async () => {
    mockGet.mockRejectedValueOnce(Object.assign(new Error('503'), { status: 503 }));
    await expect(repoOkfService.list()).rejects.toMatchObject({ status: 503 });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('a legacy bare-array body terminates the loop in one request', async () => {
    mockGet.mockResolvedValue({ data: [{ repo_id: 'a' }] });
    const repos = await repoOkfService.list();
    expect(repos).toEqual([{ repo_id: 'a' }]);
    expect(mockGet).toHaveBeenCalledTimes(1);
  });
});

// #1577 story 2 — the split client: preview (never throws, silent) + the
// confirm POST riding the story-1 route.
describe('repoOkfService.splitPreview / splitConcept (#1577 story 2)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('splitPreview GETs the split-preview route (no /api prefix) and resolves the body', async () => {
    mockGet.mockResolvedValue({
      data: {
        ok: true,
        concept_id: 'big',
        parts: [{ concept_id: 'big', path: 'docs/big.md', title: 'Big', chars: 120 }],
        ceiling: 250000,
        body_chars: 210
      }
    });
    const out = await repoOkfService.splitPreview('r-1', 'big');
    expect(mockGet.mock.calls[0][0]).toBe('/okf/repos/r-1/concepts/big/split-preview');
    expect(mockGet.mock.calls[0][2]).toMatchObject({ silent: true }); // the dialog owns refusals
    expect(out).toMatchObject({ ok: true, ceiling: 250000, parts: expect.any(Array) });
  });

  it('splitPreview maps a typed refusal to {ok:false, code, message, serverRefusal} without throwing', async () => {
    mockGet.mockRejectedValue({
      status: 409,
      data: { error: 'PART_ID_CONFLICT', message: 'would overwrite existing concept(s) big-part-2' },
      message: 'would overwrite existing concept(s) big-part-2'
    });
    const out = await repoOkfService.splitPreview('r-1', 'big');
    expect(out).toMatchObject({
      ok: false,
      code: 'PART_ID_CONFLICT',
      message: expect.stringContaining('big-part-2'),
      serverRefusal: true // the dialog renders the message verbatim, whatever the code
    });
  });

  it('splitPreview maps a transport failure to an honest failure shape (NOT a server refusal)', async () => {
    mockGet.mockRejectedValue({ status: 0, message: 'Network error. Please check your connection.' });
    const out = await repoOkfService.splitPreview('r-1', 'big');
    expect(out.ok).toBe(false);
    expect(out.message).toContain('Network error');
    expect(out.serverRefusal).toBeFalsy(); // the dialog's own error line, never "the server said"
  });

  it('splitConcept POSTs the story-1 split route (no /api prefix)', async () => {
    mockPost.mockResolvedValue({ data: { ok: true, concept_id: 'big', created: 1, updated: 1 } });
    const out = await repoOkfService.splitConcept('r-1', 'big', { sub: 'steward-1' });
    expect(mockPost.mock.calls[0][0]).toBe('/okf/repos/r-1/concepts/big/split');
    expect(mockPost.mock.calls[0][1]).toEqual({});
    expect(mockPost.mock.calls[0][2]).toMatchObject({ silent: true });
    expect(out).toMatchObject({ ok: true, created: 1 });
  });
});

// #2192 — the panel's ONE read. Measured 2026-11-26: every AccessPanel
// mount asked the server the same question about this repository's access
// through three different doors (the read, the group search, the user
// search), and each answer cost ~12 Keycloak admin calls. The summary
// endpoint answers it once.
describe('repoOkfService.getAccessSummary (#2192)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('GETs /okf/repos/:id/access/summary (no /api prefix), encoding the id', async () => {
    mockGet.mockResolvedValue({
      data: {
        restricted: true,
        required_scopes: ['okf:t:r-1:admin'],
        users: [{ user_id: 'u1', username: 'alice' }],
        groups: [{ group_id: 'g1', name: 'curators' }],
        role_state: { 'okf:t:r-1:read': 'present' },
        configured: true
      }
    });
    const out = await repoOkfService.getAccessSummary('r/1 x');
    const url = mockGet.mock.calls[0][0];
    expect(url).toBe('/okf/repos/r%2F1%20x/access/summary');
    expect(url.startsWith('/api/')).toBe(false);
    expect(out).toMatchObject({
      restricted: true,
      required_scopes: ['okf:t:r-1:admin'],
      configured: true
    });
    expect(out.users).toEqual([{ user_id: 'u1', username: 'alice' }]);
    expect(out.groups).toEqual([{ group_id: 'g1', name: 'curators' }]);
    expect(out.role_state).toEqual({ 'okf:t:r-1:read': 'present' });
  });

  it('an EMPTY body degrades to the empty shape — the panel never renders undefined', async () => {
    mockGet.mockResolvedValue({ data: null });
    const out = await repoOkfService.getAccessSummary('r-1');
    expect(out).toEqual({
      restricted: false,
      required_scopes: [],
      users: [],
      groups: [],
      role_state: {},
      configured: false
    });
  });
});
