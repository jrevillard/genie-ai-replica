'use strict';

jest.mock('@/services/conceptService', () => ({
  __esModule: true,
  default: { get: jest.fn(), resolveRepo: jest.fn() }
}));

const {
  isExternalUrl,
  fileTypeBadge,
  openRepositoryDocument,
  openOkfConcept,
  openOkfSource,
  downloadOkfConcept,
  fetchOkfConceptTitle,
  fetchOkfConcept,
  resolveOkfRepoId,
  okfRepoFailureNotice
} = require('@/utils/document-opener');
const conceptService = require('@/services/conceptService').default;

describe('isExternalUrl', () => {
  it('treats only absolute http(s) links as external', () => {
    expect(isExternalUrl('https://example.com/a.pdf')).toBe(true);
    expect(isExternalUrl('http://example.com')).toBe(true);
    expect(isExternalUrl('/api/files/1/download')).toBe(false);
    expect(isExternalUrl('')).toBe(false);
    expect(isExternalUrl(undefined)).toBe(false);
  });

  it('never treats placeholder templates as external', () => {
    expect(isExternalUrl('https://<HOST>/api/files/1')).toBe(false);
    expect(isExternalUrl('http://<PORT>/file')).toBe(false);
  });
});

describe('fileTypeBadge', () => {
  it('gives each supported family its own mark and tone', () => {
    expect(fileTypeBadge('eval.pdf')).toEqual({ label: 'PDF', tone: 'danger' });
    expect(fileTypeBadge('contract.docx')).toEqual({ label: 'DOC', tone: 'info' });
    expect(fileTypeBadge('budget.xlsx')).toEqual({ label: 'XLS', tone: 'success' });
    expect(fileTypeBadge('notes.md')).toEqual({ label: 'MD', tone: 'warning' });
    expect(fileTypeBadge('readme.txt')).toEqual({ label: 'TXT', tone: 'muted' });
  });

  it('falls back to the raw extension, upper-cased', () => {
    expect(fileTypeBadge('weird.qfx').label).toBe('QFX');
    expect(fileTypeBadge('').label).toBe('FILE');
  });
});

describe('openRepositoryDocument', () => {
  const originalFetch = global.fetch;
  const originalOpen = window.open;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;

  afterEach(() => {
    global.fetch = originalFetch;
    window.open = originalOpen;
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  });

  it('fetches with the session token and opens the blob', async () => {
    const blob = {};
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(blob) });
    global.fetch = fetchMock;
    const createObjectURL = jest.fn(() => 'blob:mock');
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = jest.fn();
    window.open = jest.fn();

    await openRepositoryDocument('doc-9', 'token-1');

    expect(fetchMock).toHaveBeenCalledWith(`${window.location.origin}/api/files/doc-9/viewbrowser`, {
      headers: { Authorization: 'Bearer token-1' }
    });
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(window.open).toHaveBeenCalledWith('blob:mock', '_blank');
  });

  it('refuses to fetch without a token', async () => {
    await expect(openRepositoryDocument('doc-9', null)).rejects.toThrow('Authentication token');
  });

  it('surfaces a failed fetch', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, statusText: 'Not Found' });
    await expect(openRepositoryDocument('doc-9', 'token-1')).rejects.toThrow('Not Found');
  });

  it('carries the HTTP status on the failure (W5: the caller distinguishes refusal from outage)', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 403, statusText: 'Forbidden' });
    await expect(openRepositoryDocument('doc-9', 'token-1')).rejects.toMatchObject({ status: 403 });
  });
});

