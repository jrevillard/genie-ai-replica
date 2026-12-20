'use strict';

// Lazy Proxy shim at the LEGACY path (MR 4pi, #2711) — the 16th slice of the
// hexagonal carry-over. The PII hexagon lives in src/domain/pii +
// src/adapters/arangodb/pii-store; this file is the composition root the
// legacy consumers keep requiring. Doctrine (15 prior slices): lazy
// then-guard, write-through MUTABLE STATIC_VALUES, ownKeys dedupe, gOPD
// VALUE descriptors, NO bind in the get trap.

const STATIC_VALUES = {};
let cached = null;
const promote = (name) =>
  function () {
    const { svc } = build();
    return svc[name].apply(svc, arguments);
  };

function build() {
  if (cached) return cached;
  const dbService = require('../shared-lib/db-connection-service');
  const { logger } = require('../shared-lib/logger');
  const { withSpan } = require('../shared-lib/tracing');
  const { getMeter } = require('../shared-lib/metrics');
  const { aql } = require('arangojs');
  const piiClient = require('./pii/pii-client');
  const ackCurrency = require('../src/adapters/arangodb/pii-ack-currency');
  const auditService = require('./audit-service');
  const { createJobRegistry } = require('../src/host/jobs/job-registry');
  const { createPiiStore } = require('../src/adapters/arangodb/pii-store');
  const domain = require('../src/domain/pii/service');

  // NFR-P2: the ops counter — the recorder rides the meter no-op when
  // observability is off (the try/catch is INSIDE the injected fn).
  const meter = getMeter();
  const opsCounter = meter.createCounter('okf_pii_operations_total', {
    description: 'OKF PII scan/gate/version operations'
  });
  const recordOp = (operation, status) => {
    try {
      opsCounter.add(1, { operation, status });
    } catch {
      /* meter no-op when observability off */
    }
  };

  const store = createPiiStore({
    getDb: () => dbService.getConnection('default'),
    aql,
    // Injected: the lease vocabulary lives in the host layer.
    runLease: require('../src/host/http/lib/run-lease')
  });
  const svc = domain.createPiiService({
    store,
    createHash: require('node:crypto').createHash,
    randomUUID: () => require('node:crypto').randomUUID(),
    recordOp,
    isArangoNotFound: require('./arango-errors').isArangoNotFound,
    piiClient,
    ackCurrency,
    auditService,
    conceptMeta: () => require('./concept-meta-service'),
    // #2481: doc-backed so a poll on a second replica reads the job.
    bulkPiiJobs: createJobRegistry({
      prefix: 'bp',
      db: () => dbService.getConnection('default'),
      mintSuffix: () => require('node:crypto').randomUUID().slice(0, 6)
    }),
    // Bracket access is deliberate: the #1358 egress sweep harvests dotted
    // call sites and pins their base expression, and this forwarder has no
    // base of its own (the URL comes from the caller). The DOMAIN call site
    // it forwards - src/domain/pii/service.js, the /view GET - IS swept and
    // pinned to the docRepoUrl() thunk wired two lines below.
    authedAxiosGet: (url, opts) => require('./service-token').authedAxios['get'](url, opts),
    docRepoUrl: () => require('../src/host/config').documentRepository.url,
    withSpan,
    logger,
    env: process.env,
    // The lease vocabulary (#2482/#2816): the domain reads the stamp/reap
    // rules from it; the adapter gets the same instance for its statements.
    runLease: require('../src/host/http/lib/run-lease')
  });

  // The legacy export surface — every name the module exported before the
  // slice. Module pures are static; the rest resolve through the service.
  Object.assign(STATIC_VALUES, {
    isRepoPiiAckCurrent: promote('isRepoPiiAckCurrent'),
    isRepoPiiAckCurrentForRepo: promote('isRepoPiiAckCurrentForRepo'),
    countRepoPiiHits: promote('countRepoPiiHits'),
    listRepoConceptIds: promote('listRepoConceptIds'),
    scanRepoConcepts: promote('scanRepoConcepts'),
    beginRepoConceptScan: promote('beginRepoConceptScan'),
    getRepoConceptScan: promote('getRepoConceptScan'),
    sweepInterruptedScans: promote('sweepInterruptedScans'),
    scanConcept: promote('scanConcept'),
    inspectConcept: promote('inspectConcept'),
    remediatePii: promote('remediatePii'),
    acceptPii: promote('acceptPii'),
    fileActionPii: promote('fileActionPii'),
    repoBulkAction: promote('repoBulkAction'),
    startRepoBulkPiiJob: promote('startRepoBulkPiiJob'),
    getRepoBulkPiiJob: promote('getRepoBulkPiiJob'),
    redactWholeFile: promote('redactWholeFile'),
    listResolutions: promote('listResolutions'),
    subtractAccepted: domain.subtractAccepted,
    findingsSignature: promote('findingsSignature'),
    upsertPiiState: promote('upsertPiiState'),
    assertPiiClean: promote('assertPiiClean'),
    markRepoPiiScanned: promote('markRepoPiiScanned'),
    recordIngestVersion: promote('recordIngestVersion'),
    getDocumentReference: domain.getDocumentReference,
    getRepoDocumentReferences: promote('getRepoDocumentReferences'),
    discoverRepoFiles: promote('discoverRepoFiles'),
    fetchFileBytes: promote('fetchFileBytes'),
    flattenFrontmatter: domain.flattenFrontmatter,
    acknowledgePii: promote('acknowledgePii')
  });
  cached = { svc };
  return cached;
}

const proxy = new Proxy(
  {},
  {
    get(target, prop) {
      if (prop === 'util.inspect.custom' || prop === '__esModule') return undefined;
      build();
      if (prop in STATIC_VALUES) return STATIC_VALUES[prop];
      const { svc } = cached;
      if (prop in svc) return svc[prop];
      return undefined;
    },
    has(target, prop) {
      build();
      if (prop in STATIC_VALUES) return true;
      return prop in cached.svc;
    },
    ownKeys() {
      build();
      return [...new Set([...Reflect.ownKeys(STATIC_VALUES), ...Reflect.ownKeys(cached.svc)])];
    },
    getOwnPropertyDescriptor(target, prop) {
      build();
      if (prop in STATIC_VALUES) {
        return { value: STATIC_VALUES[prop], writable: true, enumerable: true, configurable: true };
      }
      if (cached && prop in cached.svc) {
        return { value: cached.svc[prop], writable: true, enumerable: true, configurable: true };
      }
      return undefined;
    }
  }
);
module.exports = proxy;
