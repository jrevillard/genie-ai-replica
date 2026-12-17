'use strict';

// services/producer-service.js — the INTERIM wiring shim (MR 4l of the
// hexagonal carry-over, #2711). The PROCESS-STATE registries stay here
// (the content-claim registry, issue #1744); the conversion registry is
// the CRAWL shim's (this module requires it — never the reverse — and
// re-exports the SAME Map as live). ZERO policy and zero AQL live here:
// the import pre-flight, the conversion run and the source stamping all
// live in the domain; every store effect crosses the producer-documents-
// store port; the doc-repo HTTP legs cross the producer-source adapter;
// the pdf/docx/html extractors are the documents adapter; the MR 4a
// doc-repo client is built here and injected; ingest, topic-link
// authoring, the converters and the crawl-conversion shim arrive as the
// injected siblings; authedAxios/config/logger/tracing are this shim's
// wiring.

const config = require('../src/host/config');
const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { authedAxios } = require('./service-token');
const { withSpan } = require('../shared-lib/tracing');
const crawlConversion = require('./crawl-conversion-service');
const { MAX_PARTS } = require('../src/domain/concept-split/concept-splitter');
// ONE identity: the pure vocabulary lives in the domain module; the
// shim re-exports the SAME objects.
const {
  createProducerDocumentsService,
  structurePlainText,
  isHeadingCandidate,
  resolveCrossFileLinks
} = require('../src/domain/producer-documents/service');

const MAX_FILES = Math.max(1, parseInt(process.env.OKF_MAX_IMPORT_FILES, 10) || 100);

// The SHARED conversion registry — ONE in-flight conversion per repo_id,
// whichever path started it (documents or crawl). It lives in
// crawl-conversion-service, next to the shared FIFO slot: the producer
// requires the crawl service (the crawl service must NOT require the
// producer — that direction is circular), so this is the one place both
// paths can share. It matters: a crawl conversion and a documents conversion
// write the SAME repo.conversion record (the crawl MERGES its patch, and so
// does the producer's UPDATE — recursively on ArangoDB 3.12), so running both
// on one repo leaves a record that describes neither run (issue #1684).
//
// The RESERVATION is the guard: the entry is claimed synchronously, BEFORE
// the awaited stages below, so a second start for the same repo cannot slip
// through a check-then-set window and import the corpus twice.
const live = crawlConversion.live;

// ── the CONTENT claim (issue #1744) ─────────────────────────────────────────
// The DUPLICATE_CONTENT gate READS what another repository already holds, so
// it is a check-then-act: the importing run writes its own source_documents
// only LATER (stampSources), so two runs importing the same corpus into two
// DIFFERENT repositories both read the pre-stamp state and both passed the
// gate — the same content landed in two live repositories. The per-repo
// reservation above does not cover it (different repo ids).
//
// The claim is what closes that window: the candidate files and their
// content hashes are claimed SYNCHRONOUSLY (check and set with no await in
// between, so a second run cannot slip through the gap) BEFORE the duplicate
// query, and released once the sources are stamped — from then on the
// stamped source_documents are what the gate reads.
//
// In-process, like the conversion registry above and the job registry
// (job-registry.js): okf-server runs as a single replica (compose: one
// container; swarm: replicas=${OKF_ENABLED:-0}), so the registry spans
// every import this service can run.
const contentClaims = new Map(); // claim key -> owning repo_id

/**
 * Claim the candidate files + their content hashes for one import.
 * Synchronous on purpose: the check and the set must not be separated by an
 * await, or a concurrent run could slip in between and claim the same
 * content.
 *
 * The rule matches the durable gate's: the same content may not back a
 * DIFFERENT live repository. The target repository is exempt (its own
 * content is its own), exactly as the gate exempts it — so the two guards
 * agree on what "the same content" means.
 *
 * @param {string} repoId the importing repository
 * @param {'file'|'hash'} kind the key namespace
 * @param {string[]} values the candidate file ids or content hashes
 * @returns {string[]} the claim keys (handed back to releaseContent)
 */
