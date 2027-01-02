'use strict';

// The crawl-conversion domain seam tests (MR 4j of the hexagonal carry-over,
// #2711). Only factory-introduced contracts live here: the shared split
// iterator's page grammar (the two passes must see IDENTICAL pages), the
// mid-stream cap enforcement, the XSS-safe source-URL stamp policy, the
// cross-link rewrite rules (title-attr tolerance, self-exclusion, David's
// rule 3), the failed-record vocabulary precedence, and the URL-key
// normalization. The behavioural suites (crawl-conversion-service.test.js,
// crawl-audit-fixes.test.js) drive the real hexagon at the legacy path and
// stay untouched.

const { EventEmitter } = require('stream');

const {
  createCrawlConversionService,
  failedConversionRecord,
  TERMINAL_STATES,
  MODE_A_SOURCE_LIMIT_BYTES
} = require('../../src/domain/crawl-conversion/service');
const { createCrawlSourceStream } = require('../../src/adapters/crawl/source-stream');

function fakeLogger() {
  return { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
}
const withSpan = async (name, fn) => fn({ setAttribute: jest.fn() });
const noop = () => {};

const FULL_STORE = {
  patchConversionRecord: async () => {},
  stampSourceRow: async () => {},
  sweepInterrupted: async () => {},
  fetchRepoDoc: async () => null,
  closeConversionOwned: async () => ({ written: true, armed: false }),
  // the shared record/source ops (issue #1791) — the port grew, the fake grows with it
  patchConversionReturningOld: async () => null,
  upsertSourceDocuments: async () => true,
  fetchDuplicateContentRow: async () => undefined,
  leaseClaim: async () => {},
  leaseRelease: async () => {},
  leaseRenew: async () => {},
  saveArm: async () => {},
  readArms: async () => [],
  removeArm: async () => {}
};

function fullDeps(store) {
  return {
    store: store || FULL_STORE,
    stream: createCrawlSourceStream({
      authedAxios: { get: jest.fn() },
      config: { documentRepository: { url: 'http://dr.example' } }
    }),
    docRepo: { fetchDocMeta: jest.fn(), docRepoFileFields: (f) => ({ file_name: f.file_name || null }) },
    // the per-file doc-repo PATCH client (issue #1791)
    sourceHttp: { patchFileMeta: async () => {} },
    ingest: {
      ingestRepoConcepts: jest.fn().mockResolvedValue({ created: 1, updated: 0, skipped_dedup: 0 }),
      buildMegaConcept: jest.fn().mockReturnValue([]),
      runImportCuration: jest.fn().mockResolvedValue({})
    },
    identity: {
      conceptPathForUrl: (u, i) => 'p' + i,
      cleanTitle: (s) => s,
      deriveTitleFromUrl: () => 'from-url',
      deriveTitleFromBody: () => null
    },
    logger: fakeLogger(),
    withSpan,
    dlog: noop,
    reserveConversion: () => ({ settle: () => {}, promise: Promise.resolve() }),
    releaseConversion: noop,
    acquireSlot: async () => {},
    releaseSlot: noop,
    slotStats: () => ({ running: 0, max: 2, waiting: 0 }),
    claimSweep: () => true,
    releaseSweep: noop,
    heldRuns: () => [],
    runLease: require('../../src/host/http/lib/run-lease'),
    maxSourceBytes: () => 10240 * 1024 * 1024,
    config: { documentRepository: { url: 'http://dr.example' } }
  };
}

/** A minimal fake axios stream response (res.data is an EventEmitter). */
function makeStream(url) {
  return createCrawlSourceStream({ authedAxios: { get: jest.fn() }, config: { documentRepository: { url } } });
}

function fakeStreamResponse(chunks) {
  const data = new EventEmitter();
  data.destroy = function (e) {
    this.emit('error', e);
  };
  const res = { status: 200, headers: { 'content-length': String(chunks.join('').length) }, data };
  Promise.resolve().then(() => {
    for (const c of chunks) data.emit('data', Buffer.from(c));
    data.emit('end');
  });
  return res;
}

describe('crawl-conversion hexagon seams (MR4j)', () => {
  test('factory: refuses a store missing a port op (assertPort at construction)', () => {
    const oneMember = { patchConversionRecord: async () => {} };
    expect(() => createCrawlConversionService(Object.assign(fullDeps(), { store: oneMember }))).toThrow();
    expect(() => createCrawlConversionService(fullDeps())).not.toThrow();
  });

  test('adapter: the shared split iterator sees IDENTICAL pages both passes (markers, --- rules, empties)', async () => {
    const md = [
      '# preamble ignored',
      '## Source: https://a.example/one',
      'body A line 1',
      '---',
      'body A line 2',
      '## Source: https://b.example/two',
      '',
      'body B',
      '## Source:   ',
      '## Source: https://c.example/three'
    ].join('\n');
    const tmp = require('os').tmpdir() + '/conv-seam-' + Date.now() + '-' + process.pid + '.md';
    require('fs').writeFileSync(tmp, md);
    const pages = [];
    const pages2 = [];
    const stream = makeStream('http://x');
    await stream.iteratePages(tmp, async (p) => pages.push(p));
    // The identical iterator on the same file: identical pages (David).
    await stream.iteratePages(tmp, async (p) => pages2.push(p));
    require('fs').unlinkSync(tmp);
    // Two real pages; the blank-source marker opens a page whose body is
    // empty -> closed without a callback; c has no body -> skipped.
    expect(pages).toEqual([
      { url: 'https://a.example/one', body: 'body A line 1\nbody A line 2' },
      { url: 'https://b.example/two', body: 'body B' }
    ]);
    expect(pages2).toEqual(pages);
  });

  test('adapter: downloadToTempFile enforces the cap MID-STREAM and counts bytes', async () => {
    const res = fakeStreamResponse(['x'.repeat(10), 'y'.repeat(10), 'z'.repeat(10)]);
    const stream = makeStream('http://x');
    const dl = await stream.downloadToTempFile('repo', res, 35, noop);
    expect(dl.bytes).toBe(30);
    expect(require('fs').existsSync(dl.tmpPath)).toBe(true);
    require('fs').unlinkSync(dl.tmpPath);

    // Over the cap: the write stream is destroyed and the promise rejects.
    const res2 = fakeStreamResponse(['a'.repeat(10), 'b'.repeat(10), 'c'.repeat(10)]);
    await expect(stream.downloadToTempFile('repo2', res2, 15, noop)).rejects.toThrow('per-file source cap');
  });

  test('domain: safeSourceUrl stamps ONLY a lowercase http(s) scheme (the F-1 XSS guard)', () => {
    // The policy rides on the module-level export the shim carries.
    const { safeSourceUrl } = require('../../src/domain/crawl-conversion/service');
    expect(safeSourceUrl('https://x.example/a')).toBe('https://x.example/a');
    expect(safeSourceUrl('http://x.example')).toBe('http://x.example');
    expect(safeSourceUrl('HTTPS://x.example')).toBeNull(); // case-sensitive on purpose
    expect(safeSourceUrl('javascript:alert(1)')).toBeNull();
    expect(safeSourceUrl('  https://x.example  ')).toBe('https://x.example');
    expect(safeSourceUrl(null)).toBeNull();
    expect(safeSourceUrl(42)).toBeNull();
  });

  test('domain: rewriteCrossLinks — title-attr tolerance, self-exclusion, externals stay absolute', () => {
    const { rewriteCrossLinks } = require('../../src/domain/crawl-conversion/service');
    const pageMap = new Map([
      ['a.example/one', 'p1'],
      ['b.example/two', 'p2']
    ]);
    const collected = [];
    const body =
      '[one](https://a.example/one "Title A") [two](https://www.b.example/two/) [self](https://a.example/one#x) [ext](https://outside.example/z)';
    const out = rewriteCrossLinks(body, pageMap, 'p1', collected);
    expect(out).toContain('](./p1)'); // title attr tolerated, www+slash normalized
    expect(out).toContain('](./p2)');
    expect(out).toContain('https://outside.example/z'); // rule 3: true externals stay plain
    expect(out).not.toContain('"Title A"');
    // Collected links EXCLUDE self-references.
    expect(collected).toEqual([{ target: './p2', label: '' }]);
    // A non-relative body passes through untouched when the map is empty.
    expect(rewriteCrossLinks('keep [x](https://y.example)', new Map(), 'p', [])).toBe('keep [x](https://y.example)');
  });

  test('domain: failedConversionRecord — extra spreads FIRST, the vocabulary LAST, summary null', () => {
    const rec = failedConversionRecord(Object.assign(new Error('boom'), { code: 'REPO_GONE' }), {
      bytes_done: 10,
      status: 'x' // a caller cannot defeat the vocabulary
    });
    expect(rec).toEqual({
      bytes_done: 10,
      status: 'failed',
      stage: 'failed',
      error: 'boom',
      code: 'REPO_GONE',
      summary: null,
      finished_at: expect.any(String)
    });
    // The code falls back to CONVERSION_FAILED.
    expect(failedConversionRecord(new Error('m')).code).toBe('CONVERSION_FAILED');
    expect(TERMINAL_STATES).toEqual(['done', 'failed']);
    expect(MODE_A_SOURCE_LIMIT_BYTES).toBe(45 * 1024 * 1024);
  });

  test('domain: crawlUrlKey normalizes scheme/www/fragment/trailing-slash', () => {
    const { crawlUrlKey } = require('../../src/domain/crawl-conversion/service');
    expect(crawlUrlKey('https://www.a.example/p/#sec')).toBe('a.example/p');
    expect(crawlUrlKey('http://A.example/p')).toBe('a.example/p');
    expect(crawlUrlKey('not a url')).toBe('not a url');
  });
});
