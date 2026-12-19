'use strict';

// services/ingest-service.js — the INTERIM wiring shim (MR 4m of the
// hexagonal carry-over, #2711). ZERO policy and zero AQL live here: the
// per-concept pipeline (4a parse → 4b upsert → 4c conformance → 4d PII →
// 4e dedup → 4f enqueue), the zip intake mapping, the curation finalize,
// the re-split, the wipe and the delete cascade all live in the domain;
// every storage effect crosses the ingest-store port; the bundle unzip
// crosses the zip-intake adapter; the parse/conformance/meta/PII/
// repository/audit siblings, the identity grammar, the slug SSOT, the
// split engine, the ceiling and the graph-lifecycle hexagon arrive as
// injected deps; the env knobs, the meter, the constants, the doc-repo
// HTTP client and authedAxios/config/logger/tracing are this shim's
// wiring. The llm-curation and crawl-conversion lookups stay LAZY (both
// require THIS module — the dependency stays one-way).

<<<<<<< HEAD
const config = require('../config');
=======
const config = require('../src/host/config');
>>>>>>> origin/main
const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const { getMeter } = require('../shared-lib/metrics');
const { aql } = require('arangojs');
<<<<<<< HEAD
const { stringify } = require('./safe-frontmatter');
=======
const { stringify } = require('../src/adapters/frontmatter/safe-frontmatter');
>>>>>>> origin/main
const typeInference = require('./type-inference-service');
// #1172: ONE identity grammar. The crawl re-split (splitBySourceMarkers) is
// the READER side of what crawl-conversion-service authors — deriving paths
// and titles with the same helpers keeps re-ingested legacy content's
// concept ids/titles convergent with the original conversion instead of
// drifting (dedup misses, duplicate concepts).
<<<<<<< HEAD
const { conceptPathForUrl, deriveTitleFromUrl, deriveTitleFromBody, cleanTitle } = require('./crawl-identity');
const { slugify: slugSSOT } = require('./slug');
=======
const {
  conceptPathForUrl,
  deriveTitleFromUrl,
  deriveTitleFromBody,
  cleanTitle
} = require('../src/domain/repository/crawl-identity');
const { slugify: slugSSOT } = require('../src/domain/repository/slug');
>>>>>>> origin/main
const parserService = require('./parser-service');
const conformanceService = require('./conformance-service');
const conceptMetaService = require('./concept-meta-service');
const piiService = require('./pii-service');
const repositoryService = require('./repository-service');
<<<<<<< HEAD
const { splitConceptBody, partPath } = require('./concept-splitter');
=======
const { splitConceptBody, partPath } = require('../src/domain/concept-split/concept-splitter');
>>>>>>> origin/main
const { maxConceptDocChars, conceptTooLargeError } = require('./concept-ceiling');

const { workingGraphName } = require('./graph-lifecycle-service');
const auditService = require('./audit-service');
const { authedAxios } = require('./service-token');
// ONE identity: the pure vocabulary and IngestError live in the domain
// module; the shim re-exports the SAME objects.
const {
  createIngestService,
  IngestError,
  deriveAclLabels,
  findDuplicateEntryNames
} = require('../src/domain/ingest/service');

// !1081 — 200 was wrong for almost every real deployment. It is checked AFTER
// the document-ceiling split, so the operator's "how many documents did I pick"
// is not the number the cap sees: Bali was 999 documents in and 1112 concepts
// out (89 split families), which a 200 cap rejects outright. 1000 covers the
// overwhelming majority of real deployments without tuning, and is high enough
// that nobody trips it by accident — so TOO_MANY_CONCEPTS stays reserved for
// genuine misconfiguration rather than for ordinary large crawls.
//
// It is NOT a safety limit on its own: the bounds that actually protect the
// machine are the per-concept doc ceiling and the lane caps. Raise it per
// deployment rather than treating it as fixed.
const DEFAULT_MAX_CONCEPTS = 1000;
const ENQUEUE_TIMEOUT_MS = 30000; // 4f cap — never hang the request on doc-repo
// Decompressed size cap (zip-bomb guard). 25 MiB was below real bundles: Bali
// is 91.9 MB decompressed and Indonesia 109.4 MB, so BOTH would be rejected
// by the guard. 256 MiB keeps the guard doing its actual job (stopping a
// decompression bomb) while admitting ordinary large corpora. This is a bomb
// guard, NOT a capacity knob — unlike OKF_INGEST_MAX_CONCEPTS it has no
// legitimate reason to be raised further.
const DEFAULT_MAX_ZIP_BYTES = 268435456; // 256 MiB decompressed cap