describe('openOkfConcept (popup guard)', () => {
  const originalOpen = window.open;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;

  beforeEach(() => {
    conceptService.get.mockReset();
  });
  afterEach(() => {
    window.open = originalOpen;
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  });

  it('answers a failure when the popup is blocked — a swallowed tab is not a success', async () => {
    conceptService.get.mockResolvedValueOnce({ frontmatter: { title: 'Alpha' }, body: '# Alpha' });
    URL.createObjectURL = jest.fn(() => 'blob:mock');
    URL.revokeObjectURL = jest.fn();
    window.open = jest.fn(() => null);
    await expect(openOkfConcept('repo-1', 'alpha_concept')).rejects.toThrow();
    expect(URL.createObjectURL).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// CAP-4 (W5): the ORIGINAL SOURCE flow. A concept's narrowed sources[] name
// doc-repository documents; those open through the legacy fetch-blob flow,
// with the D4 refusal (403) and a gone file (404) resolving to the honest
// OKF_SOURCE_UNAVAILABLE code — a 500 stays a generic failure.
// ---------------------------------------------------------------------------
describe('openOkfSource (original source flow)', () => {
  const originalFetch = global.fetch;
  const originalOpen = window.open;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;

  afterEach(() => {
    global.fetch = originalFetch;
    window.open = originalOpen;
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  });

  function mockFetch(status, ok) {
    global.fetch = jest.fn().mockResolvedValue({
      ok: ok === undefined ? status < 400 : ok,
      status,
      statusText: status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : 'Internal Server Error',
      blob: () => Promise.resolve({})
    });
    URL.createObjectURL = jest.fn(() => 'blob:mock');
    URL.revokeObjectURL = jest.fn();
    window.open = jest.fn();
  }

  it('opens the source document through the legacy blob flow', async () => {
    mockFetch(200);
    await openOkfSource('doc-9', 'token-1');
    expect(global.fetch).toHaveBeenCalledWith(`${window.location.origin}/api/files/doc-9/viewbrowser`, {
      headers: { Authorization: 'Bearer token-1' }
    });
    expect(window.open).toHaveBeenCalledWith('blob:mock', '_blank');
  });

  it('maps the D4 refusal (403) to OKF_SOURCE_UNAVAILABLE', async () => {
    mockFetch(403);
    await expect(openOkfSource('doc-9', 'token-1')).rejects.toMatchObject({ code: 'OKF_SOURCE_UNAVAILABLE' });
  });

  it('maps a gone file (404) to OKF_SOURCE_UNAVAILABLE', async () => {
    mockFetch(404);
    await expect(openOkfSource('doc-9', 'token-1')).rejects.toMatchObject({ code: 'OKF_SOURCE_UNAVAILABLE' });
  });

  it('a 500 stays a generic failure (transient outage, not unavailability)', async () => {
    mockFetch(500);
    await expect(openOkfSource('doc-9', 'token-1')).rejects.toMatchObject({ status: 500 });
  });

  it('a missing file id is unavailable before any fetch', async () => {
    global.fetch = jest.fn();
    await expect(openOkfSource(null, 'token-1')).rejects.toMatchObject({ code: 'OKF_SOURCE_UNAVAILABLE' });
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// CAP-3 (chat-source resolution): the OKF concept open/download/title flows.
// A concept resolves through conceptService (the okf-server route under the
// caller's own scope) — NEVER through the /api/files family, which cannot
// resolve a concept on any creation origin.
// ---------------------------------------------------------------------------
describe('OKF concept flows (document-opener)', () => {
  const originalOpen = window.open;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;

  afterEach(() => {
    window.open = originalOpen;
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    jest.clearAllMocks();
  });

  it('openOkfConcept renders the markdown and opens the blob in a new tab', async () => {
    conceptService.get.mockResolvedValueOnce({ frontmatter: { title: 'Alpha Concept' }, body: '# Body\n\nText.' });
    const createObjectURL = jest.fn(() => 'blob:concept');
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = jest.fn();
    // window.open answers the opened WindowProxy or null when blocked —
    // the stub mirrors the real contract, or the popup guard would fire.
    window.open = jest.fn(() => ({}));
    // jsdom's Blob lacks .text() — carry the constructor parts on the instance.
    const RealBlob = global.Blob;
    global.Blob = class extends RealBlob {
      constructor(parts, opts) {
        super(parts, opts);
        this._parts = parts;
      }
    };

    try {
      await openOkfConcept('repo-1', 'alpha_concept');
    } finally {
      global.Blob = RealBlob;
    }

    expect(conceptService.get).toHaveBeenCalledWith('repo-1', 'alpha_concept');

    expect(createObjectURL).toHaveBeenCalled();
    const blob = createObjectURL.mock.calls[0][0];
    expect(blob.type).toBe('text/html');
    const html = blob._parts.join('');
    expect(html).toContain('<h1>Alpha Concept</h1>');
    expect(html).toContain('<h1>Body</h1>');
    expect(window.open).toHaveBeenCalledWith('blob:concept', '_blank');
  });

  it('a carried citation version pins the read — the flag rides the meta back (#2113)', async () => {
    conceptService.get.mockResolvedValueOnce({
      frontmatter: { title: 'Alpha Concept' },
      bundle_version_mismatch: { requested: 'bv-3', served: 'bv-7' }
    });
    const meta = await fetchOkfConcept('repo-1', 'alpha_concept', { bundleVersion: 'bv-3' });
    expect(conceptService.get).toHaveBeenCalledWith('repo-1', 'alpha_concept', { bundleVersion: 'bv-3' });
    expect(meta.bundle_version_mismatch).toEqual({ requested: 'bv-3', served: 'bv-7' });
  });

  it('openOkfConcept refuses identity-less citations with the unavailable code', async () => {
    await expect(openOkfConcept(null, 'alpha_concept')).rejects.toMatchObject({ code: 'OKF_CONCEPT_UNAVAILABLE' });
    expect(conceptService.get).not.toHaveBeenCalled();
  });

  it('openOkfConcept maps an unavailable concept (404 null) to the unavailable code', async () => {
    conceptService.get.mockResolvedValueOnce(null); // 404/501 → null: fenced or gone
    await expect(openOkfConcept('repo-1', 'ghost')).rejects.toMatchObject({ code: 'OKF_CONCEPT_UNAVAILABLE' });
  });

  // Review fix (2026-11-07): conceptService.get THROWS on a 403 (it maps only
  // 404/501 to null) — a correct authz refusal for this concept (the
  // closed-mode scope gate) rendered as a generic open failure. Same honest
  // unavailable code as the anti-enumeration 404.
  it('openOkfConcept maps a 403 refusal to the unavailable code too', async () => {
    const refused = new Error('Forbidden');
    refused.status = 403;
    conceptService.get.mockRejectedValueOnce(refused);
    await expect(openOkfConcept('repo-1', 'fenced')).rejects.toMatchObject({ code: 'OKF_CONCEPT_UNAVAILABLE' });
  });

  it('a 500 on the concept fetch stays a generic failure (transient, not unavailability)', async () => {
    const boom = new Error('Internal Server Error');
    boom.status = 500;
    conceptService.get.mockRejectedValueOnce(boom);
    await expect(openOkfConcept('repo-1', 'flaky')).rejects.toMatchObject({ status: 500 });
  });

  // Review fix (2026-11-07): the ASCII \w sanitizer turned any non-Latin
  // title into all-underscores — the UI ships 14 locales.
  it('downloadOkfConcept keeps non-Latin titles readable in the filename', async () => {
    conceptService.get.mockResolvedValueOnce({ frontmatter: { title: '采购指南' }, body: '# Body' });
    URL.createObjectURL = jest.fn(() => 'blob:dl');
    URL.revokeObjectURL = jest.fn();
    const click = jest.fn();
    const remove = jest.fn();
    const anchor = {
      click,
      remove,
      set href(v) {
        this._href = v;
      },
      get href() {
        return this._href;
      }
    };
    const appendChild = jest.spyOn(document.body, 'appendChild').mockImplementation(() => {});
    const createElement = jest.spyOn(document, 'createElement').mockReturnValue(anchor);

    await downloadOkfConcept('repo-1', 'guide');

    expect(anchor.download).toBe('采购指南.md');
    appendChild.mockRestore();
    createElement.mockRestore();
  });

  it('downloadOkfConcept saves the markdown body as <title>.md', async () => {
    conceptService.get.mockResolvedValueOnce({ frontmatter: { title: 'Alpha Concept' }, body: '# Body' });
    URL.createObjectURL = jest.fn(() => 'blob:dl');
    URL.revokeObjectURL = jest.fn();
    const click = jest.fn();
    const remove = jest.fn();
    const anchor = {
      click,
      remove,
      set href(v) {
        this._href = v;
      },
      get href() {
        return this._href;
      }
    };
    const appendChild = jest.spyOn(document.body, 'appendChild').mockImplementation(() => {});
    const createElement = jest.spyOn(document, 'createElement').mockReturnValue(anchor);

    await downloadOkfConcept('repo-1', 'alpha_concept');

    expect(createElement).toHaveBeenCalledWith('a');
    expect(anchor.download).toBe('Alpha Concept.md');
    expect(click).toHaveBeenCalled();
    expect(remove).toHaveBeenCalled();
    expect(appendChild).toHaveBeenCalled();
    appendChild.mockRestore();
    createElement.mockRestore();
  });

  it('fetchOkfConceptTitle resolves the frontmatter title; null when unavailable', async () => {
    conceptService.get.mockResolvedValueOnce({ frontmatter: { title: 'Alpha Concept' }, body: '' });
    await expect(fetchOkfConceptTitle('repo-1', 'alpha_concept')).resolves.toBe('Alpha Concept');
    conceptService.get.mockResolvedValueOnce(null);
    await expect(fetchOkfConceptTitle('repo-1', 'ghost')).resolves.toBeNull();
  });

  it('fetchOkfConceptTitle falls back to the humanized id when frontmatter lacks a title', async () => {
    conceptService.get.mockResolvedValueOnce({ frontmatter: {}, body: '' });
    await expect(fetchOkfConceptTitle('repo-1', 'alpha_two')).resolves.toBe('alpha two');
  });
});

// ---------------------------------------------------------------------------
// resolveOkfRepoId (#2184): the live repository resolution behind a
// repo-less citation row. ONE answer for every surface: the resolved
// repository, or the reason it could not be resolved.
// ---------------------------------------------------------------------------
describe('resolveOkfRepoId', () => {
  beforeEach(() => {
    conceptService.resolveRepo.mockReset();
  });

  it('answers the repository that serves the concept', async () => {
    conceptService.resolveRepo.mockResolvedValueOnce({ repo_id: 'repo-1', bundle_version: 'v3' });
    await expect(resolveOkfRepoId('alpha_concept')).resolves.toEqual({
      repoId: 'repo-1',
      status: 'resolved'
    });
  });

  it('answers unavailable when no visible repository holds the concept', async () => {
    conceptService.resolveRepo.mockResolvedValueOnce(null);
    await expect(resolveOkfRepoId('alpha_concept')).resolves.toEqual({
      repoId: null,
      status: 'unavailable'
    });
  });

  it('answers failed when the session is rejected — the login redirect is not guaranteed', async () => {
    // httpService redirects only when the stored user is missing or expired;
    // a rejected token with a valid stored user answers 401 with NO redirect,
    // so the failure must still be ANSWERED (generic open error), never
    // swallowed as a silent session hand-off.
    const err = new Error('unauthorized');
    err.status = 401;
    conceptService.resolveRepo.mockRejectedValueOnce(err);
    await expect(resolveOkfRepoId('alpha_concept')).resolves.toEqual({
      repoId: null,
      status: 'failed'
    });
  });

  it('answers failed on any other failure — a transport failure proves nothing about availability', async () => {
    conceptService.resolveRepo.mockRejectedValueOnce(new Error('network down'));
    await expect(resolveOkfRepoId('alpha_concept')).resolves.toEqual({
      repoId: null,
      status: 'failed'
    });
  });
});

describe('okfRepoFailureNotice', () => {
  it('gives the honest notice for a refusal and the generic error for a failure', () => {
    expect(okfRepoFailureNotice('unavailable')).toEqual({
      level: 'info',
      key: 'chatbot.okfSourceUnavailable',
      fallback: 'This source is not available to view.'
    });
    expect(okfRepoFailureNotice('failed')).toEqual({
      level: 'error',
      key: 'chatbot.documentOpenError',
      fallback: 'Could not open the document'
    });
  });

  it('answers every failure with the generic error — silence is never an answer', () => {
    expect(okfRepoFailureNotice('failed')).toEqual({
      level: 'error',
      key: 'chatbot.documentOpenError',
      fallback: 'Could not open the document'
    });
  });
});
