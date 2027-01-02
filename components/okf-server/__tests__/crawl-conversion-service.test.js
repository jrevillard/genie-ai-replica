// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Unit tests for the server-side crawl->OKF conversion job (David, 2026-09-02).
// The service streams doc-repo's /api/files/:id/view response, splits pages on
// `## Source:` markers, sanitizes, batches (<=200 concepts / <=4 MiB) and
// ingests in-process. Mocks: dbService.getDb -> arango-mock, authedAxios ->
// fake streams, ingest-service and tracing. runConversion is driven through
// startConversion (background runner); tests await the terminal progress
// patch recorded on db.query.

jest.mock('../shared-lib/db-connection-service', () => {
  const { createMockDb } = require('./mocks/arango-mock');
  const mockDb = createMockDb();
  // The DEPLOYED shared-lib (root shared/lib) exposes getConnection(name),
  // not getDb — mock the real shape so an export drift can't pass tests.
  return { getConnection: jest.fn(async () => mockDb), __mockDb: mockDb };
});
jest.mock('../shared-lib/logger', () => ({
  logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() }
}));
jest.mock('../shared-lib/tracing', () => ({
  withSpan: jest.fn((_name, fn) => fn({ setAttribute: jest.fn() }))
}));
jest.mock('../src/domain/service-token/client', () => ({
  createServiceTokenClient: () => ({
    authedAxios: { get: jest.fn() }
  })
}));
jest.mock('../src/domain/ingest/service', () => {
  const real = jest.requireActual('../src/domain/ingest/service');
  return {
    IngestError: real.IngestError,
    createIngestService: () => ({
      ingestRepoConcepts: jest.fn().mockResolvedValue({ accepted: 1, rejected: [] }),
      buildMegaConcept: jest.fn().mockReturnValue([]),
      runImportCuration: jest
        .fn()
        .mockResolvedValue({ method: 'x', total: 0, curated: 0, labeled: 0, described: 0, typed: 0, fallbacks: 0 })
    })
  };
});

const { Readable } = require('stream');
const conv = require('../src/host/composition').crawlConversionService;
// the #1744 per-process claim registry itself (composition getter, #3400)
const claimsRegistry = require('../src/host/composition').contentClaims;
const dbService = require('../shared-lib/db-connection-service');
const { authedAxios } = require('../src/host/composition').serviceToken;
const ingestService = require('../src/host/composition').ingestService;
const { logger } = require('../shared-lib/logger');

const mockDb = dbService.__mockDb;

// ---- helpers --------------------------------------------------------------

/** The latest progress patch (binds of the MERGE query), or undefined. */
function lastPatch() {
  const calls = mockDb.query.mock.calls;
  for (let i = calls.length - 1; i >= 0; i--) {
    const binds = calls[i][1];
    if (binds && binds.patch) return binds.patch;
  }
  return undefined;
}

/** All progress patches in call order (sweep queries have no .patch binds). */
function allPatches() {
  return mockDb.query.mock.calls.map((c) => c[1] && c[1].patch).filter(Boolean);
}

