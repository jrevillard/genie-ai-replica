'use strict';

// services/edge-service.js — the INTERIM wiring shim (MR 4f of the hexagonal
// carry-over, #2711). Pure wiring: it constructs the hexagonal service
// (src/domain/edge over the arangodb edge-store adapter) and forwards member
// access. ZERO policy and zero AQL live here. The audit sink arrives as the
// sibling shim; the graph-name facility comes from its owner; the sha256
// hasher, the luxon clock and the metrics counter are THIS shim's job
// (node:crypto, luxon and shared-lib/metrics may not enter src/).

const { createHash } = require('node:crypto');
const { DateTime } = require('luxon');
const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const { getMeter } = require('../shared-lib/metrics');
const { workingGraphName } = require('../src/host/composition').graphLifecycleService;

const { createEdge, normalizeConceptId } = require('../src/domain/edge/service');
const STATICS = new Set(['normalizeConceptId']);

// The legacy module-scope counter — one per process.
const meter = getMeter();
const edgesCounter = meter.createCounter('okf_edges_written_total', {
  description: 'OKF concept->concept edges written'
});
function recordEdges(n) {
  try {
    edgesCounter.add(n || 0, {});
  } catch {
    /* meter no-op when observability off */
  }
}

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createEdgeStore } = require('../src/adapters/arangodb/edge-store');
  _svc = createEdge({
    store: createEdgeStore({ getDb: () => dbService.getConnection('default') }),
    logger,
    withSpan,
    audit: require('../src/host/composition').auditService,
    workingGraphName,
    recordEdges,
    nowIso: () => DateTime.now().toUTC().toISO(),
    hash24: (v) => createHash('sha256').update(String(v)).digest('hex').slice(0, 24)
  });
  return _svc;
}

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // thenable-guard: never await the shim itself
      if (STATICS.has(prop)) return normalizeConceptId; // pure — routed without build
      if (prop === 'graphNameForRepo') {
        // LEGACY SIGNATURE (db, repo_id): concept-meta-service:647 still calls
        // it with the db handle first (its own slice lands later). The hexagon
        // owns the connection through the store — the first arg is ignored.
        return (db, repo_id) => build().graphNameForRepo(repo_id);
      }
      return build()[prop]; // NO bind: this-free closures; a bound wrapper loses jest-mock identity (MR4c)
    },
    set(_t, prop, value) {
      // write through: jest.spyOn and bare automocks must install on the
      // BUILT service so consumers see the mock (the MR4c lesson).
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
      // build() already carries the re-bound statics — dedupe (MR4b HIGH-2).
      return [...new Set([...Reflect.ownKeys(build()), ...STATICS])];
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (STATICS.has(prop)) return { enumerable: true, configurable: true, get: () => normalizeConceptId };
      return Reflect.getOwnPropertyDescriptor(build(), prop);
    }
  }
);
