// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Story 2.8 — PII client (fail-closed), service discovery: the sidecar is the only advisory path — pii-precheck removed as unwired dead code (!622 wave 2, #78673).
// (scanConcept states, gate matrix, version record, doc refs), route.

jest.mock('../shared-lib/db-connection-service', () => {
  const mockDb = require('./mocks/arango-mock').createMockDb();
  return { getConnection: jest.fn(() => Promise.resolve(mockDb)), __mockDb: mockDb };
});
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn(async (name, fn) => fn({ setAttribute: jest.fn() }))
}));
jest.mock('../shared-lib/metrics', () => ({
  getMeter: () => ({ createCounter: () => ({ add: jest.fn() }) })
}));

// Mock axios BEFORE requiring modules that use it.
const mockSidecarPost = jest.fn();
jest.mock('axios', () => ({
  default: { get: jest.fn() },
  get: jest.fn(),
  post: jest.fn(),
  create: jest.fn(() => ({ post: mockSidecarPost }))
}));

// ONE shared real instance: the barrel's pii composer and this file's
// handle must be the SAME object, or a spy on scan never reaches the domain
// (the pre-factory module was a singleton for free).
jest.mock('../src/adapters/pii/client', () => {
  const real = jest.requireActual('../src/adapters/pii/client');
  let shared = null;
  return {
    createPiiClient: (deps) => (shared = shared || real.createPiiClient(deps))
  };
});
const { createPiiClient } = require('../src/adapters/pii/client');
const piiClient = createPiiClient({ config: require('../src/host/config') });
// ─── pii-client (fail-closed) ───────────────────────────────────────────────

describe('pii-client (fail-closed)', () => {
  it('maps a sidecar transport failure to state=error (NEVER clean)', async () => {
    mockSidecarPost.mockRejectedValue({ code: 'ECONNREFUSED' });
    const out = await piiClient.scanOne('c1', 'text');
    expect(out.state).toBe('error');
    expect(out.error).toBe('ECONNREFUSED');
  });

  it('maps an HTTP 500 to state=error', async () => {
    mockSidecarPost.mockRejectedValue({ response: { status: 500 } });
    const out = await piiClient.scan([{ id: 'c', text: 't' }]);
    expect(out.state).toBe('error');
    expect(out.error).toBe('HTTP_500');
  });

  it('passes results through on success', async () => {
    mockSidecarPost.mockResolvedValue({
      data: { results: [{ id: 'c1', hits: [], counts_by_type: {}, redacted_text: 't' }] }
    });
    const out = await piiClient.scanOne('c1', 'text');
    expect(out.state).toBe('ok');
    expect(out.results).toBeUndefined();
    expect(out.redacted_text).toBe('t');
  });
});

// ─── pii-service (with the mocked DB) ────────────────────────────────────────

const mockDb = require('../shared-lib/db-connection-service').__mockDb;
const piiService = require('../src/host/composition').piiService;

