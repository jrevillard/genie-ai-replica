'use strict';

// The COMPOSITION BARREL (dissolution wave D1, #2711) — the access
// surface's per-process composition. It requires the SURVIVING SHIMS (the
// composed singletons the proxies guarantee) and composes fresh ONLY what
// has no other consumer (the holders cache — composed LAZILY, a memoized
// build on first access, the same shape every shim at services/ carries: a
// composition would run assertPort before a consumer's jest.mock lands). This
// is the seam the later
// dissolution batches flow through: each batch flips this file's internals
// from shim-requires to fresh domain compositions as the wires around it
// dissolve, without touching the controllers again.
//
// SINGLE-INSTANCE RULE: producer's content-claim registry is module-private
// to its shim (#1744) and keycloak's token cache is per-instance — both are
// consumed through the shim objects here, NEVER re-composed.

const { logger } = require('../../shared-lib/logger');
const keycloakAccess = require('../../services/keycloak-access-service');
const scopeAuthz = require('../../services/scope-authz-service');
const aclGate = require('../../services/access-control-service');
const auditService = require('../../services/audit-service');
const producerService = require('../../services/producer-service');
const { createAccessHolders } = require('../domain/access/holders');

let _holders = null;
function buildHolders() {
  if (_holders) return _holders;
  _holders = createAccessHolders({
    directory: {
      usersWithAttribute: keycloakAccess.usersWithAttribute,
      roleMembers: keycloakAccess.roleMembers
    },
    logger
  });
  return _holders;
}

// The shim doctrine (L-slices): lazy Proxy, thenable-guard, bound methods.
const holdersService = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined;
      const svc = buildHolders();
      const v = svc[prop];
      return typeof v === 'function' ? v.bind(svc) : v;
    },
    ownKeys() {
      return Reflect.ownKeys(buildHolders());
    },
    getOwnPropertyDescriptor(_t, prop) {
      return Reflect.getOwnPropertyDescriptor(buildHolders(), prop);
    }
  }
);

function createAccessController() {
  return require('./http/controllers/access-controller')({
    keycloakAccess,
    holdersService,
    scopeAuthz,
    aclGate,
    auditService,
    producerService,
    logger
  });
}

module.exports = { createAccessController, holdersService };
