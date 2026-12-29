'use strict';

// Lazy Proxy shim at the LEGACY path (MR 4conf, #2711) — the 17th slice of
// the hexagonal carry-over. Doctrine (16 prior slices): lazy then-guard,
// write-through MUTABLE STATIC_VALUES, ownKeys dedupe, gOPD VALUE
// descriptors, NO bind in the get trap.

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
  const { createConformanceStore } = require('../src/adapters/arangodb/conformance-store');
  const domain = require('../src/domain/conformance/service');

  const meter = getMeter();
  const opsCounter = meter.createCounter('okf_conformance_operations_total', {
    description: 'OKF conformance validation + metrics operations'
  });
  const recordOp = (operation, status) => {
    try {
      opsCounter.add(1, { operation, status });
    } catch {
      /* no-op when observability off */
    }
  };

  const store = createConformanceStore({ getDb: () => dbService.getConnection('default'), aql });
  const svc = domain.createConformanceService({
    store,
    conceptMeta: () => require('./concept-meta-service'),
    statusValues: require('../src/domain/repository/okf-vocabulary').STATUS_VALUES,
    utcToday: () => require('luxon').DateTime.now().toUTC().toISODate(),
    recordOp,
    withSpan,
    logger
  });
  Object.assign(STATIC_VALUES, {
    HARD_ERROR_CODES: domain.HARD_ERROR_CODES,
    isTypelessOnlyHardError: domain.isTypelessOnlyHardError,
    validateConcept: promote('validateConcept'),
    persistConformanceIssues: promote('persistConformanceIssues'),
    getRepoMetrics: promote('getRepoMetrics'),
    getDebtByRepos: promote('getDebtByRepos')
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