describe('pii-service', () => {
  beforeEach(() => {
    mockDb._reset();
    jest.clearAllMocks();
  });

  // Two-region scan responses (frontmatter + body) — the region-split scan
  // (2026-09-09 remediation) validates results.length === texts.length.
  const sidecarRegions = (fmHits, bodyHits, fmText = '', bodyText = '') => ({
    data: {
      results: [
        { id: 'frontmatter', text: fmText, hits: fmHits, counts_by_type: {} },
        { id: 'body', text: bodyText, hits: bodyHits, counts_by_type: {} }
      ]
    }
  });
  const fmClean = [[], [], '', ''];

  it('scanConcept(clean) → creates meta doc with pii_state=clean', async () => {
    mockSidecarPost.mockResolvedValue(sidecarRegions(...fmClean));
    const r = await piiService.scanConcept('repoA', 'c1', { title: 'T' }, 'body text');
    expect(r.pii_state).toBe('clean');
    const doc = mockDb._stores.okf_concepts_meta && Object.values(mockDb._stores.okf_concepts_meta)[0];
    expect(doc.pii_state).toBe('clean');
    expect(doc.repo_id).toBe('repoA');
  });

  it('scanConcept(hit) → persists counts only (NFR-P2) + returns occurrences', async () => {
    mockSidecarPost.mockResolvedValue(
      sidecarRegions([], [{ type: 'EMAIL_ADDRESS', start: 0, end: 11, score: 0.9 }], '', 'john@x.org hi')
    );
    const r = await piiService.scanConcept('repoA', 'c1', {}, 'john@x.org hi');
    expect(r.pii_state).toBe('hit');
    expect(r.pii_hits_summary).toEqual({ EMAIL_ADDRESS: 1 });
    expect(r.occurrences).toHaveLength(1); // panel payload rides the scan
    const doc = Object.values(mockDb._stores.okf_concepts_meta)[0];
    expect(doc.pii_hits_summary).toEqual({ EMAIL_ADDRESS: 1 });
    expect(JSON.stringify(doc)).not.toContain('john@x.org'); // raw PII never persisted
  });

  it('scanConcept(sidecar down) → pii_state=error (fail-closed)', async () => {
    mockSidecarPost.mockRejectedValue({ code: 'ETIMEDOUT' });
    const r = await piiService.scanConcept('repoA', 'cE', {}, 'body');
    expect(r.pii_state).toBe('error');
  });

  it('upsert is idempotent — second scan updates, not duplicates', async () => {
    mockSidecarPost.mockResolvedValue(sidecarRegions(...fmClean));
    await piiService.scanConcept('repoA', 'c1', {}, 'x');
    mockSidecarPost.mockResolvedValue(sidecarRegions([], [{ type: 'PERSON', start: 0, end: 4, score: 0.8 }], '', 'y'));
    await piiService.scanConcept('repoA', 'c1', {}, 'y');
    const docs = Object.values(mockDb._stores.okf_concepts_meta);
    expect(docs.length).toBe(1);
    expect(docs[0].pii_state).toBe('hit');
  });

  describe('assertPiiClean gate matrix (marker + per-concept, code-review #3)', () => {
    const programGate = (states, marker = 'complete') => {
      mockDb.query.mockResolvedValue({ all: async () => states });
      mockDb._stores.okf_repositories = { r: { repo_id: 'r', _key: 'r', pii_scan_status: marker } };
    };
    it('blocks on hit even when the repo is marked scanned', async () => {
      programGate([{ state: 'hit', n: 2 }]);
      const g = await piiService.assertPiiClean('r');
      expect(g.blocked).toBe(true);
      expect(g.reasons.some((x) => x.includes('PII hits'))).toBe(true);
    });
    it('blocks on error', async () => {
      programGate([{ state: 'error', n: 1 }]);
      expect((await piiService.assertPiiClean('r')).blocked).toBe(true);
    });
    it('blocks when the repo has NOT completed a scan (unscanned content)', async () => {
      programGate([], 'pending');
      const g = await piiService.assertPiiClean('r');
      expect(g.blocked).toBe(true);
      expect(g.reasons[0]).toContain('has not completed a PII scan');
    });
    it('open when scanned + all clean', async () => {
      programGate([{ state: 'clean', n: 5 }]);
      expect((await piiService.assertPiiClean('r')).blocked).toBe(false);
    });
    it('open when scanned + ZERO concept docs (nothing to leak)', async () => {
      programGate([], 'complete');
      expect((await piiService.assertPiiClean('r')).blocked).toBe(false);
    });
  });

  it('recordIngestVersion derives version_id from the files doc hash', async () => {
    mockDb._stores.files = {
      f1: { file_id: 'f1', file_hash: 'abcdef1234567890abcdef', uploaded_date: '2026-08-14T00:00:00Z' }
    };
    mockDb._stores.okf_repositories = { r1: { repo_id: 'r1', _key: 'r1', name: 'R' } };
    const v = await piiService.recordIngestVersion('r1', { file_id: 'f1', curator: { sub: 'u1' } });
    expect(v.version_id).toBe('sha256:abcdef1234567890');
    expect(v.uploaded_at).toBe('2026-08-14T00:00:00Z');
    expect(mockDb._stores.okf_repositories.r1.last_ingest.curator.sub).toBe('u1');
  });

  it('getDocumentReference reuses the doc-repo endpoints', () => {
    const ref = piiService.getDocumentReference('f1');
    expect(ref.view_url).toBe('/api/files/f1/view');
    expect(ref.download_url).toBe('/api/files/f1/download');
    expect(piiService.getDocumentReference(null)).toBeNull();
  });
});

// ─── code-review additions: fetch/discovery (fail-closed), untested paths, retry ─

describe('fetchFileBytes + discovery (code-review #1/#8)', () => {
  it('reads base64 from res.data.data.base64 (doc-repo viewFile shape) + decodes', async () => {
    const axios = require('axios');
    axios.get.mockResolvedValue({
      data: { success: true, data: { base64: Buffer.from('hello').toString('base64') } }
    });
    const bytes = await piiService.fetchFileBytes('f1');
    expect(bytes.toString('utf-8')).toBe('hello');
  });

  it('FAIL-CLOSED: a doc-repo fetch failure THROWS (never empty→clean)', async () => {
    const axios = require('axios');
    axios.get.mockRejectedValue({ response: { status: 503 } });
    await expect(piiService.fetchFileBytes('f1')).rejects.toThrow(/doc-repo view fetch failed/);
  });

  it('FAIL-CLOSED: missing base64 throws (never empty→clean)', async () => {
    const axios = require('axios');
    axios.get.mockResolvedValue({ data: { success: true, data: {} } });
    await expect(piiService.fetchFileBytes('f1')).rejects.toThrow(/no base64/);
  });

  it('discoverRepoFiles keeps only scannable text files + sorts newest-first', async () => {
    mockDb._stores.files = {
      a: { file_id: 'a', repo_id: 'r1', file_type: 'text/markdown', uploaded_date: '2026-08-01T00:00:00Z' },
      b: { file_id: 'b', repo_id: 'r1', file_type: 'application/zip', uploaded_date: '2026-08-02T00:00:00Z' },
      c: { file_id: 'c', repo_id: 'r1', file_type: 'text/plain', uploaded_date: '2026-08-03T00:00:00Z' }
    };
    // The service uses db.query (aql) for discovery — program the mock.
    mockDb.query.mockResolvedValue({
      all: async () => [
        { file_id: 'c', file_name: 'c', file_type: 'text/plain' },
        { file_id: 'a', file_name: 'a', file_type: 'text/markdown' }
      ]
    });
    const axios = require('axios');
    axios.get.mockResolvedValue({ data: { success: true, data: { base64: Buffer.from('x').toString('base64') } } });
    const out = await piiService.discoverRepoFiles('r1');
    expect(out.map((c) => c.file_id)).toEqual(['c', 'a']); // zip 'b' skipped, DESC order
  });
});

