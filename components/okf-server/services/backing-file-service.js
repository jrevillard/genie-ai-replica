'use strict';

// services/backing-file-service.js — the INTERIM wiring shim (MR 4g of the
// hexagonal carry-over, #2711). Pure wiring: it constructs the hexagonal
// service (src/domain/backing-file over the arangodb backing-file-store
// adapter) and forwards member access. ZERO policy and zero AQL live here.
// The doc-repo HTTP client (authedAxios via the service-token hexagon shim)
// and the config URL arrive by injection; logger and tracing are THIS shim's
// job (shared-lib may not enter src/).

const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const { authedAxios } = require('./service-token');
<<<<<<< HEAD
const config = require('../config');
=======
const config = require('../src/host/config');
>>>>>>> origin/main

const STATICS = new Set(); // every export is a closure member of the factory

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createBackingFileStore } = require('../src/adapters/arangodb/backing-file-store');
  const { createBackingFileService } = require('../src/domain/backing-file/service');
  _svc = createBackingFileService({
    store: createBackingFileStore({ getDb: () => dbService.getConnection('default') }),
    logger,
    withSpan,
    authedAxios,
    config
  });
  return _svc;
}

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // thenable-guard: never await the shim itself
      if (STATICS.has(prop)) return undefined; // no pure statics on this surface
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
      if (STATICS.has(prop)) return { enumerable: true, configurable: true, get: () => undefined };
      return Reflect.getOwnPropertyDescriptor(build(), prop);
    }
  }
);