const meter = getMeter();
const opsCounter = meter.createCounter('okf_ingest_operations_total', {
  description: 'OKF orchestrator import operations'
});
function recordOp(operation, status) {
  try {
    opsCounter.add(1, { operation, status });
  } catch {
    /* meter no-op when observability off */
  }
}

/** OKF_INGEST_MAX_CONCEPTS resolver shared by the controller pre-check and
 * the service cap (a garbage env value falls back to the default — parseInt's
 * NaN silently disables a hand-rolled `x > NaN` comparison). */
function maxConceptsFromEnv() {
  const parsed = parseInt(process.env.OKF_INGEST_MAX_CONCEPTS || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_CONCEPTS;
}

/** Decompressed zip size cap (zip-bomb guard). */
function maxZipBytesFromEnv() {
  const parsed = parseInt(process.env.OKF_INGEST_MAX_ZIP_BYTES || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_ZIP_BYTES;
}

/** Slugify a title (or name) into a stable path component: "Service Directory"
 * → "service-directory". ASCII-fold (the #1190 SSOT's only folding consumer),
 * lowercase, non-alphanum → '-'. May return
 * '' for non-Latin input — uniquifySlug() handles that (empty is a collision
 * class of its own: every non-Latin title would otherwise collide). */
const slugify = (value) => slugSSOT(value, { fold: true });

/** IMPORT CONCURRENCY (perf, David 2026-09-05: "importing should be much
 * faster"): the per-concept pipeline is dominated by the PII sidecar scan —
 * MEASURED 69-111 s on ~850 KB crawl pages (presidio NER is CPU-bound), so a
 * sequential 999-concept import spent ~2 h almost entirely in 4d. OKF_IMPORT_
 * CONCURRENCY caps how many concepts flow through the 4a→4f pipeline at once
 * (default 1 = the historical sequential behavior, byte-for-byte). Match the
 * cap to the sidecar's PII_WEB_CONCURRENCY (2 uvicorn workers absorb 2
 * concurrent NER scans). parse/conformance/meta stages are ms-scale and
 * overlap under the scans. */
function importConcurrency() {
  const parsed = parseInt(process.env.OKF_IMPORT_CONCURRENCY || '', 10);
  // The fallback stays 1 while the DEPLOYMENT default is 4 (compose / env /
  // env.j2 / docs, !1080). These are deliberately different surfaces: compose
  // always sets the variable, so 4 is what a deployment actually runs, whereas
  // this is the defensive value used when the variable is absent or malformed.
  //
  // Raising it to 4 to "make them consistent" was TRIED and REVERTED:
  // import-links-integration.test.js exercises the real import path against a
  // mock DB and fails at 4 lanes — the index concept never lands in
  // okf_concepts_meta. Sequential is also the safer behaviour for anything
  // running okf-server outside compose.
  return Math.min(Math.max(Number.isFinite(parsed) && parsed > 0 ? parsed : 1, 1), 16);
}

const STATICS = new Set([
  'IngestError',
  'deriveAclLabels',
  'findDuplicateEntryNames',
  'maxConceptsFromEnv',
  'maxZipBytesFromEnv',
  'maxConceptDocChars',
  'partPath'
]);

// One MUTABLE store backing every static — jest.spyOn installs through
// the write-through set/defineProperty traps (the MR4c semantics,
// extended to statics).
function resolveStatic(prop) {
  return STATIC_VALUES[prop];
}
const STATIC_VALUES = {
  IngestError,
  deriveAclLabels,
  findDuplicateEntryNames,
  maxConceptsFromEnv,
  maxZipBytesFromEnv,
  maxConceptDocChars,
  partPath
};

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createIngestStore } = require('../src/adapters/arangodb/ingest-store');
  const { createZipIntake } = require('../src/adapters/zip/zip-intake');
  _svc = createIngestService({
    store: createIngestStore({ getDb: () => dbService.getConnection('default'), aql }),
    parseZip: createZipIntake().parseZipEntries,
    parserService,
    conformanceService,
    conceptMetaService,
    piiService,
    repositoryService,
    typeInference,
    auditService,
    workingGraphName,
    llmCuration: () => require('./llm-curation-service'),
    crawlIdentity: { conceptPathForUrl, deriveTitleFromUrl, deriveTitleFromBody, cleanTitle },
    slugify,
    splitConceptBody,
    partPath,
    maxConceptDocChars,
    conceptTooLargeError,
    stringify,
<<<<<<< HEAD
    runPool: require('./run-pool').runPool,
=======
    runPool: require('../src/domain/run-pool').runPool,
>>>>>>> origin/main
    recordOp,
    withSpan,
    logger,
    config,
    crawlHelpers: {
<<<<<<< HEAD
      // The whole conversion vocabulary the domain reaches: the durable close
      // (with its arm), the foreign-close warning, and the zip-run registry.
      failedConversionRecord: (...a) => require('./crawl-conversion-service').failedConversionRecord(...a),
      closeConversionDurably: (...a) => require('./crawl-conversion-service').closeConversionDurably(...a),
      warnForeignClose: (...a) => require('./crawl-conversion-service').warnForeignClose(...a),
      beginZipRun: (repoId) => require('./crawl-conversion-service').beginZipRun(repoId),
      endZipRun: (run) => require('./crawl-conversion-service').endZipRun(run)
=======
      failedConversionRecord: (...a) => require('./crawl-conversion-service').failedConversionRecord(...a)
>>>>>>> origin/main
    },
    maxConceptsFromEnv,
    maxZipBytesFromEnv,
    importConcurrency,
    piiWebConcurrency: () => process.env.PII_WEB_CONCURRENCY,
    enqueueTimeoutMs: ENQUEUE_TIMEOUT_MS,
    authedAxios,
    cores: require('os').cpus().length
  });
  return _svc;
}

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // thenable-guard: never await the shim itself
      if (STATICS.has(prop)) return resolveStatic(prop);
      return build()[prop]; // NO bind: this-free closures; a bound wrapper loses jest-mock identity (MR4c)
    },
    set(_t, prop, value) {
      // write through: jest.spyOn and bare automocks must install so consumers
      // see the mock (the MR4c lesson) — statics write into the mutable store.
      if (STATICS.has(prop)) {
        STATIC_VALUES[prop] = value;
        return true;
      }
      build()[prop] = value;
      return true;
    },
    defineProperty(_t, prop, desc) {
      if (STATICS.has(prop)) {
        Object.defineProperty(STATIC_VALUES, prop, desc);
        return true;
      }
      Object.defineProperty(build(), prop, desc);
      return true;
    },
    deleteProperty(_t, prop) {
      if (STATICS.has(prop)) {
        delete STATIC_VALUES[prop];
        return true;
      }
      delete build()[prop];
      return true;
    },
    ownKeys() {
      // build() already carries the re-bound statics — dedupe (MR4b HIGH-2).
      return [...new Set([...Reflect.ownKeys(build()), ...STATICS])];
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (STATICS.has(prop)) {
        // A VALUE descriptor (not a synthetic getter): jest.spyOn redefines it
        // through the defineProperty trap and returns a working mock.
        return {
          enumerable: true,
          configurable: true,
          writable: true,
          value: resolveStatic(prop)
        };
      }
      return Reflect.getOwnPropertyDescriptor(build(), prop);
    }
  }
);