describe('recordIngestVersion + doc refs (code-review #10/#16)', () => {
  it('handles a file doc with no hash → version_id null (no crash)', async () => {
    mockDb._stores.files = { f1: { file_id: 'f1', uploaded_date: '2026-08-14T00:00:00Z' } }; // no file_hash
    mockDb._stores.okf_repositories = { r1: { repo_id: 'r1', _key: 'r1' } };
    const v = await piiService.recordIngestVersion('r1', {
      file_id: 'f1',
      curator: { sub: 'u', source_ip: '1.2.3.4' }
    });
    expect(v.version_id).toBeNull();
    expect(v.curator.source_ip).toBeUndefined(); // source_ip never persisted (#10)
  });

  it('getRepoDocumentReferences returns view/download URLs for the repo files', async () => {
    mockDb.query.mockResolvedValue({ all: async () => ['f1', 'f2'] });
    const refs = await piiService.getRepoDocumentReferences('r1');
    expect(refs).toEqual([
      { file_id: 'f1', view_url: '/api/files/f1/view', download_url: '/api/files/f1/download' },
      { file_id: 'f2', view_url: '/api/files/f2/view', download_url: '/api/files/f2/download' }
    ]);
  });

  it('flattenFrontmatter recurses into nested objects/arrays (#4)', () => {
    const flat = piiService.flattenFrontmatter({
      title: 'T',
      meta: { author: { name: 'john.smith@x.org' } },
      tags: ['a', 'b']
    });
    expect(flat).toContain('john.smith@x.org');
    expect(flat).toContain('T');
  });
});

describe('pii-client retry + payload validation (code-review #2/#17)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('recovers on a transient failure then succeeds', async () => {
    mockSidecarPost
      .mockRejectedValueOnce({ code: 'ECONNRESET' })
      .mockResolvedValueOnce({ data: { results: [{ id: 'c1', hits: [], counts_by_type: {}, redacted_text: 't' }] } });
    const p = piiClient.scan([{ id: 'c1', text: 't' }]);
    // Fast-forward past the 250ms backoff
    await jest.runAllTimersAsync();
    const out = await p;
    expect(out.state).toBe('ok');
    expect(out.results[0].id).toBe('c1');
  });

  it('treats a 200 with malformed body as FAIL-CLOSED error (never clean)', async () => {
    mockSidecarPost.mockResolvedValue({ data: { results: null } }); // malformed
    const p = piiClient.scan([{ id: 'c1', text: 't' }]);
    await jest.runAllTimersAsync(); // advance the backoff
    const out = await p;
    expect(out.state).toBe('error');
    expect(out.error).toBe('UNKNOWN');
  });
});

// ─── Discovery: BOTH repo stamps, unioned (the file-discovery stamp bug) ─────
//
// A repo built from uploads carries source documents stamped `okf_repo_id`
// (producer-documents stampSources) with `repo_id: null`. Discovery filtered on
// `repo_id` alone, so it matched ZERO rows: the scan examined nothing, the
// repo was still stamped "PII scanned / complete", and every source stayed
// unscanned. A bundle artifact carries `repo_id`, so both stamps must be read.

