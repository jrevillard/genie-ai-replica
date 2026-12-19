'use strict';

// The producer documents domain seam tests (MR 4l of the hexagonal
// carry-over, #2711). Only factory-introduced contracts live here: the
// store-port assertion, the SHARED conversion registry identity (the
// documents path and the crawl path join the SAME in-flight map — one
// registry, whichever path started it), the durable sources-record
// failure vocabulary (the fatal SOURCE_REPO_VANISHED vs the wrapped
// SOURCE_STAMP_FAILED), and the adapter canonical absence verdict. The
// behavioural suite (producer-documents.test.js) drives the real hexagon
// at the legacy path and stays untouched.

const { createProducerDocumentsService } = require('../../src/domain/producer-documents/service');
const { createProducerDocumentsStore } = require('../../src/adapters/arangodb/producer-documents-store');

function fakeLogger() {
  return { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
}
const withSpan = async (name, fn) => fn({ setAttribute: jest.fn() });

const FULL_STORE = {
  patchConversionReturningOld: async () => null,
<<<<<<< HEAD
=======
  closeConversionIfOwned: async () => true,
>>>>>>> origin/main
  patchConversion: async () => {},
  fetchRepoDoc: async () => null,
  repoDocExists: async () => false,
  upsertSourceDocuments: async () => true,
  fetchDuplicateContentRow: async () => null
};

function makeDeps(over) {
  const base = {
    store: Object.assign({}, FULL_STORE),
    docRepo: { fetchDocMeta: async () => ({}), docRepoFileFields: () => ({}) },
    sourceHttp: {
      patchFileMeta: async () => {},
      downloadBuffer: async () => Buffer.from(''),
      mirrorIngestionLog: async () => {}
    },
    extractors: {
      pdf: async () => ({ text: '' }),
      docx: async () => ({ value: '' }),
      html: async () => ''
    },
    converters: { convertXlsx: async () => ({}), convertCsv: async () => ({}), slugify: (s) => s },
    ingest: { ingestRepoConcepts: async () => null, runImportCuration: async () => {} },
    topicLinkAuthoring: { authorRepoTopicLinksGuarded: async () => ({}), enabled: () => false },
    crawlConversion: {
      live: new Map(),
      reserveConversion: () => () => {},
      releaseConversion: () => {},
      acquireSlot: async () => {},
      releaseSlot: () => {},
      sweepInterruptedOnce: async () => {},
      maxSourceBytesFromEnv: () => 1024 * 1024 * 1024,
      isTerminal: () => false,
      failedConversionRecord: (err, extra) => Object.assign({ status: 'failed' }, extra)
    },
    claims: { claimContent: () => [], releaseContent: () => {} },
    safeMatter: (raw) => ({ data: {}, content: raw }),
    logger: fakeLogger(),
    withSpan,
    config: { documentRepository: { url: 'http://doc-repo' } },
    maxSegmentsPerFile: 40,
    maxFiles: 100,
    getDb: async () => ({})
  };
  return Object.assign(base, over);
}

test('the factory asserts the full store port', () => {
  const deps = makeDeps();
  delete deps.store.repoDocExists;
  expect(() => createProducerDocumentsService(deps)).toThrow(/repoDocExists/);
});

test('the shared conversion registry is ONE identity with the crawl path', () => {
  // The registry lives in the crawl-conversion shim; the producer shim
  // re-exports the SAME Map (producer.live). The domain receives it
  // injected — whatever the shim holds, the two paths must see one map.
  const shared = new Map();
  const deps = makeDeps();
  deps.crawlConversion.live = shared;
  const svc = createProducerDocumentsService(deps);
  expect(svc.live).toBe(shared);
});

test('a vanished repository document fails the sources record with SOURCE_REPO_VANISHED 404', async () => {
  const store = Object.assign({}, FULL_STORE, { upsertSourceDocuments: async () => false });
  const svc = createProducerDocumentsService(makeDeps({ store }));
  await expect(svc.stampSources('r1', ['f1'], {})).rejects.toMatchObject({
    code: 'SOURCE_REPO_VANISHED',
    status: 404
  });
});

test('a failed sources-record write wraps as SOURCE_STAMP_FAILED 500', async () => {
  const store = Object.assign({}, FULL_STORE, {
    upsertSourceDocuments: async () => {
      throw new Error('arango down');
    }
  });
  const svc = createProducerDocumentsService(makeDeps({ store }));
  await expect(svc.stampSources('r1', ['f1'], {})).rejects.toMatchObject({
    code: 'SOURCE_STAMP_FAILED',
    status: 500
  });
});

test('the adapter maps the canonical absence to null and rethrows real faults', async () => {
  const calls = [];
  const fakeDb = {
    collection: () => ({
      document: async (key) => {
        calls.push(key);
        const err = new Error('document not found: ' + key);
        err.errorNum = 1202;
        throw err;
      }
    }),
    query: async () => ({ all: async () => [] })
  };
  const store = createProducerDocumentsStore({ getDb: async () => fakeDb });
  await expect(store.fetchRepoDoc('r9')).resolves.toBeNull();
  expect(calls).toEqual(['r9']);
  const boom = Object.assign(new Error('collection not accessible'), { errorNum: 10 });
  const failingDb = {
    collection: () => ({
      document: async () => {
        throw boom;
      }
    }),
    query: async () => ({ all: async () => [] })
  };
  const store2 = createProducerDocumentsStore({ getDb: async () => failingDb });
  await expect(store2.fetchRepoDoc('r9')).rejects.toBe(boom);
});
<<<<<<< HEAD
=======

test('the CAS conversion close reports ownership truthfully', async () => {
  const seen = [];
  const fakeDb = {
    query: async (q, binds) => {
      seen.push(binds);
      return { all: async () => [] };
    }
  };
  const store = createProducerDocumentsStore({ getDb: async () => fakeDb });
  const written = await store.closeConversionIfOwned('r1', 't0', { status: 'failed' }, true, 'now');
  expect(written).toBe(false);
  expect(seen[0].mergeObjects).toBe(false);
  expect(seen[0].startedAt).toBe('t0');
});
>>>>>>> origin/main
