'use strict';

// services/evaluation-context-service.js — the INTERIM wiring shim (MR 4k
// of the hexagonal carry-over, #2711). ZERO policy and zero AQL live
// here: the resolution, the freezing, the carrier narrowing and the
// binding all live in the domain; every store effect crosses the
// evaluation-context-store port (built here and injected). The authority
// (resolveGraphSet), the authz helpers, Keycloak access, audit, runPool,
// logger and tracing are injected; sha256Hex + mintId are this shim's
// node:crypto tools. ONE identity: EvalContextError lives in the domain
// module and the shim re-exports the SAME object.

const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const { resolveGraphSet } = require('./authz-resolver-service');
const scopeAuthz = require('./scope-authz-service');
const { callerMayTraverseRepo } = require('./access-control-service');
const { servingRepos } = require('./retrieval-config-service');
const keycloakAccess = require('./keycloak-access-service');
const { writeAudit } = require('./audit-service');
const { runPool } = require('../src/domain/run-pool');
const nodeCrypto = require('crypto');
// ONE identity: the class lives in the domain module; the shim re-exports
// the SAME object.
const { createEvaluationContextService, EvalContextError } = require('../src/domain/evaluation-context/service');

const COLLECTION = 'okf_evaluation_contexts';

const STATICS = new Set(['COLLECTION', 'EvalContextError']);

// One MUTABLE store backing every static — jest.spyOn installs through
// the write-through set/defineProperty traps (the MR4c semantics,
// extended to statics).
function resolveStatic(prop) {
  return STATIC_VALUES[prop];
}
const STATIC_VALUES = {
  COLLECTION,
  EvalContextError
};

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createEvaluationContextStore } = require('../src/adapters/arangodb/evaluation-context-store');
  _svc = createEvaluationContextService({
    store: createEvaluationContextStore({ getDb: () => dbService.getConnection('default') }),
    resolveGraphSet,
    deriveReadAuthz: scopeAuthz.deriveReadAuthz,
    baseWithinMode: scopeAuthz.baseWithinMode,
    parseOkfScope: scopeAuthz.parseOkfScope,
    callerMayTraverseRepo,
    servingRepos,
    keycloakAccess,
    writeAudit,
    logger,
    withSpan,
    runPool,
    sha256Hex: (s) => nodeCrypto.createHash('sha256').update(s).digest('hex').slice(0, 32),
    mintId: () => nodeCrypto.randomUUID()
  });
  return _svc;
}

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // thenable-guard: never await the shim itself
      if (STATICS.has(prop)) return resolveStatic(prop);
      return build()[prop]; // NO bind: this-free closures; a bound wrapper loses jest-mock identity (MR4c)
    },
    set(_t, prop, value) {
      // write through: jest.spyOn and bare automocks must install so consumers
      // see the mock (the MR4c lesson) — statics write into the mutable store.
      if (STATICS.has(prop)) {
        STATIC_VALUES[prop] = value;
        return true;
      }
      build()[prop] = value;
      return true;
    },
    defineProperty(_t, prop, desc) {
      if (STATICS.has(prop)) {
        Object.defineProperty(STATIC_VALUES, prop, desc);
        return true;
      }
      Object.defineProperty(build(), prop, desc);
      return true;
    },
    deleteProperty(_t, prop) {
      if (STATICS.has(prop)) {
        delete STATIC_VALUES[prop];
        return true;
      }
      delete build()[prop];
      return true;
    },
    ownKeys() {
      // build() already carries the re-bound statics — dedupe (MR4b HIGH-2).
      return [...new Set([...Reflect.ownKeys(build()), ...STATICS])];
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (STATICS.has(prop)) {
        // A VALUE descriptor (not a synthetic getter): jest.spyOn redefines it
        // through the defineProperty trap and returns a working mock.
        return {
          enumerable: true,
          configurable: true,
          writable: true,
          value: resolveStatic(prop)
        };
      }
      return Reflect.getOwnPropertyDescriptor(build(), prop);
    }
  }
);