describe('discoverRepoFiles — reads BOTH repo stamps (okf_repo_id + repo_id)', () => {
  const base64 = Buffer.from('x').toString('base64');

  /** Program the mock's query router by which stamp each AQL filters on. */
  function programFiles(files) {
    mockDb.query.mockImplementation(async (q, bind) => {
      const text = String(typeof q === 'string' ? q : (q && q.query) || '');
      const stamp = text.includes('f.okf_repo_id ==') ? 'okf_repo_id' : 'repo_id';
      const rid = bind && bind.repo_id;
      const rows = files
        .filter((f) => f[stamp] === rid)
        .map((f) => ({
          file_id: f.file_id,
          file_name: f.file_name || f.file_id,
          file_type: f.file_type,
          uploaded_date: f.uploaded_date
        }))
        .sort((a, b) => (String(a.uploaded_date) < String(b.uploaded_date) ? 1 : -1));
      return { all: async () => rows };
    });
    const axios = require('axios');
    axios.get.mockResolvedValue({ data: { success: true, data: { base64 } } });
  }

  beforeEach(() => {
    mockDb._reset();
    jest.clearAllMocks();
  });

  test('finds a source document stamped okf_repo_id ONLY (repo_id null) — the production case', async () => {
    programFiles([
      {
        file_id: 'src1',
        okf_repo_id: 'r1',
        repo_id: null,
        file_type: 'text/markdown',
        uploaded_date: '2026-08-01T00:00:00Z'
      }
    ]);
    const out = await piiService.discoverRepoFiles('r1');
    expect(out.map((c) => c.file_id)).toEqual(['src1']); // previously matched ZERO rows
  });

  test('still finds a bundle artifact stamped repo_id ONLY (no regression)', async () => {
    programFiles([{ file_id: 'bundle.zip', repo_id: 'r1', file_type: 'text/markdown' }]);
    const out = await piiService.discoverRepoFiles('r1');
    expect(out.map((c) => c.file_id)).toEqual(['bundle.zip']);
  });

  test('a file stamped BOTH ways is discovered EXACTLY ONCE (dedup by file_id)', async () => {
    programFiles([
      { file_id: 'both', okf_repo_id: 'r1', repo_id: 'r1', file_type: 'text/plain' },
      { file_id: 'only_source', okf_repo_id: 'r1', file_type: 'text/plain' }
    ]);
    const out = await piiService.discoverRepoFiles('r1');
    const ids = out.map((c) => c.file_id);
    expect(ids.filter((i) => i === 'both')).toHaveLength(1);
    expect(ids.sort()).toEqual(['both', 'only_source']);
  });

  test('the two stamp queries are SEPARATE single-field filters (index-friendly, no ||)', async () => {
    programFiles([]);
    await piiService.discoverRepoFiles('r1');
    expect(mockDb.query).toHaveBeenCalledTimes(2);
    const queries = mockDb.query.mock.calls.map((c) => String(c[0]));
    expect(queries.some((q) => q.includes('f.okf_repo_id =='))).toBe(true);
    expect(queries.some((q) => /f\.repo_id ==/.test(q))).toBe(true);
    for (const q of queries) expect(q).not.toContain('||'); // `a || b` cannot use an index
    // the repo_id VALUE is bound, never inlined
    for (const call of mockDb.query.mock.calls) expect(call[1]).toEqual({ repo_id: 'r1' });
  });

  test('NON-SCANNABLE types are still skipped with the warn (never a false clean)', async () => {
    const { logger } = require('../shared-lib/logger');
    programFiles([
      { file_id: 'ok.md', okf_repo_id: 'r1', file_type: 'text/markdown' },
      { file_id: 'bad.pdf', okf_repo_id: 'r1', file_type: 'application/pdf' },
      { file_id: 'bad.zip', okf_repo_id: 'r1', file_type: 'application/zip' }
    ]);
    const out = await piiService.discoverRepoFiles('r1');
    expect(out.map((c) => c.file_id)).toEqual(['ok.md']);
    const skipped = logger.warn.mock.calls.filter((c) => String(c[0]).includes('non-text file'));
    expect(skipped).toHaveLength(2);
    expect(skipped.map((c) => c[1].file_id).sort()).toEqual(['bad.pdf', 'bad.zip']);
  });

  test("another repo's files are NEVER discovered (the stamp is not a prefix match)", async () => {
    programFiles([
      { file_id: 'mine', okf_repo_id: 'r1', file_type: 'text/markdown' },
      { file_id: 'theirs', okf_repo_id: 'r10', file_type: 'text/markdown' }
    ]);
    expect((await piiService.discoverRepoFiles('r1')).map((c) => c.file_id)).toEqual(['mine']);
  });

  test('newest first across BOTH stamps (recordIngestVersion takes sourceFileIds[0])', async () => {
    programFiles([
      { file_id: 'old', repo_id: 'r1', file_type: 'text/markdown', uploaded_date: '2026-08-01T00:00:00Z' },
      { file_id: 'new', okf_repo_id: 'r1', file_type: 'text/markdown', uploaded_date: '2026-08-09T00:00:00Z' },
      { file_id: 'mid', repo_id: 'r1', file_type: 'text/markdown', uploaded_date: '2026-08-05T00:00:00Z' }
    ]);
    expect((await piiService.discoverRepoFiles('r1')).map((c) => c.file_id)).toEqual(['new', 'mid', 'old']);
  });

  test('getRepoDocumentReferences keeps its own repo_id query (unchanged)', async () => {
    mockDb.query.mockResolvedValue({ all: async () => ['f1'] });
    const refs = await piiService.getRepoDocumentReferences('r1');
    expect(refs).toHaveLength(1);
    const q = String(mockDb.query.mock.calls[0][0].query);
    expect(q).toContain('FILTER f.repo_id ==');
  });
});

// ─── The failure REASON is persisted (so a fail-closed block is diagnosable) ──

