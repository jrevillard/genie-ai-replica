'use strict';

// The ingest domain seam tests (MR 4m of the hexagonal carry-over, #2711).
// Only factory-introduced contracts live here: the store-port assertion,
// the ONE IngestError identity, the zip-intake parse-error mapping (the
// duplicate-entry signal rides the parser rejection), the document-ceiling
// unsplittable refusal, the graph-collection truncation set (the row graphs
// plus the working name plus the legacy anchor), and the lane-capacity
// pairing log. The behavioural suites (ingest-service.test.js,
// ingest-worker.test.js) drive the real hexagon at the legacy path and
// stay untouched.

const { createIngestService } = require('../../src/domain/ingest/service');
const domain = require('../../src/domain/ingest/service');
const { createIngestStore } = require('../../src/adapters/arangodb/ingest-store');

function fakeLogger() {
  return { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
}
const withSpan = async (name, fn) => fn({ setAttribute: jest.fn() });

const STORE_OPS = [
  'countConceptMeta',
  'countUnscannedConceptMeta',
  'updateRepoDoc',
  'mergeConversionRecord',
  'updateRepoClassification',
  'updateRepoCuration',
  'collectRowGraphNames',
  'removeRepoConceptRows',
  'truncateGraphCollections',
  'fetchConceptChunkIds',
  'removeHasSourceEdges',
  'removeSourceChunks',
  'removeLinksToEdges',
  'removeEntityVertex',
  'sweepReverseLinks',
  'purgeConceptLogRows'
];
const FULL_STORE = {};
for (const op of STORE_OPS) FULL_STORE[op] = async () => 0;

function makeDeps(over) {
  return Object.assign(
    {
      store: Object.assign({}, FULL_STORE),
      parseZip: async () => [],
      parserService: {},
      conformanceService: {},
      conceptMetaService: { contentHash: () => 'h' },
      piiService: {},
      repositoryService: { getById: async () => null },
      typeInference: {},
      auditService: { writeAudit: async () => null },
      workingGraphName: () => 'G',
      llmCuration: async () => null,
      crawlIdentity: {
        conceptPathForUrl: (u, n) => 'p' + n,
        deriveTitleFromUrl: () => null,
        deriveTitleFromBody: () => null,
        cleanTitle: (s) => s
      },
      slugify: (s) => s,
      splitConceptBody: () => ({ unsplittable: false, parts: [], reason: '' }),
      partPath: (p) => p,
      maxConceptDocChars: () => 100000,
      conceptTooLargeError: (e) => Object.assign(new Error('too large'), e),
      stringify: (body) => body,
      runPool: async (items, n, fn) => Promise.all(items.map(fn)),
      recordOp: () => {},
      withSpan,
      logger: fakeLogger(),
      config: { documentRepository: { url: 'http://doc-repo' } },
      crawlHelpers: { failedConversionRecord: (err, extra) => Object.assign({ status: 'failed' }, extra) },
      maxConceptsFromEnv: () => 1000,
      maxZipBytesFromEnv: () => 268435456,
      importConcurrency: () => 1,
      piiWebConcurrency: () => undefined,
      enqueueTimeoutMs: 30000
    },
    over
  );
}

test('the factory asserts the full store port', () => {
  const deps = makeDeps();
  delete deps.store.purgeConceptLogRows;
  expect(() => createIngestService(deps)).toThrow(/purgeConceptLogRows/);
});

test('IngestError is ONE class identity through the domain and the factory', () => {
  const svc = createIngestService(makeDeps());
  expect(domain.IngestError).toBe(svc.IngestError);
  const err = new domain.IngestError('BAD_ZIP', 'boom', 400);
  expect(err).toBeInstanceOf(domain.IngestError);
  expect(err).toBeInstanceOf(svc.IngestError);
  expect(err.code).toBe('BAD_ZIP');
  expect(err.status).toBe(400);
});

test('the zip intake maps the parser duplicate-entry rejection onto VALIDATION_ERROR and unreadable zips onto BAD_ZIP', async () => {
  const dupErr = Object.assign(new Error('Duplicate entry name "a.md"'), { dupNames: ['a.md'] });
  const dupDeps = makeDeps({
    parseZip: async () => {
      throw dupErr;
    }
  });
  const dupSvc = createIngestService(dupDeps);
  await expect(dupSvc.zipToRawInputs('eml6YQ==', 1000, 'b')).rejects.toMatchObject({
    code: 'VALIDATION_ERROR'
  });
  const badSvc = createIngestService(
    makeDeps({
      parseZip: async () => {
        throw new Error('not a zip at all');
      }
    })
  );
  await expect(badSvc.zipToRawInputs('eml6YQ==', 1000, 'b')).rejects.toMatchObject({
    code: 'BAD_ZIP'
  });
});

test('an unsplittable over-ceiling document is rejected with the shared refusal at 400', () => {
  const deps = makeDeps({
    maxConceptDocChars: () => 10,
    splitConceptBody: () => ({ unsplittable: true, parts: [], reason: 'one giant section' })
  });
  const svc = createIngestService(deps);
  const raw = [{ concept_id: null, path: 'big.md', frontmatter: {}, body: 'x'.repeat(50) }];
  expect(() => svc.applyDocumentCeiling(raw)).toThrow(/too large/);
  try {
    svc.applyDocumentCeiling(raw);
  } catch (err) {
    expect(err.status).toBe(400);
  }
});

test('clear truncates the row graphs, the working name and the legacy anchor', async () => {
  const truncated = [];
  const store = Object.assign({}, FULL_STORE, {
    collectRowGraphNames: async () => ['OKF_r1_v2'],
    truncateGraphCollections: async (names) => {
      truncated.push(...names);
    }
  });
  const repoSvc = { getById: async () => ({ repo_id: 'r1', domain: 'general' }) };
  const svc = createIngestService(makeDeps({ store, repositoryService: repoSvc, workingGraphName: () => 'OKF_r1_v3' }));
  await svc.clearRepoConceptsAndGraph('r1');
  expect(truncated).toContain('OKF_r1_v2');
  expect(truncated).toContain('OKF_r1_v3');
  expect(truncated).toContain('OKF_r1');
});

test('the lane-capacity log reports the pairing flag from the sidecar env', () => {
  const infos = [];
  const logger = fakeLogger();
  logger.info = (msg, fields) => infos.push({ msg, fields });
  const deps = makeDeps({ logger, importConcurrency: () => 4 });
  const svc = createIngestService(deps);
  const lanes = svc._logLaneCapacity('r1', 42);
  expect(lanes).toBe(4);
  const fields = infos[0].fields;
  expect(fields.concepts).toBe(42);
  expect(fields.import_concurrency).toBe(4);
});

test('removeLinksToEdges counts writesExecuted (arangojs 8), not extra.deleted', async () => {
  const seen = [];
  const fakeDb = {
    collection: () => 'COLL',
    query: async () => {
      seen.push(1);
      return { extra: { stats: { writesExecuted: 7 } } };
    }
  };
  const store = createIngestStore({ getDb: async () => fakeDb, aql: (s) => s });
  expect(await store.removeLinksToEdges('G', 'G_ENTITY/c:x')).toBe(7);
  const legacyDb = {
    collection: () => 'COLL',
    query: async () => ({ extra: {} })
  };
  const legacyStore = createIngestStore({ getDb: async () => legacyDb, aql: (s) => s });
  expect(await legacyStore.removeLinksToEdges('G', 'G_ENTITY/c:x')).toBe(0);
});

test('the lane-capacity pairing flag reflects the injected sidecar workers', () => {
  const infos = [];
  const logger = fakeLogger();
  logger.info = (msg, fields) => infos.push({ msg, fields });
  const svc = createIngestService(makeDeps({ logger, importConcurrency: () => 4, piiWebConcurrency: () => '8' }));
  svc._logLaneCapacity('r1', 10);
  expect(infos[0].fields.paired).toBe(true);
  const svc2 = createIngestService(makeDeps({ logger, importConcurrency: () => 4, piiWebConcurrency: () => '2' }));
  svc2._logLaneCapacity('r1', 10);
  expect(infos[1].fields.paired).toBe(false);
});