function claimContent(repoId, kind, values) {
  const keys = values.map((value) => `${kind}:${value}`);
  for (const key of keys) {
    const owner = contentClaims.get(key);
    if (owner !== undefined && owner !== repoId) {
      logger.warn('Content claim refused — the same content is in flight into another repository', {
        repo_id: repoId,
        claimed_by: owner
      });
      // Its own code: DUPLICATE_CONTENT means "already imported — retract or
      // delete that repository", and that remedy is WRONG for a run that is
      // still in flight. The message says "in flight" so the web client
      // shows its wait-for-the-run advice instead.
      throw Object.assign(
        new Error('the same content is in flight into another OKF repository — wait for that import to finish'),
        { code: 'DUPLICATE_CONTENT_IN_FLIGHT', status: 409 }
      );
    }
  }
  for (const key of keys) contentClaims.set(key, repoId);
  return keys;
}

/**
 * Drop every claim. TEST SUITE ONLY (the registry is private): a test that
 * aborts between a claim and its release would otherwise leave the content
 * claimed for the rest of the process. The `__` prefix marks the export as
 * a test seam, not API.
 */
function resetContentClaims() {
  contentClaims.clear();
}

/**
 * Release a claim — ONLY the owner's claim: a late release must never drop
 * another import's claim.
 * @param {string} repoId the importing repository
 * @param {string[]|null} keys the keys returned by claimContent
 */
function releaseContent(repoId, keys) {
  if (!keys) return;
  for (const key of keys) {
    if (contentClaims.get(key) === repoId) contentClaims.delete(key);
  }
}

const STATICS = new Set([
  'MAX_FILES',
  'live',
  '__resetContentClaims',
  'structurePlainText',
  'isHeadingCandidate',
  'resolveCrossFileLinks'
]);

// One MUTABLE store backing every static — jest.spyOn installs through
// the write-through set/defineProperty traps (the MR4c semantics,
// extended to statics).
function resolveStatic(prop) {
  return STATIC_VALUES[prop];
}
const STATIC_VALUES = {
  MAX_FILES,
  live,
  __resetContentClaims: resetContentClaims,
  structurePlainText,
  isHeadingCandidate,
  resolveCrossFileLinks
};

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createProducerDocumentsStore } = require('../src/adapters/arangodb/producer-documents-store');
  // ONE connection-source statement, shared by the store ops and the domain's
  // pinned warm-up calls.
  const getDb = () => dbService.getConnection('default');
  const { createProducerSource } = require('../src/adapters/doc-repo/producer-source');
  const { createDocumentExtractors } = require('../src/adapters/documents/extractors');
  const { createDocRepoClient } = require('../src/adapters/doc-repo/client');
  const { convertXlsx, slugify } = require('./converters/xlsxSheetConverter');
  const { convertCsv } = require('./converters/csvSheetConverter');
  _svc = createProducerDocumentsService({
    store: createProducerDocumentsStore({ getDb }),
    docRepo: createDocRepoClient({ authedAxios, config }),
    sourceHttp: createProducerSource({ authedAxios, config, logger }),
    extractors: createDocumentExtractors(),
    converters: { convertXlsx, convertCsv, slugify },
    ingest: require('./ingest-service'),
    topicLinkAuthoring: require('./topic-link-authoring-service'),
    crawlConversion,
    claims: { claimContent, releaseContent },
    // lazy thunk — the legacy loaded gray-matter on the first frontmatter-bearing .md
    safeMatter: (...a) => require('../src/adapters/frontmatter/safe-frontmatter').safeMatter(...a),
    logger,
    withSpan,
    config,
    getDb,
    maxSegmentsPerFile: MAX_PARTS,
    maxFiles: MAX_FILES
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