describe('scanConcept — pii_scan_error reason persistence', () => {
  const sidecarRegions = (fmHits, bodyHits, fmText = '', bodyText = '') => ({
    data: {
      results: [
        { id: 'frontmatter', text: fmText, hits: fmHits, counts_by_type: {} },
        { id: 'body', text: bodyText, hits: bodyHits, counts_by_type: {} }
      ]
    }
  });
  const metaDoc = () => Object.values(mockDb._stores.okf_concepts_meta)[0];

  beforeEach(() => {
    mockDb._reset();
    jest.clearAllMocks();
  });

  test('a transport failure PERSISTS the reason (error class + message)', async () => {
    mockSidecarPost.mockRejectedValue({ code: 'ECONNREFUSED' });
    const r = await piiService.scanConcept('repoA', 'cE', {}, 'body');
    expect(r.pii_state).toBe('error');
    expect(r.pii_scan_error).toEqual({
      error_class: 'ECONNREFUSED',
      message: 'PII scan failed (ECONNREFUSED)',
      at: expect.any(String)
    });
    const doc = metaDoc();
    expect(doc.pii_state).toBe('error');
    expect(doc.pii_scan_error.error_class).toBe('ECONNREFUSED');
    expect(doc.pii_scan_error.message).toContain('ECONNREFUSED');
    expect(doc.pii_scan_error.at).toBeTruthy();
  });

  test('the persisted reason carries NO flagged PII values (NFR-P2)', async () => {
    // Content carries a name + an email; the sidecar then fails.
    mockSidecarPost.mockRejectedValue({ code: 'ECONNRESET' });
    const body = 'Contact Maria Lopez at maria.lopez@secret-agency.gov for the record';
    await piiService.scanConcept('repoA', 'cE', { author: 'Maria Lopez' }, body);
    const persisted = JSON.stringify(metaDoc().pii_scan_error);
    expect(persisted).toContain('ECONNRESET'); // the class IS persisted
    expect(persisted).not.toContain('Maria');
    expect(persisted).not.toContain('maria.lopez');
    expect(persisted).not.toContain('secret-agency.gov');
  });

  test('a LATER SUCCESSFUL scan CLEARS the stale reason', async () => {
    mockSidecarPost.mockRejectedValue({ code: 'ETIMEDOUT' });
    await piiService.scanConcept('repoA', 'c1', {}, 'body');
    expect(metaDoc().pii_scan_error).not.toBeNull();
    mockSidecarPost.mockResolvedValue(sidecarRegions([], [], '', 'body'));
    const r = await piiService.scanConcept('repoA', 'c1', {}, 'body');
    expect(r.pii_state).toBe('clean');
    expect(metaDoc().pii_scan_error).toBeNull(); // not left advertising a dead sidecar
  });

  test('a scan that THROWS (not a transport error) still lands fail-CLOSED with a reason', async () => {
    // pii-client is fail-CLOSED by contract and never throws — but if it ever
    // does, the escape must NOT reach the caller (which would record 'error'
    // with no pii_state write at all). It must land as 'error' WITH a reason.
    const spy = jest
      .spyOn(piiClient, 'scan')
      .mockRejectedValue(Object.assign(new Error('db gone'), { code: 'ESOCKET' }));
    const r = await piiService.scanConcept('repoA', 'cT', {}, 'body');
    expect(r.pii_state).toBe('error'); // fail-CLOSED, never 'clean'
    expect(r.pii_scan_error.error_class).toBe('ESOCKET');
    expect(r.pii_scan_error.message).toContain('db gone');
    // …and it IS persisted, so the row explains itself.
    expect(metaDoc().pii_scan_error.error_class).toBe('ESOCKET');
    spy.mockRestore();
  });

  test('the persisted message is bounded and single-line (never an unbounded blob)', async () => {
    // The class is what pii-client returns; a huge/multi-line message arrives
    // on the throw path. Either way the stored string must be capped+flattened.
    mockSidecarPost.mockRejectedValue({ code: 'ETIMEDOUT' });
    const r = await piiService.scanConcept('repoA', 'cL', {}, 'body');
    expect(r.pii_scan_error.message.length).toBeLessThanOrEqual(200);
    expect(r.pii_scan_error.message).not.toMatch(/[\r\n]/);

    const spy = jest
      .spyOn(piiClient, 'scan')
      .mockRejectedValue(Object.assign(new Error('line1\n' + 'z'.repeat(5000)), { code: 'ETIMEDOUT' }));
    const r2 = await piiService.scanConcept('repoA', 'cL2', {}, 'body');
    expect(r2.pii_scan_error.message.length).toBeLessThanOrEqual(200);
    expect(r2.pii_scan_error.message).not.toMatch(/[\r\n]/);
    expect(r2.pii_scan_error.message.startsWith('line1 zzz')).toBe(true);
    spy.mockRestore();
  });
});

