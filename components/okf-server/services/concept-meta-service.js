'use strict';

// services/concept-meta-service.js — the INTERIM wiring shim (MR 4o of the
// hexagonal carry-over, #2711). ZERO policy and zero AQL live here: the
// upsert family, the drain requeue/stamp seams, the editor reads, the
// manifest/discovery family, the RFC 7386 patch family and the
// autocorrect pass all live in the domain; every storage effect crosses
// the concept-meta-store port; node:crypto and luxon arrive as injected
// deps (R1); the sibling services (edge-service naming, ingest-service
// label authority, conformance validation, the adaptive chat client) ride
// LAZY thunks (jest.mock of the legacy paths keeps binding; three of them
// require THIS module — the dependency stays one-way); the vocabulary,
// the parser, the safe-frontmatter stringify, modelCache, the config,
// the meter and the logger are this shim wiring.

const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const { getMeter } = require('../shared-lib/metrics');
const { createHash } = require('node:crypto');
const { DateTime } = require('luxon');
const { aql } = require('arangojs');
const config = require('../src/host/config');
const modelCache = require('./vllm-model-cache');
const parserService = require('./parser-service');
const stringify = (...a) => require('../src/adapters/frontmatter/safe-frontmatter').stringify(...a);
const { isArangoUniqueViolation, isArangoNotFound } = require('./arango-errors');
const LIFECYCLE_STATUSES = require('../src/domain/repository/okf-vocabulary').STATUS_VALUES;
const { ALL_TYPES, CONTENT_TYPES, STATUS_VALUES } = require('../src/domain/repository/okf-vocabulary');

// ONE identity: the pure vocabulary lives in the domain module; the shim
// re-exports the SAME objects.
const {
  createConceptMetaService,
  DRAIN_CLAIM_RESET,
  contentChangedSince,
  dedupeLinksForStorage,
  buildSummaryPrompt,
  mergeFrontmatter,
  deriveTitleFromBody
} = require('../src/domain/concept-meta/service');
// THE eligible-row predicate (#2698) lives in the host's leaf module so the
// pager can import it as a leaf; this module is its public owner and
// re-exports it for the services that still reach it here.
const { ELIGIBLE_ROW } = require('../src/host/http/lib/eligible-row');

// meter + recordOp (the legacy wiring, carried)
const meter = getMeter();
const opsCounter = meter.createCounter('okf_concepts_meta_operations_total', {
  description: 'OKF concepts-meta UPSERT operations (create/update)'
});
function recordOp(operation, status) {
  try {
    opsCounter.add(1, { operation, status });
  } catch {
    /* meter no-op when observability off */
  }
}

const STATICS = new Set([
  'DRAIN_CLAIM_RESET',
  'contentChangedSince',
  'dedupeLinksForStorage',
  'buildSummaryPrompt',
  'mergeFrontmatter',
  'deriveTitleFromBody',
  'ELIGIBLE_ROW'
]);

// One MUTABLE store backing every static — jest.spyOn installs through
// the write-through set/defineProperty traps (the MR4c semantics).
function resolveStatic(prop) {
  return STATIC_VALUES[prop];
}
const STATIC_VALUES = {
  DRAIN_CLAIM_RESET,
  contentChangedSince,
  dedupeLinksForStorage,
  buildSummaryPrompt,
  mergeFrontmatter,
  deriveTitleFromBody,
  ELIGIBLE_ROW
};

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createConceptMetaStore } = require('../src/adapters/arangodb/concept-meta-store');
  _svc = createConceptMetaService({
    store: createConceptMetaStore({ getDb: () => dbService.getConnection('default'), aql }),
    createHash,
    DateTime,
    withSpan,
    logger,
    modelCache,
    parserService,
    stringify,
    config,
    LIFECYCLE_STATUSES,
    ALL_TYPES,
    CONTENT_TYPES,
    STATUS_VALUES,
    isArangoUniqueViolation,
    isArangoNotFound,
    recordOp,
    graphNameForRepo: (repoId) =>
      dbService.getConnection('default').then((db) => require('./edge-service').graphNameForRepo(db, repoId)),
    composeIngestLabels: (repoDoc, labels) => require('./ingest-service').composeIngestLabels(repoDoc, labels),
    validateConcept: (parsed) => require('./conformance-service').validateConcept(parsed),
    adaptiveChatCompletion: (arg) => require('./adaptive-llm-call').adaptiveChatCompletion(arg),
    openAiChatUrl: (host) => require('../src/domain/model-config/llm-url').openAiChatUrl(host)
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