async function waitForTerminal(timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 8000);
  for (;;) {
    const patch = lastPatch();
    if (patch && (patch.status === 'done' || patch.status === 'failed')) return patch;
    if (Date.now() > deadline) {
      const statuses = JSON.stringify(allPatches().map((p) => p.status));
      throw new Error('conversion did not reach terminal state; statuses=' + statuses);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** doc-repo metadata response consumed by stampSourceDocument. */
function queueMetadata() {
  authedAxios.get.mockResolvedValueOnce({
    status: 200,
    data: { file: { file_name: 'crawl.md', file_size: 96, file_type: 'md', uploaded_date: '2026-09-02T10:00:00Z' } }
  });
}

/** Program authedAxios.get: metadata (stampSourceDocument + size authority),
 * then the stream. metaSize overrides the metadata size. */
function mockSource(md, opts) {
  const o = opts || {};
  if (o.metaSize) {
    authedAxios.get.mockResolvedValueOnce({
      status: 200,
      data: { file: { file_name: 'crawl.md', file_size: o.metaSize } }
    });
  } else {
    queueMetadata();
  }
  const buf = Buffer.from(md, 'utf8');
  authedAxios.get.mockResolvedValueOnce({
    status: 200,
    headers: o.noLength ? {} : { 'content-length': String(o.bigLength || buf.length) },
    data: o.stream || Readable.from([buf])
  });
  return buf.length;
}

function startJob(overrides) {
  return conv.startConversion(
    Object.assign(
      {
        repo_id: 'r1',
        file_id: 'f1',
        url: 'https://crawl.example/seed',
        crawl_job_id: 'cj-1',
        split_mode: 'B',
        requested_name: 'my-crawl',
        actor: { sub: 'steward-1' }
      },
      overrides || {}
    )
  );
}

beforeEach(async () => {
  // Drain in-flight background conversions BEFORE resetting the shared mock —
  // a zombie runner from the previous test otherwise writes patches into this
  // test's window (the flaky cross-test bleed).
  await Promise.all(Array.from(conv.live.values(), (p) => p.catch(() => {})));
  mockDb._reset();
  // The REPO-GONE guard (2026-09-04) reads the repo doc before every flush —
  // seed a live repo so conversions flow (tests that delete it exercise the guard).
  mockDb.collection('okf_repositories').save({ _key: 'r1', repo_id: 'r1', name: 'Conversion Repo' });
  authedAxios.get.mockReset();
  ingestService.ingestRepoConcepts.mockReset().mockResolvedValue({ accepted: 1, rejected: [] });
  ingestService.buildMegaConcept.mockReset().mockReturnValue([]);
  ingestService.runImportCuration
    .mockReset()
    .mockResolvedValue({ method: 'x', total: 0, curated: 0, labeled: 0, described: 0, typed: 0, fallbacks: 0 });
});

// ---- pure helpers ----------------------------------------------------------

describe('sanitizeCrawlBody', () => {
  test('rewrites external images into plain links (editor CSP img-src)', () => {
    expect(conv.sanitizeCrawlBody('see ![diagram](https://x.example/d.png "t") now')).toBe(
      'see [diagram](https://x.example/d.png) now'
    );
  });

  test('uses "image" as link text when alt is empty', () => {
    expect(conv.sanitizeCrawlBody('![](https://x.example/i.png)')).toBe('[image](https://x.example/i.png)');
  });

  test('unwraps multi-line card links to head link + trailing text', () => {
    const out = conv.sanitizeCrawlBody('[\n  # Heading\n  Some text\n](https://x.example/y)');
    expect(out).toBe('[Heading](https://x.example/y)\n\nSome text');
  });

  test('leaves plain bodies (sans images) untouched', () => {
    const body = '# T\n\nnormal [text](https://x.example/a) stays';
    expect(conv.sanitizeCrawlBody(body)).toBe(body);
  });

  test('relative images also become links (no CSP gamble on unknown hosts)', () => {
    expect(conv.sanitizeCrawlBody('![img](/self.png)')).toBe('[img](/self.png)');
  });

  test('escaped brackets in alt text no longer leak raw images (live crawl 2026-09-03)', () => {
    expect(
      conv.sanitizeCrawlBody('[![Naturalis \\[2013\\]](https://up.example/n.jpg)](https://x.example/p)')
    ).toContain('[Naturalis [2013]](https://up.example/n.jpg)');
    expect(conv.sanitizeCrawlBody('![\\[icon\\]](https://up.example/i.png)')).toBe(
      '[[icon]](https://up.example/i.png)'
    );
  });

  test('passthrough for falsy input', () => {
    expect(conv.sanitizeCrawlBody('')).toBe('');
    expect(conv.sanitizeCrawlBody(null)).toBeNull();
    expect(conv.sanitizeCrawlBody(undefined)).toBeUndefined();
  });
});

describe('maxSourceBytesFromEnv', () => {
  const OLD = process.env.OKF_MAX_CRAWL_SOURCE_MB;
  afterEach(() => {
    if (OLD === undefined) delete process.env.OKF_MAX_CRAWL_SOURCE_MB;
    else process.env.OKF_MAX_CRAWL_SOURCE_MB = OLD;
  });

  test('defaults to 10 GB when unset', () => {
    delete process.env.OKF_MAX_CRAWL_SOURCE_MB;
    expect(conv.maxSourceBytesFromEnv()).toBe(10240 * 1024 * 1024);
  });

  test('honors the MB override', () => {
    process.env.OKF_MAX_CRAWL_SOURCE_MB = '512';
    expect(conv.maxSourceBytesFromEnv()).toBe(512 * 1024 * 1024);
  });

  test('falls back to the default on invalid / non-positive values', () => {
    for (const v of ['', 'abc', '0', '-5']) {
      process.env.OKF_MAX_CRAWL_SOURCE_MB = v;
      expect(conv.maxSourceBytesFromEnv()).toBe(10240 * 1024 * 1024);
    }
  });

  test('exposes the mode-A single-payload guard (45 MB)', () => {
    expect(conv.MODE_A_SOURCE_LIMIT_BYTES).toBe(45 * 1024 * 1024);
  });
});

describe('isTerminal', () => {
  test('done and failed are terminal', () => {
    expect(conv.isTerminal({ status: 'done' })).toBe(true);
    expect(conv.isTerminal({ status: 'failed' })).toBe(true);
  });

  test('active states are not terminal; null-safe', () => {
    for (const s of ['queued', 'downloading', 'splitting', 'adding']) {
      expect(conv.isTerminal({ status: s })).toBe(false);
    }
    expect(conv.isTerminal(null)).toBe(false);
    expect(conv.isTerminal(undefined)).toBe(false);
  });
});

describe('failedConversionRecord — the ONE failed-record vocabulary', () => {
  test("the path-specific counters ride along, and they cannot override the record's own fields", () => {
    // Three writers write the failed record (the crawl failure, the
    // documents failure, a refused start). The counters are theirs; the
    // vocabulary is the service's. A caller that passed `{ status: 'x' }`
    // would silently defeat it — so the vocabulary is spread LAST.
    const err = Object.assign(new Error('boom'), { code: 'SOURCE_STAMP_FAILED' });
    const record = conv.failedConversionRecord(err, { bytes_done: 3, status: 'x', summary: { created: 9 } });
    expect(record).toMatchObject({
      status: 'failed',
      stage: 'failed',
      error: 'boom',
      code: 'SOURCE_STAMP_FAILED',
      summary: null,
      bytes_done: 3
    });
    expect(record.finished_at).toEqual(expect.any(String));
  });
});

describe('startConversion validation', () => {
  test('requires repo_id and file_id', async () => {
    await expect(conv.startConversion({ file_id: 'f1', split_mode: 'B' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
  });

  test('rejects split_mode outside A|B', async () => {
    await expect(conv.startConversion({ repo_id: 'r1', file_id: 'f1', split_mode: 'Z' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
    await expect(conv.startConversion({ repo_id: 'r1', file_id: 'f1', split_mode: undefined })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 400
    });
  });
});

describe('openSourceStream endpoint', () => {
  test('streams the RAW file from /api/files/:id/download (not the /view JSON+base64 envelope)', async () => {
    authedAxios.get.mockResolvedValueOnce({
      status: 200,
      headers: { 'content-length': '0' },
      data: Readable.from([])
    });
    await startJob();
    await waitForTerminal();
    const url = authedAxios.get.mock.calls.find((c) => String(c[0]).includes('/download'));
    expect(url).toBeDefined();
    expect(String(url[0])).toContain('/api/files/f1/download');
  });
});

// ---- mode B: per-page streaming conversion ---------------------------------

describe('mode B — per-page streaming conversion', () => {
  const MD = [
    '## Source: https://a.example/one',
    '# One',
    '',
    'Body one with ![diagram](https://img.example/d.png) image.',
    '## Source: https://b.example/two',
    '',
    'No heading; card link:',
    '[\n  # Card\n  Card text\n](https://x.example/y)',
    '## Source: https://c.example/empty'
  ].join('\n');

  test('splits pages, sanitizes, ingests and writes the index LAST', async () => {
    mockSource(MD);
    await startJob();
    const terminal = await waitForTerminal();

    expect(terminal.status).toBe('done');
    expect(terminal.pages_done).toBe(2); // empty page skipped
    expect(terminal.batches_done).toBe(2); // pages batch + index batch

    // 2 page concepts, then the index concept as a separate final ingest.
    expect(ingestService.ingestRepoConcepts).toHaveBeenCalledTimes(2);
    const calls = ingestService.ingestRepoConcepts.mock.calls;
    const pages = calls[0][1].concepts;
    expect(calls[0][0]).toBe('r1');

    // Page 1: title from the URL segment (ruling: URL name FIRST, heading second).
    expect(pages[0]).toMatchObject({
      path: 'a-example-one.md',
      frontmatter: {
        type: 'topic',
        title: 'one',
        sources: [{ kind: 'crawl', resource: 'https://a.example/one', file_id: 'f1', crawl_job_id: 'cj-1' }]
      }
    });
    expect(pages[0].body).toContain('[diagram](https://img.example/d.png)');
    expect(pages[0].body).not.toContain('![');

    // Page 2: no heading -> URL fallback title; card link unwrapped.
    expect(pages[1]).toMatchObject({
      path: 'b-example-two.md',
      frontmatter: {
        type: 'topic',
        title: 'two',
        sources: [{ kind: 'crawl', resource: 'https://b.example/two', file_id: 'f1', crawl_job_id: 'cj-1' }]
      }
    });
    expect(pages[1].body).toContain('[Card](https://x.example/y)');

    // Index concept: type index, links resolve per-path, ingested LAST.
    const index = calls[1][1].concepts;
    expect(calls[1][0]).toBe('r1');
    expect(index).toHaveLength(1);
    expect(index[0]).toMatchObject({
      path: 'index.md',
      frontmatter: { type: 'index', title: 'my-crawl' }
    });
    expect(index[0].body).toContain('[one](./a-example-one.md)');
    expect(index[0].body).toContain('[two](./b-example-two.md)');
    // #1651: the index's source entry is born with its doc-repo resource URL
    // (a resource-less entry is flagged by conformance and was unfixable in
    // the autocorrect sheet).
    expect(index[0].frontmatter.sources).toEqual([
      { kind: 'crawl', resource: 'http://document-repository:3001/api/files/f1', file_id: 'f1', crawl_job_id: 'cj-1' }
    ]);
  });

  test('the crawl start patch clears the zip-import marker (concepts_total) from the shared record', async () => {
    // The repo's conversion record is SHARED with the zip import, which
    // carries `concepts_total` for as long as the MERGE keeps it. The mint
    // reads `status === 'adding' && concepts_total != null` as "a zip import
    // is in flight" (#1709), so a crawl on a repo that was zip-imported once
    // must hand the record over cleanly — its start patch nulls the marker.
    mockSource(MD);
    await startJob();
    await waitForTerminal();
    const start = allPatches().find((p) => p.status === 'downloading');
    expect(start).toBeTruthy();
    expect(start).toHaveProperty('concepts_total', null);
  });

  test('progress patches follow queued -> downloading -> splitting -> adding -> done', async () => {
    mockSource(MD);
    await startJob();
    const terminal = await waitForTerminal();

    const statuses = allPatches().map((p) => p.status);
    expect(statuses).toEqual(['queued', 'downloading', 'splitting', 'adding', 'done']);
    expect(terminal.finished_at).toEqual(expect.any(String));
    expect(terminal.bytes_done).toBeGreaterThan(0);
  });

  test('empty page (marker without body) is skipped and not linked in the index', async () => {
    const md = ['## Source: https://a.example/one', '# One', 'body', '## Source: https://c.example/empty'].join('\n');
    mockSource(md);
    await startJob();
    const terminal = await waitForTerminal();
    expect(terminal.status).toBe('done');
    expect(terminal.pages_done).toBe(1);
    const indexIngest = ingestService.ingestRepoConcepts.mock.calls[1];
    expect(indexIngest[1].concepts[0].body).toContain('(./a-example-one.md)');
    expect(indexIngest[1].concepts[0].body).not.toContain('c.example/empty');
  });

  test('flushes at the 200-concept cap (205 tiny pages -> 200 + 5 + index)', async () => {
    const lines = [];
    for (let i = 1; i <= 205; i++) {
      lines.push('## Source: https://p.example/' + i, '# Page ' + i, 'body ' + i);
    }
    mockSource(lines.join('\n'));
    await startJob();
    await waitForTerminal();

    const calls = ingestService.ingestRepoConcepts.mock.calls;
    expect(calls).toHaveLength(3); // 200 + 5 + index
    expect(calls[0][1].concepts).toHaveLength(200);
    expect(calls[1][1].concepts).toHaveLength(5);
    expect(calls[2][1].concepts).toHaveLength(1); // index only
    expect(calls[2][1].concepts[0].frontmatter.type).toBe('index');
  });

  test('frontmatter-like --- lines are stripped from page bodies', async () => {
    const md = [
      '## Source: https://a.example/one',
      '# One',
      'body',
      '---',
      '## Source: https://b.example/two',
      '# Two',
      'b2'
    ].join('\n');
    mockSource(md);
    await startJob();
    await waitForTerminal();
    const pages = ingestService.ingestRepoConcepts.mock.calls[0][1].concepts;
    expect(pages[0].body).not.toContain('---');
    expect(pages[0].body).toContain('body');
  });

  test('missing content-length: the metadata size becomes bytes_total', async () => {
    mockSource(MD, { noLength: true });
    await startJob();
    const terminal = await waitForTerminal();
    expect(terminal.status).toBe('done');
    expect(terminal.bytes_total).toBe(96); // queueMetadata size
    // bytes_done is the EXACT byte count written to the temp file.
    expect(terminal.bytes_done).toBe(Buffer.byteLength(MD, 'utf8'));
  });

  test('source over the OKF_MAX_CRAWL_SOURCE_MB cap fails BEFORE ingest', async () => {
    // 11 GB declared -> over the 10 GB default cap. Stream never consumed.
    mockSource('', { metaSize: 11 * 1024 ** 3, stream: Readable.from([]) });
    await startJob();
    const terminal = await waitForTerminal();

    expect(terminal.status).toBe('failed');
    expect(terminal.code).toBe('CRAWL_SOURCE_TOO_LARGE');
    expect(terminal.error).toContain('OKF_MAX_CRAWL_SOURCE_MB');
    expect(ingestService.ingestRepoConcepts).not.toHaveBeenCalled();
  });

  test('ingest failure mid-run marks the conversion failed with the error', async () => {
    mockSource(MD);
    ingestService.ingestRepoConcepts.mockRejectedValueOnce(new Error('dataprep 502'));
    await startJob();
    const terminal = await waitForTerminal();

    expect(terminal.status).toBe('failed');
    expect(terminal.error).toContain('dataprep 502');
    expect(terminal.code).toBe('CONVERSION_FAILED');
  });

  test('every write of the run carries the run token — the last writer owns the slot', async () => {
    // The record's started_at names the run that owns the shared slot: the
    // terminal close is scoped to it and the armed sweep matches it. A patch
    // that did not carry it would leave the slot owned by whichever writer
    // (a zip import takes it with its own) overwrote it last — and this
    // run's close would then match nothing, with the run's final patch able
    // to flip a closed record back to in-flight.
    mockSource(MD);
    await startJob();
    await waitForTerminal();

    const progress = allPatches().filter((p) => !['done', 'failed'].includes(p.status));
    expect(progress.length).toBeGreaterThan(2); // queued + downloading + splitting/adding at least
    const tokens = [...new Set(progress.map((p) => p.started_at))];
    expect(tokens).toEqual([progress[0].started_at]); // ONE token, the queued write's
  });

  test("a failed crawl's terminal record is retried, and a strand that cannot be written is ARMED (#2524)", async () => {
    // The keep-soft write this replaces left the repository reading 'adding'
    // with no worker — the exact strand #1770 eliminates. The durable close
    // retries the write once, and a second failure ARMS the strand: the arm
    // is persisted, so ANY replica's sweep closes it (#2525).
    mockSource(MD);
    ingestService.ingestRepoConcepts.mockRejectedValueOnce(new Error('dataprep 502'));
    const original = mockDb.query.getMockImplementation();
    let closeAttempts = 0;
    mockDb.query.mockImplementation(async (aql, bind) => {
      // The ownership-scoped close (the CAS statement's own 'RETURN 1') —
      // the progress patches and the shared source_documents upsert do not
      // carry the started_at ownership guard.
      if (typeof aql === 'string' && /RETURN 1/.test(aql) && /started_at == @startedAt/.test(aql)) {
        closeAttempts += 1;
        throw new Error('db down');
      }
      return original(aql, bind);
    });
    try {
      await startJob();
      await waitForTerminal();

      expect(closeAttempts).toBe(2); // the write AND its retry
      const arm = Object.values((mockDb._stores && mockDb._stores.okf_conversion_arms) || {}).find(
        (a) => a.repo_id === 'r1'
      );
      expect(arm).toBeTruthy();
      expect(arm.patch).toMatchObject({ status: 'failed', code: 'CONVERSION_FAILED' });
    } finally {
      mockDb.query.mockImplementation(original);
      // Drain the armed strand: the module singleton must not leak an arm
      // into this file's later tests (order dependence).
      await conv.sweepInterruptedOnce();
    }
  });
});

// ---- mode A: single mega-concept conversion ---------------------------------

describe('mode A — whole-crawl mega concept', () => {
  const MD = '## Source: https://a.example/one\n# One\nbody one\n\n## Source: https://b.example/two\n# Two\nbody two';

  test('buffers the file, ingests the mega concept then the index', async () => {
    mockSource(MD);
    ingestService.buildMegaConcept.mockReturnValueOnce([
      { path: 'crawl-all.md', frontmatter: { type: 'topic', title: 'Mega' }, body: 'mega body' }
    ]);

    await startJob({ split_mode: 'A' });
    const terminal = await waitForTerminal();
    expect(terminal.status).toBe('done');
    expect(ingestService.buildMegaConcept).toHaveBeenCalledWith(MD, 'f1');
    expect(ingestService.ingestRepoConcepts).toHaveBeenCalledTimes(2);

    const calls = ingestService.ingestRepoConcepts.mock.calls;
    expect(calls[0][1].concepts).toHaveLength(1);
    expect(calls[0][1].concepts[0].path).toBe('crawl-all.md');
    // Index links the mega concept by its title (falls back to the path stem).
    expect(calls[1][1].concepts[0].path).toBe('index.md');
    expect(calls[1][1].concepts[0].body).toContain('[Mega](./crawl-all.md)');
  });

  test('empty mega concept -> done with zero ingests (no index either)', async () => {
    mockSource(MD);
    await startJob({ split_mode: 'A' });
    const terminal = await waitForTerminal();

    expect(terminal.status).toBe('done');
    expect(terminal.pages_done).toBe(0);
    expect(ingestService.ingestRepoConcepts).not.toHaveBeenCalled();
  });

  test('source over the mode-A 45 MB body limit fails with MODE_A_TOO_LARGE', async () => {
    mockSource('', { metaSize: 46 * 1024 * 1024, stream: Readable.from([]) });
    await startJob({ split_mode: 'A' });
    const terminal = await waitForTerminal();

    expect(terminal.status).toBe('failed');
    expect(terminal.code).toBe('MODE_A_TOO_LARGE');
    expect(terminal.error).toContain('One concept per page');
    expect(ingestService.ingestRepoConcepts).not.toHaveBeenCalled();
  });
});

// ---- source_document stamping (merged from the Studio-Tab context) ----------

describe('the crawl import enters the duplicate-content source model (issue #1791)', () => {
  beforeEach(() => {
    // The per-file doc-repo stamp (okf_repo_id) — the mock's authedAxios
    // carries get only; the PATCH leg is this describe's.
    authedAxios.patch = jest.fn().mockResolvedValue({});
  });

  /** The ONE metadata fetch + the ONE download, queued in the order the
   * start consumes them (the flow's whole authedAxios.get shape). */
  function queueSource(meta) {
    authedAxios.get.mockResolvedValueOnce({ status: 200, data: { file: meta } });
    authedAxios.get.mockResolvedValueOnce({
      status: 200,
      headers: { 'content-length': '0' },
      data: Readable.from([])
    });
  }

  /** Intercept the THREE shared statements by SHAPE and delegate everything
   * else to the suite's default — robust against the query count the
   * once-per-process sweep adds in front of a start. Returns the restore. */
  function installGate({ dupRow = null, returnOld = null, upsertError = null } = {}) {
    const original = mockDb.query.getMockImplementation();
    mockDb.query.mockImplementation(async (aql, bind) => {
      const t = typeof aql === 'string' ? aql : '';
      if (t.includes('POSITION(@hashes, s.file_hash)')) {
        return { all: async () => (dupRow ? [dupRow] : []) };
      }
      if (t.includes('RETURN OLD.conversion')) {
        return { all: async () => returnOld || [] };
      }
      if (upsertError && t.includes('APPEND(kept, @docs)')) {
        throw upsertError;
      }
      return original(aql, bind);
    });
    return () => mockDb.query.mockImplementation(original);
  }

  test('records the crawled source in source_documents[] WITH the content hash (the gate reads it)', async () => {
    // The gate's whole source model reads repo.source_documents[] — the
    // crawl used to stamp only the editor panel's singular source_document,
    // so a crawled corpus was invisible to it in both directions. The
    // entry is the same collection and the same shape the documents path
    // writes, with the content hash the gate matches on.
    queueSource({ file_name: 'crawl.md', file_size: 96, file_type: 'md', file_hash: 'HASH-C1' });
    await startJob();
    await waitForTerminal();

    const upserts = mockDb.query.mock.calls.filter(([t]) => typeof t === 'string' && t.includes('APPEND(kept, @docs)'));
    expect(upserts.length).toBe(1);
    const bind = upserts[0][1];
    expect(bind.docs).toHaveLength(1);
    expect(bind.docs[0]).toMatchObject({
      kind: 'crawl',
      file_id: 'f1',
      file_hash: 'HASH-C1',
      import_state: 'imported'
    });
    // and the gate CONSULTED the other repositories before the stamp: the
    // oldest-other-live-repository query ran once with this hash
    const gates = mockDb.query.mock.calls.filter(
      ([t]) => typeof t === 'string' && t.includes('POSITION(@hashes, s.file_hash)')
    );
    expect(gates).toHaveLength(1);
    expect(gates[0][1]).toMatchObject({ rid: 'r1', hashes: ['HASH-C1'] });
  });

  test('a crawl of content a LIVE repository already backs is refused 409 DUPLICATE_CONTENT (the reverse order)', async () => {
    // Before this fix the crawl path never ASKED: a document corpus and a
    // crawled corpus could hold the same content. The gate is the documents
    // path's own query — the refusal mirrors its message and code.
    const restore = installGate({
      dupRow: { repo_id: 'r-other', name: 'Other Repo', dupFiles: [{ file_id: 'x', file_name: 'dup.md' }] }
    });
    authedAxios.get.mockResolvedValueOnce({
      status: 200,
      data: { file: { file_name: 'crawl.md', file_size: 96, file_hash: 'HASH-C1' } }
    });
    try {
      await expect(startJob()).rejects.toMatchObject({ code: 'DUPLICATE_CONTENT', status: 409 });
    } finally {
      restore();
    }

    // the refusal releases the reservation and closes the run's own record
    // (no worker was started) — the repository is re-startable immediately
    expect(conv.live.has('r1')).toBe(false);
    const close = mockDb.query.mock.calls.find(
      ([t]) => typeof t === 'string' && t.includes('started_at == @startedAt')
    );
    expect(close).toBeTruthy();
    expect(close[1].patch).toMatchObject({ status: 'failed' });
    expect(close[1].startedAt).toBeTruthy();
    // no runner: nothing was ingested
    expect(ingestService.ingestRepoConcepts).not.toHaveBeenCalled();
  });

  test('a refused start RESTORES a prior terminal record instead of overwriting it', async () => {
    // The documents path's shape: a healthy 'done' (its summary) survives a
    // refusal — the web client renders a failed record as "delete the
    // repository", which would be a lie about a healthy repo.
    const previous = {
      status: 'done',
      stage: 'done',
      pages_done: 5,
      started_at: '2026-01-01T00:00:00.000Z',
      finished_at: '2026-01-01T00:01:00.000Z',
      summary: { created: 5, updated: 0, skipped_dedup: 0 }
    };
    const restore = installGate({
      dupRow: { repo_id: 'r-other', name: 'Other Repo', dupFiles: [{ file_id: 'x', file_name: 'dup.md' }] },
      returnOld: [previous]
    });
    authedAxios.get.mockResolvedValueOnce({
      status: 200,
      data: { file: { file_name: 'crawl.md', file_size: 96, file_hash: 'HASH-C1' } }
    });
    try {
      await expect(startJob()).rejects.toMatchObject({ code: 'DUPLICATE_CONTENT', status: 409 });
    } finally {
      restore();
    }

    const close = mockDb.query.mock.calls.find(
      ([t]) => typeof t === 'string' && t.includes('started_at == @startedAt')
    );
    expect(close).toBeTruthy();
    // replace=true (mergeObjects false) + the restored record as the patch
    expect(close[1].mergeObjects).toBe(false);
    expect(close[1].patch).toMatchObject({ status: 'done', pages_done: 5 });
  });

  test('a crawl whose content is IN FLIGHT into another repository is refused 409 DUPLICATE_CONTENT_IN_FLIGHT (#3400)', async () => {
    // The durable source_documents[] entry lands only at the stamp, minutes
    // into a crawl — the #1744 in-process claim registry is what closes the
    // gate's check-then-act window (the documents path claims; so must the
    // crawl). Here the OTHER repository's import holds the hash claim while
    // the crawl starts.
    const claims = claimsRegistry;
    claims.resetContentClaims();
    try {
      claims.claimContent('r-other', 'hash', ['HASH-C1']);
      authedAxios.get.mockResolvedValueOnce({
        status: 200,
        data: { file: { file_name: 'crawl.md', file_size: 96, file_hash: 'HASH-C1' } }
      });
      await expect(startJob()).rejects.toMatchObject({ code: 'DUPLICATE_CONTENT_IN_FLIGHT', status: 409 });

      // the refused start released its OWN claim and closed its record —
      // the repository is re-startable immediately
      expect(conv.live.has('r1')).toBe(false);
      expect(() => claims.claimContent('r1', 'file', ['f1'])).not.toThrow();
      // the foreign claim survives the crawl's refusal
      expect(() => claims.claimContent('r1', 'hash', ['HASH-C1'])).toThrow(/in flight/);
      const close = mockDb.query.mock.calls.find(
        ([t]) => typeof t === 'string' && t.includes('started_at == @startedAt')
      );
      expect(close).toBeTruthy();
      expect(close[1].patch).toMatchObject({ status: 'failed' });
    } finally {
      claims.resetContentClaims();
    }
  });

  test('the crawl releases its content claims once the source record is durable', async () => {
    const claims = claimsRegistry;
    claims.resetContentClaims();
    try {
      authedAxios.get.mockResolvedValueOnce({
        status: 200,
        data: { file: { file_name: 'crawl.md', file_size: 96, file_type: 'md', file_hash: 'HASH-C1' } }
      });
      const buf = Buffer.from('# Source: a\n\nbody one.\n', 'utf8');
      authedAxios.get.mockResolvedValueOnce({
        status: 200,
        headers: { 'content-length': String(buf.length) },
        data: Readable.from([buf])
      });
      await startJob();
      await waitForTerminal();
      // Released with the stamp — both the file id and the hash are free
      // for the next import (an unreleased claim would 409 every retry).
      expect(() => claims.claimContent('r-other', 'file', ['f1'])).not.toThrow();
      expect(() => claims.claimContent('r-other', 'hash', ['HASH-C1'])).not.toThrow();
    } finally {
      claims.resetContentClaims();
    }
  });

  test('stamps okf_repo_id (+ the restriction snapshot) onto the doc-repo source file', async () => {
    // The per-file DOCUMENT_IN_ANOTHER_REPO check and the UI badge read the
    // file's okf_repo_id stamp — the crawl path used to leave it unstamped,
    // so a crawled file could be document-imported elsewhere without the
    // per-file guard noticing.
    queueSource({ file_name: 'crawl.md', file_size: 96, file_type: 'md' });
    await startJob();
    await waitForTerminal();

    expect(authedAxios.patch).toHaveBeenCalledWith(
      expect.stringContaining('/api/files/f1'),
      expect.objectContaining({ okf_repo_id: 'r1', okf_restricted: false }),
      expect.anything()
    );
  });

  test('a stamp failure of the doc-repo PATCH is fail-soft — the conversion completes', async () => {
    queueSource({ file_name: 'crawl.md', file_size: 96, file_type: 'md' });
    authedAxios.patch.mockRejectedValueOnce(new Error('doc-repo down'));
    await startJob();
    const terminal = await waitForTerminal();
    expect(terminal.status).toBe('done');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('was NOT stamped'),
      expect.objectContaining({ repo_id: 'r1', file_id: 'f1' })
    );
  });

  test('W-A364 F1 — a provenance-row failure NEVER skips the durable source record or the per-file stamps', async () => {
    // The editor panel's row is fail-soft; the DURABLE source_documents[]
    // entry is fatal-doctrine — an early return between the two left the
    // crawled corpus invisible to the DUPLICATE_CONTENT and SOURCES-BUSY
    // gates in both directions (the exact defect #1791 closes, silently).
    // Force the PROVENANCE-ROW write to fail: the stamp's own UPDATE (the
    // editor panel's source_document block) — intercepted by shape, thrown
    // once, everything else flows.
    const original = mockDb.query.getMockImplementation();
    mockDb.query.mockImplementation(async (aql, bind) => {
      const t = typeof aql === 'string' ? aql : '';
      if (t.includes('source_document:')) throw new Error('db down for the provenance row');
      return original(aql, bind);
    });
    queueSource({ file_name: 'crawl.md', file_size: 96, file_hash: 'HASH-C1' });
    try {
      await startJob();
      await waitForTerminal();
    } finally {
      mockDb.query.mockImplementation(original);
    }
    // the row failed... and the durable record + the per-file stamp happened anyway
    expect(logger.warn.mock.calls.some((c) => String(c[0]).includes('Source-document stamp failed'))).toBe(true);
    const upsert = mockDb.query.mock.calls.filter(([t]) => typeof t === 'string' && t.includes('APPEND(kept, @docs)'));
    expect(upsert).toHaveLength(1);
    expect(upsert[0][1].docs[0]).toMatchObject({ file_id: 'f1', file_hash: 'HASH-C1' });
    expect(authedAxios.patch).toHaveBeenCalledWith(
      expect.stringContaining('/api/files/f1'),
      expect.objectContaining({ okf_repo_id: 'r1' }),
      expect.anything()
    );
  });

  test('W-A364 F3 — a source with NO content hash is loudly visible (the gate cannot cover it)', async () => {
    // The gate's fail-closed shape covers an unFETCHABLE source; a hashless
    // one (a legacy doc-repo file) passes the fetch and would sail through
    // both directions of the gate in silence — the log line is the one
    // place the gap shows.
    queueSource({ file_name: 'crawl.md', file_size: 96 }); // no file_hash
    await startJob();
    await waitForTerminal();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('no content hash'),
      expect.objectContaining({ repo_id: 'r1', file_id: 'f1' })
    );
  });

  test('W-A364 F4 — an unreadable repo doc during the restriction stamp is an ERROR naming the remedy', async () => {
    // The restriction snapshot rides the okf_restricted stamp; a transient
    // read failure stamps okf_restricted:false — for a RESTRICTED repository
    // that is a security-relevant drift, and it must be visible WITH the
    // repair (the Access panel's re-toggle re-propagates from the live doc).
    // The ONE metadata fetch (startConversion) and the ONE download —
    // queued in the order the start consumes them. (The dead second pair a
    // draft of this test queued misled a reader into thinking the start
    // fetches meta twice — W-A364 fix-review nit 2.)
    queueSource({ file_name: 'crawl.md', file_size: 96, file_type: 'md' });
    // The restriction read is a DOCUMENT read (store.fetchRepoDoc), and it
    // is the repo doc's FIRST document read of the start (the queued write
    // and the durable upsert are queries; the REPO-GONE guard reads only
    // inside the runner's flushes). Fail exactly that first read.
    const handle = mockDb.collection('okf_repositories');
    const origDoc = handle.document.bind(handle);
    let docReads = 0;
    handle.document = async (...a) => {
      if (docReads++ === 0) throw new Error('db down for the restriction read');
      return origDoc(...a);
    };
    try {
      await startJob();
      await waitForTerminal();
    } finally {
      handle.document = origDoc;
    }
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('okf_restricted stamp'),
      expect.objectContaining({ repo_id: 'r1' })
    );
    expect(logger.error.mock.calls.some((c) => String(c[0]).includes('re-propagates'))).toBe(true);
  });

  test('a source_documents[] write failure is FATAL (SOURCE_STAMP_FAILED) — the repository must own its sources', async () => {
    // The producer's doctrine: the DUPLICATE_CONTENT and SOURCES-BUSY gates
    // read this list; an entry that never landed leaves the content
    // unprotected everywhere. The conversion does not start.
    const restore = installGate({ upsertError: new Error('db down') });
    authedAxios.get.mockResolvedValueOnce({
      status: 200,
      data: { file: { file_name: 'crawl.md', file_size: 96, file_hash: 'HASH-C1' } }
    });
    try {
      await expect(startJob()).rejects.toMatchObject({ code: 'SOURCE_STAMP_FAILED', status: 500 });
    } finally {
      restore();
    }
    expect(conv.live.has('r1')).toBe(false);
    expect(ingestService.ingestRepoConcepts).not.toHaveBeenCalled();
  });
});

describe('stampSourceDocument via startConversion', () => {
  test('stamps file metadata onto the repo doc', async () => {
    queueMetadata();
    authedAxios.get.mockResolvedValueOnce({
      status: 200,
      headers: { 'content-length': '0' },
      data: Readable.from([])
    });
    await startJob({ url: null, crawl_job_id: null });
    await waitForTerminal();

    const stamp = mockDb.query.mock.calls
      .map((c) => (c[1] && c[1].file_id ? c[1] : null))
      .filter(Boolean)
      .find((b) => b.file_name === 'crawl.md');
    expect(stamp).toMatchObject({
      repo_id: 'r1',
      file_id: 'f1',
      file_name: 'crawl.md',
      size_bytes: 96,
      file_type: 'md',
      uploaded_date: '2026-09-02T10:00:00Z'
    });
  });

  test('a doc-repo file that carries only `mimetype` is stamped with that type', async () => {
    // The doc-repo build in the field writes `file_type`; an older one wrote
    // `mimetype`. The SHARED coercion accepts both, so the crawl path and
    // the import path store the same file_type for the same document — the
    // two paths used to carry their own copy of the mapping and drift.
    authedAxios.get.mockResolvedValueOnce({
      status: 200,
      data: { file: { file_name: 'crawl.md', file_size: 96, mimetype: 'text/markdown' } }
    });
    authedAxios.get.mockResolvedValueOnce({
      status: 200,
      headers: { 'content-length': '0' },
      data: Readable.from([])
    });
    await startJob({ url: null, crawl_job_id: null });
    await waitForTerminal();

    const stamp = mockDb.query.mock.calls
      .map((c) => (c[1] && c[1].file_id ? c[1] : null))
      .filter(Boolean)
      .find((b) => b.file_name === 'crawl.md');
    expect(stamp).toMatchObject({ file_type: 'text/markdown' });
  });

  test('metadata fetch failure refuses the start (SOURCE_UNVERIFIABLE, fail-closed — the documents path’s shape)', async () => {
    // FAIL-CLOSED (issue #1791): a source whose metadata cannot be verified
    // cannot be checked against the other live repositories' content — the
    // crawl no longer starts blind (the old fail-soft shape) and the start
    // refusal is the same one the documents import answers.
    authedAxios.get.mockRejectedValueOnce(new Error('doc-repo 500'));
    await expect(startJob()).rejects.toMatchObject({ code: 'SOURCE_UNVERIFIABLE', status: 502 });
    // the refused start releases the reservation and closes the record —
    // the repository is re-startable immediately
    expect(conv.live.has('r1')).toBe(false);
    const close = mockDb.query.mock.calls
      .map((c) => c[0])
      .filter((t) => typeof t === 'string' && t.includes('started_at == @startedAt'));
    expect(close.length).toBe(1); // the ownership-scoped failed-record close
  });

  // Baseline F-1 (security review, 2026-11-15): the crawl-seed url is
  // caller-supplied and the editor renders source_document.url as a raw
  // :href anchor — the stamp is the one choke point where an executable
  // scheme can be stopped before it reaches the corpus.
  test('stamps http/https seed urls verbatim', async () => {
    queueMetadata();
    authedAxios.get.mockResolvedValueOnce({
      status: 200,
      headers: { 'content-length': '0' },
      data: Readable.from([])
    });
    await startJob({ url: 'https://crawl.example/seed' });
    await waitForTerminal();

    const stamp = mockDb.query.mock.calls
      .map((c) => (c[1] && c[1].file_id ? c[1] : null))
      .filter(Boolean)
      .find((b) => b.file_name === 'crawl.md');
    expect(stamp).toMatchObject({ url: 'https://crawl.example/seed' });
  });

  test.each([
    ['javascript:alert(1)'],
    ['JAVASCRIPT:alert(1)'],
    ['HTTPS://EXAMPLE/SEED'],
    [' data:text/html,<script>'],
    ['vbscript:msgbox'],
    ['file:///etc/passwd'],
    ['#fragment-only'],
    ['not a url at all']
  ])('strips a non-http seed url (%s) to null before stamping', async (bad) => {
    queueMetadata();
    authedAxios.get.mockResolvedValueOnce({
      status: 200,
      headers: { 'content-length': '0' },
      data: Readable.from([])
    });
    await startJob({ url: bad });
    await waitForTerminal();

    const stamp = mockDb.query.mock.calls
      .map((c) => (c[1] && c[1].file_id ? c[1] : null))
      .filter(Boolean)
      .find((b) => b.file_name === 'crawl.md');
    expect(stamp).toMatchObject({ url: null });
  });
});

// ---- size authority: metadata size beats missing content-length -------------

describe('size authority (metadata size > missing content-length)', () => {
  test('bytes_total + cap use the doc-repo metadata size when /download sends no length', async () => {
    // Metadata says 96 bytes; stream sends NO content-length.
    queueMetadata();
    authedAxios.get.mockResolvedValueOnce({
      status: 200,
      headers: {},
      data: Readable.from(['## Source: https://a.example/one\n# One\nbody'])
    });
    await startJob();
    const terminal = await waitForTerminal();
    expect(terminal.status).toBe('done');
    expect(terminal.bytes_total).toBe(96);
  });

  test('cap fires from the metadata size even without content-length', async () => {
    // Metadata claims 11 GB; the stream offers no content-length at all.
    authedAxios.get
      .mockResolvedValueOnce({ status: 200, data: { file: { file_name: 'big.md', file_size: 11 * 1024 ** 3 } } })
      .mockResolvedValueOnce({ status: 200, headers: {}, data: Readable.from([]) });
    await startJob();
    const terminal = await waitForTerminal();
    expect(terminal.status).toBe('failed');
    expect(terminal.code).toBe('CRAWL_SOURCE_TOO_LARGE');
    expect(ingestService.ingestRepoConcepts).not.toHaveBeenCalled();
  });
});

// ---- cross-linking: intra-crawl links become concept-relative links ---------

describe('cross-linking (intra-crawl links -> concept-relative)', () => {
  test('links to other crawled pages become ./path.md; out-of-crawl stay absolute', async () => {
    const md = [
      '## Source: https://a.example/one',
      '# One',
      'See [Two](https://b.example/two) and [ext](https://outside.example/x).',
      '## Source: https://b.example/two',
      '# Two',
      'Back to [One](https://a.example/one).'
    ].join('\n');
    mockSource(md);
    await startJob();
    const terminal = await waitForTerminal();

    expect(terminal.status).toBe('done');
    const pages = ingestService.ingestRepoConcepts.mock.calls[0][1].concepts;
    // Forward link (page 1 -> page 2) resolved from the complete map.
    expect(pages[0].body).toContain('[Two](./b-example-two.md)');
    expect(pages[0].body).not.toContain('https://b.example/two');
    // Out-of-crawl links stay absolute.
    expect(pages[0].body).toContain('[ext](https://outside.example/x)');
    // Back link (page 2 -> page 1) resolved the same way.
    expect(pages[1].body).toContain('[One](./a-example-one.md)');
  });

  test('url normalization: www./fragment/trailing-slash variants still resolve', async () => {
    const md = [
      '## Source: https://a.example/one',
      '# One',
      'Link with noise: [Two](https://www.b.example/two/#section).',
      '## Source: https://b.example/two',
      '# Two',
      'body'
    ].join('\n');
    mockSource(md);
    await startJob();
    const terminal = await waitForTerminal();
    expect(terminal.status).toBe('done');
    const pages = ingestService.ingestRepoConcepts.mock.calls[0][1].concepts;
    expect(pages[0].body).toContain('[Two](./b-example-two.md)');
  });

  test('image link to a crawled page: cross-link wins over the image rewrite', async () => {
    const md = [
      '## Source: https://a.example/one',
      '# One',
      '![Two](https://b.example/two)',
      '## Source: https://b.example/two',
      '# Two',
      'body'
    ].join('\n');
    mockSource(md);
    await startJob();
    await waitForTerminal();
    const pages = ingestService.ingestRepoConcepts.mock.calls[0][1].concepts;
    // rewriteCrossLinks runs first (in-crawl target wins), then
    // sanitizeCrawlBody converts the image into a plain page link.
    expect(pages[0].body).toContain('[Two](./b-example-two.md)');
  });
});

describe('directive (David, 2026-09-04): a conversion whose repo is gone self-terminates', () => {
  test('(b) repo deleted mid-conversion → flush throws REPO_GONE → conversion failed', async () => {
    // Program the source stream so the run reaches the first flush, THEN the
    // guard discovers the repo is gone.
    mockSource('# Crawl\n\n## Source: /a\n\nA page');
    // The beforeEach seeded repo 'r1'; delete it before the conversion runs.
    mockDb.collection('okf_repositories').remove('r1');
    const started = await conv.startConversion({ repo_id: 'r1', file_id: 'f1', split_mode: 'B' });
    expect(started.status).toBe('queued');
    const terminal = await waitForTerminal();
    expect(terminal.status).toBe('failed');
    expect(terminal.error).toContain('deleted mid-conversion');
    expect(ingestService.ingestRepoConcepts).not.toHaveBeenCalled(); // never imported into a ghost
  });
});

describe('TITLE RULING (David 2026-09-06 — page name, never raw link text)', () => {
  test('(1) URL last path segment unslugified wins', () => {
    expect(conv.deriveTitleFromUrl('https://en.wikipedia.org/wiki/100_metres_hurdles')).toBe('100 metres hurdles');
    expect(conv.deriveTitleFromUrl('https://www.gov.example/services/registration%20of%20birth.html')).toBe(
      'registration of birth'
    );
  });

  test('root/index URLs yield nothing (fallback to heading)', () => {
    expect(conv.deriveTitleFromUrl('https://en.wikipedia.org/')).toBe('');
    expect(conv.deriveTitleFromUrl('https://x.example/index.html')).toBe('');
  });

  test('(2) first heading cleaned of markdown tokens', () => {
    expect(conv.deriveTitleFromBody('# Battle of Waterloo\nbody')).toBe('Battle of Waterloo');
    expect(conv.deriveTitleFromBody('## [Russo-Ukrainian War](https://x.example/w) — overview')).toBe(
      'Russo-Ukrainian War — overview'
    );
  });

  test('the garbage class David sampled is NEVER a title', () => {
    // Link UNWRAPS to its anchor text — the URL is metadata, never a name.
    expect(conv.cleanTitle('[ISO](https://en.wikipedia.org/wiki/I)')).toBe('ISO');
    // The raw markdown form with the URL can never appear as a title.
    expect(conv.cleanTitle('[ISO](https://en.wikipedia.org/wiki/I)')).not.toContain('https://');
    expect(conv.cleanTitle('%')).toBe('%');
    expect(conv.cleanTitle('`33.`')).toBe('33.');
  });
});
