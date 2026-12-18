'use strict';

// Lazy Proxy shim at the LEGACY path (giant wave L17, #2711) — the
// head-test lab's DOMAIN factory lives in src/domain/head-test/service.js
// (which carries the module header verbatim). The pre-move module's
// prose travels with the functions it documents.
//
// Doctrine (26 prior slices): lazy then-guard, write-through MUTABLE
// STATIC_VALUES (nothing static here — the export list is all functions
// plus the _internals bag, but the write-through set trap stays: it is
// what makes jest.spyOn work through the proxy), ownKeys dedupe, gOPD
// VALUE descriptors, NO bind in the get trap — and ONE composed instance
// per process. The world injects at first touch: the DB connection
// (per-call thunk), the logger, withSpan, the frontmatter shim module,
// the repository shim module, the head arithmetic primitives, the knob
// loader, the env-int parsers, and a LIVE VIEW over process.env (suites
// may replace it wholesale — the env-derived bars compose at first touch,
// which is the legacy module-load moment).

const STATIC_VALUES = {};
let cached = null;
function build() {
  if (cached) return cached;
  const { logger } = require('../shared-lib/logger');
  const { withSpan } = require('../shared-lib/tracing');
  const routeKnobs = require('./route-knobs').routeKnobs;
  const floatEnv = require('./route-knobs').floatEnv;
  const intEnv = require('./route-knobs').intEnv;
  const { averageVectors, combinePerFieldVectors } = require('./frontmatter-service');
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
  const svc = require('../src/domain/head-test/service').createHeadTest({
    // dbService binds at BUILD time (the legacy module-load moment) — a
    // deferred require here resolves a POST-resetModules module in suites
    // that reset the registry mid-file, splitting the db mock identity.
    getDb: (
      (dbs) => async () =>
        dbs.getConnection()
    )(require('../shared-lib/db-connection-service')),
    logger,
    withSpan,
    frontmatterService: require('./frontmatter-service'),
    repositoryService: require('./repository-service'),
    averageVectors,
    combinePerFieldVectors,
    routeKnobs,
    floatEnv,
    intEnv,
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
        return {
          value: STATIC_VALUES[prop],
          writable: true,
          enumerable: true,
          configurable: true
        };
      }
      if (cached && prop in cached.svc) {
        return {
          value: cached.svc[prop],
          writable: true,
          enumerable: true,
          configurable: true
        };
      }
      return undefined;
    }
  }
);