// ─── scanRepoConcepts — the tally guard (#2430) ──────────────────────────────
// A completed pass that flags an implausible share of a repository is not
// evidence — it is a degraded scanner or a mid-run accept-ledger race being
// attested as compliance. The guard refuses the PASS (PII_SCAN_FAILED): no
// repo stamp, the run doc lands 'failed' carrying the tally, the operator
// re-runs. A normal pass (mixed verdicts) and a small repo (below the floor)
// must never trip it.
describe('scanRepoConcepts — the tally guard (#2430)', () => {
  beforeEach(() => {
    mockDb._reset();
    jest.clearAllMocks();
    delete process.env.PII_SCAN_HIT_RATIO_CLAMP;
    delete process.env.PII_SCAN_CLAMP_MIN_SCANNED;
  });

  // Seed n concepts (the first hitCount carry a real email shape), a repo doc
  // at pii_scan_status 'pending', the two AQL surfaces the pass reads (the
  // concept-id listing and the gate's COLLECT queries), and a sidecar that
  // flags only payloads whose scanned text carries the email.
  // #2516 — legacyCount of the HIT rows carry a whole-concept accept written
  // BEFORE #2245 pinning (no accepted_sig — it suppresses nothing);
  // editedCount carry a pinned accept whose signature no longer matches.
  // Both void on the rescan; only the LEGACY void is exempt from the clamp.
  function seedRepo(n, hitCount, legacyCount = 0, editedCount = 0) {
    for (let i = 1; i <= n; i++) {
      const hit = i <= hitCount;
      const cid = 'c' + String(i).padStart(3, '0');
      const accept =
        hit && i <= legacyCount
          ? { action: 'accept_all_findings', by: 'steward', at: '2026-11-18T10:00:00Z' }
          : hit && n - i < editedCount
            ? { action: 'accept_all_findings', by: 'steward', at: '2026-11-18T10:00:00Z', accepted_sig: 'stale-sig' }
            : null;
      mockDb.collection('okf_concepts_meta').save({
        _key: 'r1-' + cid, // the mock keys by _key || repo_id — without an
        // explicit key every row lands under 'r1' and overwrites the last
        repo_id: 'r1',
        concept_id: cid,
        frontmatter: {},
        body: hit ? 'john@x.org hi' : 'plain body ' + i,
        ...(accept ? { pii_resolutions: [accept] } : {})
      });
    }
    mockDb._stores.okf_repositories = { r1: { _key: 'r1', repo_id: 'r1', pii_scan_status: 'pending' } };
    mockDb.query.mockImplementation(async (q) => {
      const text = String(typeof q === 'string' ? q : (q && q.query) || '');
      if (text.includes('RETURN m.concept_id')) {
        const ids = Object.values(mockDb._stores.okf_concepts_meta)
          .filter((d) => d.repo_id === 'r1')
          .map((d) => d.concept_id)
          .sort();
        return { all: async () => ids };
      }
      return { all: async () => [] }; // the gate's COLLECT queries: empty state set
    });
    mockSidecarPost.mockImplementation(async (_path, data) => ({
      data: {
        results: [
          { id: 'frontmatter', text: '', hits: [], counts_by_type: {} },
          {
            id: 'body',
            text: '',
            hits: JSON.stringify(data).includes('john@x.org')
              ? [{ type: 'EMAIL_ADDRESS', start: 0, end: 11, score: 0.9 }]
              : [],
            counts_by_type: {}
          }
        ]
      }
    }));
  }

  it('a pathological tally (all-hit) fails the pass PII_SCAN_FAILED and never stamps the repo', async () => {
    seedRepo(22, 22);
    await expect(piiService.scanRepoConcepts('r1')).rejects.toMatchObject({ code: 'PII_SCAN_FAILED' });
    expect(mockDb._stores.okf_repositories.r1.pii_scan_status).toBe('pending');
  });

  it('a normal pass (mixed verdicts under the clamp) completes and stamps the repo', async () => {
    seedRepo(22, 5);
    const tally = await piiService.scanRepoConcepts('r1');
    expect(tally.hit).toBe(5);
    expect(tally.scanned).toBe(22);
    expect(mockDb._stores.okf_repositories.r1.pii_scan_status).toBe('complete');
  });

  it('below the small-repo floor the clamp stays silent (a 10/10 all-hit pass completes)', async () => {
    seedRepo(10, 10);
    const tally = await piiService.scanRepoConcepts('r1');
    expect(tally.hit).toBe(10);
    expect(mockDb._stores.okf_repositories.r1.pii_scan_status).toBe('complete');
  });

  it('the clamp ratio is tunable (PII_SCAN_HIT_RATIO_CLAMP=0.1 trips on 4/22)', async () => {
    process.env.PII_SCAN_HIT_RATIO_CLAMP = '0.1';
    try {
      seedRepo(22, 4);
      await expect(piiService.scanRepoConcepts('r1')).rejects.toMatchObject({ code: 'PII_SCAN_FAILED' });
      expect(mockDb._stores.okf_repositories.r1.pii_scan_status).toBe('pending');
    } finally {
      delete process.env.PII_SCAN_HIT_RATIO_CLAMP;
    }
  });

  it('exactly at the clamp passes (11/22 with the default 0.5 is not > 0.5)', async () => {
    seedRepo(22, 11);
    const tally = await piiService.scanRepoConcepts('r1');
    expect(tally.hit).toBe(11);
    expect(mockDb._stores.okf_repositories.r1.pii_scan_status).toBe('complete');
  });

  it('exactly at the floor is IN-guard (20/11 refuses)', async () => {
    seedRepo(20, 11);
    await expect(piiService.scanRepoConcepts('r1')).rejects.toMatchObject({ code: 'PII_SCAN_FAILED' });
    expect(mockDb._stores.okf_repositories.r1.pii_scan_status).toBe('pending');
  });

  it('one below the floor is out-of-guard (19/10 completes)', async () => {
    seedRepo(19, 10);
    const tally = await piiService.scanRepoConcepts('r1');
    expect(tally.hit).toBe(10);
    expect(mockDb._stores.okf_repositories.r1.pii_scan_status).toBe('complete');
  });

  it('the denominator is SCANNED, not enumerated (11/21 refuses where 11/22 would not)', async () => {
    seedRepo(21, 11); // 11 hits + 10 clean
    // The listing carries one extra id whose meta row is gone: missing=1,
    // scanned=21 — the guard's ratio is 11/21 (0.524 > 0.5, refuses). A
    // wrong denominator (hit/total = 11/22 = exactly 0.5) would NOT refuse.
    const prev = mockDb.query.mockImplementation;
    mockDb.query.mockImplementation(async (q) => {
      const text = String(typeof q === 'string' ? q : (q && q.query) || '');
      if (text.includes('RETURN m.concept_id')) {
        const ids = Object.values(mockDb._stores.okf_concepts_meta)
          .filter((d) => d.repo_id === 'r1')
          .map((d) => d.concept_id)
          .sort();
        return { all: async () => ids.concat('ghost') };
      }
      return prev ? prev(q) : { all: async () => [] };
    });
    await expect(piiService.scanRepoConcepts('r1')).rejects.toMatchObject({ code: 'PII_SCAN_FAILED' });
  });

  it('a pre-pin accept void does NOT trip the guard — the pass completes honestly (#2516)', async () => {
    // EVERY hit is explained: the whole-concept accepts predate #2245 (no
    // accepted_sig), so the rescan legitimately re-flags them all — the
    // deterministic ledger transition #2430's own incident rode. The tally
    // carries legacy_voided, the guard clamps only the UNEXPLAINED hits,
    // the pass is stamped, and each row says WHY (accept_void: legacy).
    // The publish gate still blocks on the hit rows; the steward re-accepts.
    seedRepo(22, 22, 22);
    const tally = await piiService.scanRepoConcepts('r1');
    expect(tally.hit).toBe(22);
    expect(tally.legacy_voided).toBe(22);
    expect(tally.results.every((r) => r.accept_void === 'legacy')).toBe(true);
    expect(mockDb._stores.okf_repositories.r1.pii_scan_status).toBe('complete');
  });

  it('EDITED pin voids still count toward the clamp (the exemption is legacy-only)', async () => {
    // a pinned accept whose signature no longer matches is content moved
    // under a reviewed acceptance — deterministic, but NOT a pre-pin ledger
    // transition; an implausible tally still refuses.
    seedRepo(22, 22, 0, 22);
    await expect(piiService.scanRepoConcepts('r1')).rejects.toMatchObject({ code: 'PII_SCAN_FAILED' });
    expect(mockDb._stores.okf_repositories.r1.pii_scan_status).toBe('pending');
  });

  it('legacy voids explain only themselves: unexplained hits still trip the clamp', async () => {
    // 20 hits, 6 legacy-explained — unexplained 14/22 = 0.636 > 0.5
    seedRepo(22, 20, 6);
    await expect(piiService.scanRepoConcepts('r1')).rejects.toMatchObject({ code: 'PII_SCAN_FAILED' });
    expect(mockDb._stores.okf_repositories.r1.pii_scan_status).toBe('pending');
  });
});

