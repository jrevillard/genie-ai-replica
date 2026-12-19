'use strict';

// services/graph-retract-service.js — the INTERIM wiring shim (MR 4c of the
// hexagonal carry-over, #2711). Pure wiring: it constructs the hexagonal
// service (src/domain/graph-retract over the arangodb graph-retract-store
// adapter) and forwards member access. ZERO policy and zero AQL live here.
// The audit sink arrives as the sibling shim; the graph-name facility and
// the slug grammar come from their owners (the MR4b lesson: inject the
// owner's export, never a sibling's re-export).

const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const { workingGraphName } = require('./graph-lifecycle-service');
<<<<<<< HEAD
const { slugFor } = require('./slug');
=======
const { slugFor } = require('../src/domain/repository/slug');
>>>>>>> origin/main

const { createGraphRetract } = require('../src/domain/graph-retract/service');
const STATICS = new Set();

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createGraphRetractStore } = require('../src/adapters/arangodb/graph-retract-store');
  _svc = createGraphRetract({
    store: createGraphRetractStore({ getDb: () => dbService.getConnection('default') }),
    audit: require('./audit-service'),
    logger,
    withSpan,
    workingGraphName,
    slugFor
  });
  return _svc;
}

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // thenable-guard: never await the shim itself
      if (STATICS.has(prop)) return build()[prop];
      // NO bind: the factory members are this-free closures, and a bound
      // wrapper around a jest.spyOn mock loses mock identity (MR4c).
      return build()[prop];
    },
    ownKeys() {
      // build() may carry re-bound statics — dedupe (the MR4b HIGH-2 lesson).
      return [...new Set([...Reflect.ownKeys(build()), ...STATICS])];
    },
    set(_t, prop, value) {
      // write through: jest.spyOn must install on the BUILT service so
      // consumers actually see the mock (the MR4c review lesson).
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
    getOwnPropertyDescriptor(_t, prop) {
      if (STATICS.has(prop)) return { enumerable: true, configurable: true, get: () => build()[prop] };
      return Reflect.getOwnPropertyDescriptor(build(), prop);
    }
  }
);
