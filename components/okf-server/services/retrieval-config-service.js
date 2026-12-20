'use strict';

// services/retrieval-config-service.js — the INTERIM wiring shim (MR 4e of
// the hexagonal carry-over, #2711). Pure wiring: it constructs the
// hexagonal service (src/domain/retrieval-config over the arangodb
// retrieval-config-store adapter) and forwards member access. ZERO policy
// and zero AQL live here. The authz facet and the ACL filter arrive as the
// sibling shims; the validator module, the graph-name facility, the env
// boot defaults and the luxon clock come from their owners (the MR4b
// lesson: inject the owner's export, never a sibling's re-export).

const { DateTime } = require('luxon');
const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const config = require('../src/host/config');
const { workingGraphName } = require('../src/host/composition').graphLifecycleService;
const { deriveReadAuthz, baseWithinMode } = require('../src/host/composition').scopeAuthz;
const { filterServingByAcl } = require('../src/host/composition').aclGate;
const validatorModule = require('../src/host/http/validators/retrieval-config-validator');

const { createRetrievalConfig } = require('../src/domain/retrieval-config/service');
const STATICS = new Set();

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createRetrievalConfigStore } = require('../src/adapters/arangodb/retrieval-config-store');
  _svc = createRetrievalConfig({
    store: createRetrievalConfigStore({ getDb: () => dbService.getConnection('default') }),
    authz: { deriveReadAuthz, baseWithinMode },
    filterServingByAcl,
    audit: require('../src/host/composition').auditService,
    validator: validatorModule,
    workingGraphName,
    retrievalEnv: config.retrieval,
    logger,
    withSpan,
    nowIso: () => DateTime.now().toUTC().toISO()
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
      // build() may carry re-bound statics — dedupe (the MR4b HIGH-2 lesson).
      return [...new Set([...Reflect.ownKeys(build()), ...STATICS])];
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (STATICS.has(prop)) return { enumerable: true, configurable: true, get: () => build()[prop] };
      return Reflect.getOwnPropertyDescriptor(build(), prop);
    }
  }
);
