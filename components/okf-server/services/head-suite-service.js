'use strict';

// Lazy Proxy shim at the LEGACY path (giant wave L18, #2711) — the
// head-suite lab's DOMAIN factory lives in src/domain/head-suite/service.js
// (which carries the module header verbatim). The pre-move module's prose
// travels with the functions it documents.
//
// Doctrine (27 prior slices): lazy then-guard, write-through MUTABLE
// STATIC_VALUES, ownKeys dedupe, gOPD VALUE descriptors, NO bind in the
// get trap — and ONE composed instance per process (the four in-flight
// Maps and the AsyncJobGate are closure state; two instances would
// serialize nothing). The world injects at first touch. The db driver
// binds at BUILD time (the legacy module-load moment) — a deferred
// require would resolve a POST-resetModules module in suites that reset
// the registry mid-file. The env injects as a LIVE VIEW; the clocks are
// live thunks; the lease stamp composes here (os + pid — R1 keeps both
// out of the domain).

const STATIC_VALUES = {};
let cached = null;
function build() {
  if (cached) return cached;
  const dbs = require('../shared-lib/db-connection-service');
  const { logger } = require('../shared-lib/logger');
  const { withSpan } = require('../shared-lib/tracing');
  const os = require('os');
  const nodeCrypto = require('node:crypto');
  const arangoErrors = require('./arango-errors');
  const { routeKnobs, routeParity, intEnv } = require('./route-knobs');
  const { norm } = require('./ragas-attribution-service');
  const headFailureClasses = require('./head-failure-classes');
  const { rerankTexts } = require('./rerank-client');
  const { sidecar } = require('../src/adapters/http/ragas-sidecar-client');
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
  const svc = require('../src/domain/head-suite/service').createHeadSuite({
    getDb: (
      (d) => async () =>
        d.getConnection()
    )(dbs),
    logger,
    withSpan,
    isArangoNotFound: arangoErrors.isArangoNotFound,
    normText: norm,
    frontmatterService: require('./frontmatter-service'),
    modelCache: require('./vllm-model-cache'),
    repositoryService: require('./repository-service'),
    headTestService: require('./head-test-service'),
    pairingService: require('./evaluation-pairing-service'),
    evaluationContextService: require('./evaluation-context-service'),
    rerankTexts,
    sidecar,
    headFailureClasses,
    nodeCrypto,
    routeKnobs,
    routeParity,
    intEnv,
    leaseInstance: os.hostname() + ':' + process.pid,
    nowMs: () => Date.now(),
    nowIso: () => new Date().toISOString(),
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
