'use strict';

// services/graph-lifecycle-service.js — the INTERIM wiring shim (MR 4h of
// the hexagonal carry-over, #2711). Pure wiring: it constructs the hexagonal
// service (src/domain/graph-lifecycle over the arangodb graph-lifecycle-store
// adapter) and forwards member access. ZERO policy and zero AQL live here.
// The slug SSOT (services/slug.js, #1190) stays a legacy leaf: the shim
// derives the three pure NAME functions at module scope and injects them
// into the domain (the same functions double as the shim's STATICS, routed
// without build). The audit sink arrives as the sibling shim.

const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const dbService = require('../shared-lib/db-connection-service');
const { slugFor } = require('../src/domain/repository/slug');
// ONE class identity: the domain module owns GraphLifecycleError (the factory
// throws it); the shim re-exports the SAME object so instanceof holds across
// the shim boundary.
const { GraphLifecycleError } = require('../src/domain/graph-lifecycle/service');

// The versioned serving-graph name for a repo doc (`OKF_<slug>_v<N>`).
function versionedGraphName(repo) {
  return `OKF_${slugFor(repo && repo.name)}_v${(repo && repo.version) || 1}`;
}

/**
 * THE graph name for a repo's CURRENT content (David, 2026-08-31: "graphs are
 * created with the correct naming convention" — the working graph is BORN
 * `OKF_<slug>_v<N>`, never OKF_{repo_id}):
 *   serving / published content -> `v{version}`     (the live version)
 *   being edited (draft|register|review|approve|retracted) -> `v{version+1}`
 *   (the version the next publish will mint — monotonic, so deterministic).
 * Every graph-name consumer (dataprep payloads, meta rows, edge writer,
 * surgery) derives the name HERE — no site invents `OKF_${repo_id}` any more.
 */
function workingGraphName(repo) {
  const servingLike = !!(repo && (repo.ingested_at || repo.lifecycle_state === 'publish'));
  const n = servingLike ? (repo && repo.version) || 1 : ((repo && repo.version) || 0) + 1;
  return `OKF_${slugFor(repo && repo.name)}_v${n}`;
}

/**
 * The OPEN DRAFT name — always `v{version+1}` regardless of the repo's current
 * serving flags. demoteGraph must use this (not workingGraphName): at retract
 * time the repo doc still carries the serving state, but the rename TARGET is
 * the next draft. Deterministic because the version counter is monotonic —
 * the next publish mints exactly version+1.
 */
function draftGraphName(repo) {
  return `OKF_${slugFor(repo && repo.name)}_v${((repo && repo.version) || 0) + 1}`;
}

const STATICS = new Set(['versionedGraphName', 'workingGraphName', 'draftGraphName', 'GraphLifecycleError']);

// One resolver for BOTH the get and gOPD traps — a static added to one fork
// but missed in the other would diverge what shim.x returns from what the
// descriptor reports (the /simplify N1).
const NAME_STATICS = { versionedGraphName, workingGraphName, draftGraphName };
function resolveStatic(prop) {
  if (prop === 'GraphLifecycleError') return GraphLifecycleError;
  return NAME_STATICS[prop];
}

// The graphExists LEGACY-signature bridge, hoisted for a STABLE identity
// (a fresh wrapper per get made shim.graphExists !== shim.graphExists).
const graphExistsBridge = (db, name) => build().graphExists(name);

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createGraphLifecycleStore } = require('../src/adapters/arangodb/graph-lifecycle-store');
  const { createGraphLifecycleService } = require('../src/domain/graph-lifecycle/service');
  _svc = createGraphLifecycleService({
    store: createGraphLifecycleStore({ getDb: () => dbService.getConnection('default') }),
    logger,
    withSpan,
    audit: require('../src/host/composition').auditService,
    versionedGraphName,
    workingGraphName,
    draftGraphName
  });
  return _svc;
}

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // thenable-guard: never await the shim itself
      if (prop === 'graphExists') {
        // LEGACY SIGNATURE (db, name): workers/ingestWorker.js:963 still calls
        // it with the db handle first. The hexagon owns the connection through
        // the store — the first arg is ignored.
        return graphExistsBridge;
      }
      if (STATICS.has(prop)) return resolveStatic(prop);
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
      if (STATICS.has(prop)) {
        const v = resolveStatic(prop);
        return { enumerable: true, configurable: true, get: () => v };
      }
      return Reflect.getOwnPropertyDescriptor(build(), prop);
    }
  }
);
