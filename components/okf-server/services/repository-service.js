'use strict';

// services/repository-service.js — the INTERIM wiring shim (MR 2 of the
// hexagonal carry-over, #2711). Pure wiring: it constructs the hexagonal
// service (src/domain/repository over the arangodb repository-store adapter)
// and forwards member access. ZERO business logic and zero AQL live here —
// the implementation is ONE (under src/); this module exists so the product
// callers and the suites keep their require path until each own slice
// migrates it (the path churn lands per-service, not in this slice).
//
// The construction is LAZY (first member access): the legacy siblings carry
// documented load cycles (concept-meta → ingest → repository; frontmatter;
// graph-lifecycle — the original file dodged them with lazy requires), and
// resolving the deps graph at MODULE LOAD would reintroduce them.
<<<<<<< HEAD
=======
//
// ensureTreeIndex is injected from concept-meta-service (the catalogue
// marker's index guarantee — an adapter cannot reach a legacy sibling, C3).
>>>>>>> origin/main

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createRepositoryService } = require('../src/domain/repository/service');
  const { createRepositoryStore } = require('../src/adapters/arangodb/repository-store');
  const { logger } = require('../shared-lib/logger');
  const { withSpan } = require('../shared-lib/tracing');
  const { getMeter } = require('../shared-lib/metrics');
  const auditService = require('./audit-service');
  const conformanceService = require('./conformance-service');
  const piiService = require('./pii-service');
  const { retractRepoGraph } = require('./graph-retract-service');
  const backingFileService = require('./backing-file-service');
  const graphLifecycleService = require('./graph-lifecycle-service');
<<<<<<< HEAD
  const availabilityService = require('./ragas-availability-service');
  const conceptMetaService = require('./concept-meta-service');
  const frontmatterService = require('./frontmatter-service');
  const { intentName } = require('./slug');
  const { v4: uuidv4 } = require('uuid');
  const nodeCrypto = require('node:crypto');
  _svc = createRepositoryService({
    store: createRepositoryStore(),
=======
  const availabilityService = require('../src/domain/ragas/availability-service');
  const conceptMetaService = require('./concept-meta-service');
  const frontmatterService = require('./frontmatter-service');
  const { intentName } = require('../src/domain/repository/slug');
  const { v4: uuidv4 } = require('uuid');
  const nodeCrypto = require('node:crypto');
  _svc = createRepositoryService({
    deleteGraceHours: process.env.OKF_DELETE_GRACE_HOURS,
    store: createRepositoryStore({
      ensureTreeIndex: (db, collection, fields) => conceptMetaService.ensureTreeIndex(db, collection, fields)
    }),
>>>>>>> origin/main
    logger,
    withSpan,
    meter: getMeter(),
    audit: auditService,
    conformance: conformanceService,
    pii: piiService,
    graphRetract: { retractRepoGraph },
    backingFiles: backingFileService,
    graphLifecycle: graphLifecycleService,
    availability: availabilityService,
    conceptMeta: conceptMetaService,
    frontmatter: frontmatterService,
    intentName,
    uuidv4,
<<<<<<< HEAD
    mintId: () => nodeCrypto.randomUUID(),
    // The delete grace window is the env's knob, parsed by the domain
    // (#2901: the env read lives at the wiring, not in domain/). The GETTER
    // keeps the read lazy: a value staged after this build still applies
    // (the service-token env convention).
    deleteGraceHours: () => process.env.OKF_DELETE_GRACE_HOURS,
    // The read-path self-heal (#2554) is the conversion service's own rule;
    // the require stays LAZY (the conversion service imports the ingestion
    // service, which imports this one - a load-time cycle).
    healStrandedConversions: () => require('./crawl-conversion-service').healStrandedConversions(),
    // The lease vocabulary stays the shared lib's (#2625); the domain receives
    // the one field it strips.
    stripLease: require('../lib/run-lease').stripLease,
    conversionLeaseField: require('../lib/run-lease').LEASE_FIELD.CONVERSION
=======
    mintId: () => nodeCrypto.randomUUID()
>>>>>>> origin/main
  });
  return _svc;
}

// The static exports (the pure vocabulary the callers and suites destructure
// or instanceof against) come from the model — a Proxy get for them routes
// here without constructing the service.
const model = require('../src/domain/repository/model');
const STATICS = new Set(['RepoError', 'LIFECYCLE_STATES', 'headTuningLedgerTsv']);

// The member inventory, stated statically: jest's automock (and any Object.keys
// caller) enumerates the module's OWN KEYS — a Proxy without ownKeys exposes
// none, and an automock over an empty shape hands back undefined members
// (repos-routes.test.js's repoService.list.mockResolvedValue class). The list
// is the service's public surface; a member added there lands in this list in
// the same diff.
const MEMBERS = [
  'catalogueVersion',
  'create',
  'cloneRepository',
  'list',
  'getById',
  'update',
  'remove',
  'frontmatterHistory',
  'revertFrontmatter',
  'headTuningLedger',
  'headTuningLedgerSince',
<<<<<<< HEAD
  // #2554 - the read-path self-heal: the list route calls it BEFORE the
  // catalogue's marker is computed.
  'healStrandedConversions',
=======
>>>>>>> origin/main
  'LIFECYCLE_STATES',
  'RepoError',
  'headTuningLedgerTsv'
];

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // thenable-guard: never await the shim itself
      if (STATICS.has(prop)) return model[prop];
      const svc = build();
      const v = svc[prop];
      return typeof v === 'function' ? v.bind(svc) : v;
    },
    ownKeys() {
      return [...MEMBERS];
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (MEMBERS.includes(prop)) return { configurable: true, enumerable: true };
      return undefined;
    }
  }
);