// ─── #2516 — the row names why the whole-concept accept did not apply ────────
describe('#2516 — scanConcept carries the void reason (legacy vs edited)', () => {
  beforeEach(() => {
    mockDb._reset();
    jest.clearAllMocks();
  });

  // the file's sidecar convention (see the guard describe) — a fixed
  // region-split response, no payload sniffing
  const EMAIL_HIT = { type: 'EMAIL_ADDRESS', start: 0, end: 11, score: 0.9 };
  const sidecarRegions = (fmHits, bodyHits) => ({
    data: {
      results: [
        { id: 'frontmatter', text: '', hits: fmHits, counts_by_type: {} },
        { id: 'body', text: '', hits: bodyHits, counts_by_type: {} }
      ]
    }
  });
  function seedOne(resolutions) {
    mockDb.collection('okf_concepts_meta').save({
      _key: 'r9-c1',
      repo_id: 'r9',
      concept_id: 'c1',
      frontmatter: {},
      body: 'john@x.org hi',
      ...(resolutions ? { pii_resolutions: resolutions } : {})
    });
    mockDb.query.mockImplementation(async () => ({ all: async () => [] }));
    mockSidecarPost.mockResolvedValue(sidecarRegions([], [EMAIL_HIT]));
  }

  it('a LEGACY entry (no accepted_sig) voids: the row says legacy and the log names the pre-pin case', async () => {
    seedOne([{ action: 'accept_all_findings', by: 's', at: '2026-11-18T10:00:00Z' }]);
    const row = await piiService.scanConcept('r9', 'c1', {}, 'john@x.org hi');
    expect(row.pii_state).toBe('hit');
    expect(row.accept_void).toBe('legacy');
    // the reason is DURABLE: the meta row carries it — the PII panel is
    // where the steward re-accepts, so it must say WHY the accept stopped
    expect(mockDb._stores.okf_concepts_meta['r9-c1'].accept_void).toBe('legacy');
    const { logger } = require('../shared-lib/logger');
    expect(
      logger.info.mock.calls.some(
        (c) =>
          c[0] === 'PII whole-concept accept voided — the entry predates content pinning (#2245) and suppresses nothing'
      )
    ).toBe(true);
  });

  it('a fresh verdict never carries a stale reason: the ERROR path clears a persisted accept_void', async () => {
    // scan 1: legacy void -> hit, reason persisted on the meta row.
    seedOne([{ action: 'accept_all_findings', by: 's', at: '2026-11-18T10:00:00Z' }]);
    const row1 = await piiService.scanConcept('r9', 'c1', {}, 'john@x.org hi');
    expect(row1.accept_void).toBe('legacy');
    expect(mockDb._stores.okf_concepts_meta['r9-c1'].accept_void).toBe('legacy');
    // scan 2: the content MOVED (cache miss) and the scanner DIES — the
    // verdict flips to 'error'; the stale 'legacy' reason must not
    // survive it (the same convention pii_scan_error already runs).
    mockSidecarPost.mockRejectedValue({ code: 'ECONNREFUSED' }); // persistent — the client retries once internally
    const row2 = await piiService.scanConcept('r9', 'c1', {}, 'john@x.org hi edited');
    expect(row2.pii_state).toBe('error');
    expect(mockDb._stores.okf_concepts_meta['r9-c1'].accept_void).toBeNull();
  });

  it('an EDITED entry (a stale pin) voids: the row says edited and the log names the content change', async () => {
    seedOne([{ action: 'accept_all_findings', by: 's', at: '2026-12-01T10:00:00Z', accepted_sig: 'deadbeef' }]);
    const row = await piiService.scanConcept('r9', 'c1', {}, 'john@x.org hi');
    expect(row.pii_state).toBe('hit');
    expect(row.accept_void).toBe('edited');
    const { logger } = require('../shared-lib/logger');
    expect(
      logger.info.mock.calls.some((c) => c[0] === 'PII whole-concept accept voided — content changed since acceptance')
    ).toBe(true);
  });

  it('a void never explains an absence: an accept on a CLEAN scan fabricates no reason', async () => {
    seedOne([{ action: 'accept_all_findings', by: 's', at: '2026-11-18T10:00:00Z' }]);
    mockSidecarPost.mockResolvedValue(sidecarRegions([], [])); // nothing to find
    const row = await piiService.scanConcept('r9', 'c1', {}, 'clean body');
    expect(row.pii_state).toBe('clean');
    expect(row.accept_void).toBeUndefined();
    expect(mockDb._stores.okf_concepts_meta['r9-c1'].accept_void).toBeNull();
  });

  it('the OPERATIVE void wins: a legacy entry under a later stale pin reads edited', async () => {
    // The ledger is append-ordered (newest last). On the migration path —
    // pre-pin accept, later re-accept WITH pin, then an edit — the newest
    // voided wildcard is the stale PIN ('edited', counts toward the
    // clamp), not the superseded legacy entry the steward replaced.
    seedOne([
      { action: 'accept_all_findings', by: 's', at: '2026-11-18T10:00:00Z' },
      { action: 'accept_all_findings', by: 's', at: '2026-12-05T10:00:00Z', accepted_sig: 'deadbeef' }
    ]);
    const row = await piiService.scanConcept('r9', 'c1', {}, 'john@x.org hi');
    expect(row.pii_state).toBe('hit');
    expect(row.accept_void).toBe('edited');
  });
});

