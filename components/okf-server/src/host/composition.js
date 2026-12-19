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
// dissolve, without touching the controllers again. D2 (the ceiling surface)
// is the first batch that composed with NO new services edge of its own: the
// mirror, the window and the ceiling all build from their domain factories.
//
// SINGLE-INSTANCE RULE: producer's content-claim registry is module-private
// to its shim (#1744) and keycloak's token cache is per-instance — both are
// consumed through the shim objects here, NEVER re-composed.

const { logger } = require('../../shared-lib/logger');
const { createAccessHolders } = require('../domain/access/holders');
const { parsePositiveInt } = require('../../shared-lib/validation-utils');
const { createBudgetMirror } = require('../domain/concept-ceiling/budget-mirror');
const { createConceptCeiling } = require('../domain/concept-ceiling/service');
const { createLlmWindowService } = require('../domain/model-config/llm-window-service');
// The five surviving ACCESS shims (D1) require lazily, inside the factories
// that consume them — see the load-hygiene note above. Each is a lazy Proxy
// itself, so requiring it at factory-call time is the same first-touch
// moment the legacy wiring had.
const keycloakAccess = () => require('../../services/keycloak-access-service');
const scopeAuthz = () => require('../../services/scope-authz-service');
const aclGate = () => require('../../services/access-control-service');
const auditService = () => require('../../services/audit-service');
const producerService = () => require('../../services/producer-service');
const evalCtxService = () => require('../../services/evaluation-context-service');

let _holders = null;
function buildHolders() {
  if (_holders) return _holders;
  _holders = createAccessHolders({
    directory: {
      usersWithAttribute: keycloakAccess().usersWithAttribute,
      roleMembers: keycloakAccess().roleMembers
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

// D2 (#2711): the ceiling surface composes fresh here — the budget-mirror's
// SINGLE home (its per-process terms state lives on this one instance), the
// window ladder, and the ceiling wired to both. Lazy builders, memoized:
// construction is side-effect-light and every dep reads env at call time,
// but the vllm-model-cache legs stay deferred past MODULE load — they
// compose at the first factory call (router load composes them;
// construction carries no I/O).
let _mirror = null;
let _window = null;
let _ceiling = null;
function budgetMirror() {
  // NO logger leg — the deleted shim wired none, and the factory logs at
  // debug; verbatim wiring (a mock lacking debug would break every suite).
  if (!_mirror) _mirror = createBudgetMirror({ parsePositiveInt, env: process.env });
  return _mirror;
}
function llmWindow() {
  if (!_window) {
    const {
      getServedWindow,
      deploymentVllmBase,
      credentialForBase,
      coerceWindow,
      ttlSeconds
    } = require('../../services/vllm-model-cache');
    _window = createLlmWindowService({
      getServedWindow,
      deploymentVllmBase,
      credentialForBase,
      coerceWindow,
      ttlSeconds,
      logger,
      env: process.env
    });
  }
  return _window;
}
function ceilingService() {
  if (!_ceiling) {
    _ceiling = createConceptCeiling({
      parsePositiveInt,
      deriveCeiling: (window) => budgetMirror().deriveCeiling(window),
      currentWindow: () => llmWindow().currentWindow(),
      logger,
      env: process.env
    });
  }
  return _ceiling;
}

function createCeilingController() {
  return require('./http/controllers/ceiling-controller').createCeilingController({
    ceiling: ceilingService(),
    llmWindow: llmWindow(),
    budgetMirror: budgetMirror()
  });
}

function createEvaluationContextController() {
  return require('./http/controllers/evaluation-context-controller').createEvaluationContextController({
    evalCtxService: evalCtxService(),
    scopeAuthz: scopeAuthz()
  });
}

function createAccessController() {
  return require('./http/controllers/access-controller')({
    keycloakAccess: keycloakAccess(),
    holdersService,
    scopeAuthz: scopeAuthz(),
    aclGate: aclGate(),
    auditService: auditService(),
    producerService: producerService(),
    logger
  });
}

module.exports = {
  createAccessController,
  holdersService,
  get budgetMirror() {
    return budgetMirror();
  },
  get llmWindow() {
    return llmWindow();
  },
  get ceiling() {
    return ceilingService();
  },
  createCeilingController,
  createEvaluationContextController
};
