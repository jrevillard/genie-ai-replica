'use strict';

// services/concept-dedup-service.js — the INTERIM wiring shim (MR 4d of the
// hexagonal carry-over, #2711). Pure wiring: it constructs the hexagonal
// service (src/domain/concept-dedup over the arangodb concept-dedup-store
// adapter) and forwards member access. ZERO policy and zero AQL live here.
// The audit sink arrives as the sibling shim; the near-duplicate finder, the
// single-concept cascade and the job-registry factory come from their owners
// (the MR4b lesson: inject the owner's export, never a sibling's re-export).
// The sha256 hasher is THIS shim's job (node:crypto may not enter src/).

const nodeCrypto = require('node:crypto');
const { findNearDuplicateGroupsDetailed, listEligibleIds, gradeLoad } = require('./validation-service');
const { ELIGIBLE_ROW } = require('./concept-meta-service');
const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const { createJobRegistry } = require('./job-registry');

const { createConceptDedup } = require('../src/domain/concept-dedup/service');
const STATICS = new Set();

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createConceptDedupStore } = require('../src/adapters/arangodb/concept-dedup-store');
  _svc = createConceptDedup({
    store: createConceptDedupStore({
      getDb: () => dbService.getConnection('default'),
      eligibleRow: ELIGIBLE_ROW
    }),
    // The shared doc-backed registry (the okf tier runs 2 replicas): a poll
    // lands on any replica and must read the job's mirrored state.
    jobs: createJobRegistry({ prefix: 'dd', db: () => dbService.getConnection('default') }),
    nearDupFinder: findNearDuplicateGroupsDetailed,
    listEligibleIds,
    gradeLoad,
    eligibleRow: ELIGIBLE_ROW,
    deleteConcept: (...args) => require('./ingest-service').deleteConcept(...args),
    audit: require('./audit-service'),
    logger,
    withSpan,
    sha256Hex: (s) => nodeCrypto.createHash('sha256').update(s).digest('hex')
  });
  return _svc;
}

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // thenable-guard: never await the shim itself
      if (STATICS.has(prop)) return build()[prop];
      return build()[prop]; // NO bind: this-free closures; a bound wrapper loses jest-mock identity (MR4c)
    },
    set(_t, prop, value) {
      // write through: jest.spyOn AND the bare automock (repos-routes.test.js)
      // must install on the BUILT service so consumers see the mock (MR4c).
      build()[prop] = value;
      return true;
    },
    defineProperty(_t, prop, desc) {
      Object.defineProperty(build(), prop, desc);
      return true;
    },
    deleteProperty(_t, prop) {
      delete build()[prop];
      return true;
    },
    ownKeys() {
      // build() may carry re-bound statics — dedupe (the MR4b HIGH-2 lesson).
      return [...new Set([...Reflect.ownKeys(build()), ...STATICS])];
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (STATICS.has(prop)) return { enumerable: true, configurable: true, get: () => build()[prop] };
      return Reflect.getOwnPropertyDescriptor(build(), prop);
    }
  }
);