// ─── #2431 — the server-side ack-currency mirror ─────────────────────────────
// The frontend's isAckCurrent (piiReview.js) is the contract: the ack must
// cover the CURRENT hit count AND postdate the scan that produced it; both
// sides parse as instants (never string order) and anything unparseable
// fails CLOSED. The publish derivation consumes this mirror.
describe('#2431 — isRepoPiiAckCurrent (the currency rule, server-side)', () => {
  const ACK = { by: 's', at: '2026-12-08T10:00:00Z', flagged_concepts: 3 };
  test.each([
    ['current ack covers the count and postdates the scan', ACK, 3, '2026-12-08T09:00:00Z', true],
    ['a rescan AFTER the ack makes it stale (fails closed)', ACK, 3, '2026-12-08T11:00:00Z', false],
    ['a moved hit count makes it stale', ACK, 4, '2026-12-08T09:00:00Z', false],
    ['zero hits with a zero-count ack is current', { ...ACK, flagged_concepts: 0 }, 0, null, true],
    ['a missing ack is never current', null, 0, null, false],
    ['an unparseable ack.at fails CLOSED', { ...ACK, at: 'not-a-date' }, 3, '2026-12-08T09:00:00Z', false]
  ])('%s', (_name, ack, hits, scannedAt, want) => {
    expect(piiService.isRepoPiiAckCurrent(ack, hits, scannedAt)).toBe(want);
  });

  test('isRepoPiiAckCurrentForRepo derives from the repo doc + the live hit count', async () => {
    await mockDb.collection('okf_repositories').save({
      _key: 'rA',
      repo_id: 'rA',
      pii_scan_status: 'complete',
      pii_ack: { by: 's', at: '2026-12-08T10:00:00Z', flagged_concepts: 2 },
      pii_scanned_at: '2026-12-08T09:00:00Z'
    });
    for (let i = 1; i <= 2; i++) {
      await mockDb.collection('okf_concepts_meta').save({
        _key: 'rA-h' + i,
        repo_id: 'rA',
        concept_id: 'h' + i,
        pii_state: 'hit'
      });
    }
    mockDb.query.mockImplementation(async (q) => {
      const text = String(typeof q === 'string' ? q : (q && q.query) || '');
      if (text.includes('pii_state == "hit"')) {
        const n = Object.values(mockDb._stores.okf_concepts_meta).filter(
          (d) => d.repo_id === 'rA' && d.pii_state === 'hit'
        ).length;
        return { all: async () => [n] };
      }
      return { all: async () => [] };
    });
    const repo = await mockDb.collection('okf_repositories').document('rA');
    expect(await piiService.isRepoPiiAckCurrentForRepo(repo)).toBe(true); // 2 === 2, ack postdates scan
    // a rescan after the ack invalidates it
    await mockDb.collection('okf_repositories').update('rA', { pii_scanned_at: '2026-12-08T11:00:00Z' });
    const fresh = await mockDb.collection('okf_repositories').document('rA');
    expect(await piiService.isRepoPiiAckCurrentForRepo(fresh)).toBe(false);
  });
});
