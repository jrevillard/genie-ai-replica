'use strict';

// Lazy Proxy shim at the LEGACY path (giant wave L16, #2711) — the
// lifecycle state machine's DOMAIN factory lives in
// src/domain/lifecycle/service.js, which carries the full state-machine
// header verbatim. The pre-move module's one prose block beyond that
// header (the concept-document ceiling commentary) lives on at the gate
// it documents (service.js, the publish branch) and in
// services/concept-ceiling.js:7 — the require lines it introduced were
// wiring, not commentary.
//
// Doctrine (26 prior slices): lazy then-guard, write-through MUTABLE
// STATIC_VALUES (the state machine table, the action list and the error
// class ride here from the domain module — a spyOn rewrite lands in the
// same object and wins every later read), ownKeys dedupe, gOPD VALUE
// descriptors, NO bind in the get trap — and ONE composed instance per
// process (the per-repo transition-gate Map is factory-closure state;
// two instances would serialize nothing). The world injects at first
// touch: the DB connection (per-call thunk), the logger, withSpan, the
// absence pair (the L13 shim view), both clocks (luxon required INSIDE
// build() — R1 keeps it out of the domain), the env-int policy, every
// sibling service shim, and the three LAZY call-time thunks preserved
// from the legacy lazy requires. The env injects as a LIVE VIEW over
// process.env (suites may replace it wholesale); the clock is a live thunk.

const domain = require('../src/domain/lifecycle/service');
const STATIC_VALUES = {
  TRANSITIONS: domain.TRANSITIONS,
  ACTIONS: domain.ACTIONS,
  LifecycleError: domain.LifecycleError
};
let cached = null;
function build() {
  if (cached) return cached;
  const { logger } = require('../shared-lib/logger');
  const { withSpan } = require('../shared-lib/tracing');
  const { DateTime } = require('luxon');
  const { parsePositiveInt } = require('../shared-lib/validation-utils');
  const arangoErrors = require('./arango-errors');
  const { createLifecycle } = require('../src/domain/lifecycle/service');
  const LIVE_ENV = new Proxy(
    {},
    {
      get(_, key) {
        return process.env[key];
      },
      has(_, key) {
        return key in process.env;
      }
    }
  );
  const svc = createLifecycle({
    getDb: async () => require('../shared-lib/db-connection-service').getConnection('default'),
    // The merged domain asserts the lifecycle-store port (the hexagonal
    // carry-over): the adapter builds the full member set the gate checks.
    store: require('../src/adapters/arangodb/lifecycle-store').createLifecycleStore({
      getDb: async () => require('../shared-lib/db-connection-service').getConnection('default')
    }),
    logger,
    withSpan,
    isArangoNotFound: arangoErrors.isArangoNotFound,
    isArangoLockTimeout: arangoErrors.isArangoLockTimeout,
    nowIso: () => DateTime.now().toUTC().toISO(),
    now: () => Date.now(),
    parsePositiveInt,
    auditService: require('./audit-service'),
    versionService: require('./version-service'),
    ackCurrency: require('../src/adapters/arangodb/pii-ack-currency'),
    bundleExportService: require('./bundle-export-service'),
    graphLifecycle: require('./graph-lifecycle-service'),
    graphRetract: require('./graph-retract-service'),
    backingFileService: require('./backing-file-service'),
    conceptMetaService: require('./concept-meta-service'),
    effectiveCeiling: require('./concept-ceiling').effectiveCeiling,
    crawlConversion: () => require('./crawl-conversion-service'),
    docRepoClient: () => require('./doc-repo-client'),
    frontmatter: () => require('./frontmatter-service'),
    env: LIVE_ENV
  });
  cached = { svc };
  return cached;
}

module.exports = new Proxy(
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
    set(target, prop, value) {
      // write-through: jest.spyOn / manual rewrites land in STATIC_VALUES so
      // later reads see them.
      build();
      STATIC_VALUES[prop] = value;
      return true;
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
