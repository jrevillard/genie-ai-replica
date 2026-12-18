'use strict';

// Lazy Proxy shim at the LEGACY path (giant wave L19, #2711) — the
// ragas benchmark's DOMAIN factory lives in src/domain/ragas/suite.js
// (which carries the legacy module header as a digest + origin citation).
// The pre-move module's function docblocks travel with the functions.
//
// Doctrine (28 prior slices): lazy then-guard, write-through MUTABLE
// STATIC_VALUES, ownKeys dedupe, gOPD VALUE descriptors, NO bind in the
// get trap — and ONE composed instance per process (the in-flight Maps,
// the cancel sets and the AsyncJobGate are closure state; two instances
// would serialize nothing). The world injects at first touch. The db
// driver binds at BUILD time (the legacy module-load moment) — a deferred
// require would resolve a POST-resetModules module in suites that reset
// the registry mid-file. The env injects as a LIVE VIEW; the clocks are
// live thunks.

const STATIC_VALUES = {};
let cached = null;
function build() {
  if (cached) return cached;
  const dbs = require('../shared-lib/db-connection-service');
  const { logger } = require('../shared-lib/logger');
  const { withSpan } = require('../shared-lib/tracing');
  const nodeCrypto = require('node:crypto');
  const arangoErrors = require('./arango-errors');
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
  const svc = require('../src/domain/ragas/suite').createRagasSuite({
    getDb: (
      (d) => async () =>
        d.getConnection()
    )(dbs),
    logger,
    withSpan,
    isArangoNotFound: arangoErrors.isArangoNotFound,
    createHash: nodeCrypto.createHash,
    frontmatterService: require('./frontmatter-service'),
    modelCache: require('./vllm-model-cache'),
    repositoryService: require('./repository-service'),
    headTestService: require('./head-test-service'),
    pairingService: require('./evaluation-pairing-service'),
    modelConfigService: require('./model-config-service'),
    ragasAttributionService: require('./ragas-attribution-service'),
    rerankTexts: require('./rerank-client').rerankTexts,
    getServiceToken: require('./service-token').getServiceToken,
    sidecar: require('../src/adapters/http/ragas-sidecar-client').sidecar,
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
