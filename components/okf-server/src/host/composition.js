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
const { withSpan } = require('../../shared-lib/tracing');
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
// D4 (#2711): the repository surface's shims — same lazy-accessor doctrine.
// Each is a lazy Proxy itself; requiring it at factory-call time is the
// same first-touch moment the legacy wiring had.
const repoService = () => require('../../services/repository-service');
const conceptMetaService = () => require('../../services/concept-meta-service');
const piiService = () => require('../../services/pii-service');
const ingestService = () => require('../../services/ingest-service');
const lifecycleService = () => require('../../services/lifecycle-service');
const bundleExportService = () => require('../../services/bundle-export-service');
const conformanceService = () => require('../../services/conformance-service');
const docRepoClient = () => require('../../services/doc-repo-client');
const typeInference = () => require('../../services/type-inference-service');
const crawlConversionService = () => require('../../services/crawl-conversion-service');
const headTestService = () => require('../../services/head-test-service');
const headSuiteService = () => require('../../services/head-suite-service');
// D5a (#2711): validation and studio-draft compose FRESH — their shims
// dissolved. validation's legs are the staying accessors; studio-draft
// carries the sweep-throttle process state (_lastSweepAt) from the deleted
// shim INTACT, and its two proxy-only members (ensureCollection,
// maybeSweepStaleDrafts) land on the composed object.
let _validation = null;
function validationService() {
  if (!_validation) {
    const { createValidation } = require('../domain/validation/service');
    _validation = createValidation({
      repositoryService: repoService(),
      ingestService: ingestService(),
      conceptMeta: conceptMetaService(),
      getDb: (...args) => require('../../shared-lib/db-connection-service').getConnection(...args),
      logger,
      withSpan
    });
  }
  return _validation;
}
let _draft = null;
let _lastSweepAt = 0;
const DEFAULT_SWEEP_INTERVAL_MS = 3600000; // same value as workers/ingestWorker.js DEFAULT_SWEEP_INTERVAL_MS
function sweepIntervalMs() {
  const n = parseInt(process.env.OKF_STUDIO_DRAFT_SWEEP_INTERVAL_MS || String(DEFAULT_SWEEP_INTERVAL_MS), 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SWEEP_INTERVAL_MS;
}
function maybeSweepStaleDrafts() {
  const now = Date.now();
  if (now - _lastSweepAt < sweepIntervalMs()) return false;
  // Stamped inside sweepStaleDrafts' finally, but a same-tick burst of
  // writes could still queue two runners before the first lands — claim
  // the window now.
  _lastSweepAt = now;
  const runner = studioDraftService().sweepStaleDrafts();
  runner.catch(() => {}); // the runner never rejects; belt-and-braces
  logger.info('okf.studio_draft.sweep_scheduled', { interval_ms: sweepIntervalMs() });
  return true;
}
function studioDraftService() {
  if (!_draft) {
    const dbService = require('../../shared-lib/db-connection-service');
    const { isArangoNotFound } = arangoErrors();
    const { createStudioDraftStore } = require('../adapters/arangodb/studio-draft-store');
    const domain = require('../domain/studio-draft/service');
    const store = createStudioDraftStore({ getDb: () => dbService.getConnection(), logger });
    _draft = domain.createStudioDraftService({
      draftStore: store,
      isArangoNotFound,
      repositoryGetById: (repo_id, opts) => repoService().getById(repo_id, opts),
      logger,
      withSpan,
      env: process.env,
      stampSweep: () => {
        _lastSweepAt = Date.now();
      },
      onDraftWritten: () => maybeSweepStaleDrafts()
    });
    _draft.ensureCollection = (...args) => store.ensureCollection(...args);
    _draft.maybeSweepStaleDrafts = maybeSweepStaleDrafts;
  }
  return _draft;
}
const ragasSuiteService = () => require('../../services/ragas-suite-service');
const arangoErrors = () => require('../../services/arango-errors');
const topicLinkAuthoring = () => require('../../services/topic-link-authoring-service');
const llmCuration = () => require('../../services/llm-curation-service');
const parserService = () => require('../../services/parser-service');
const versionService = () => require('../../services/version-service');
const graphLifecycleService = () => require('../../services/graph-lifecycle-service');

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

// D4: the three shims whose LAST production consumer was the repository
// controller DISSOLVE — the barrel composes them fresh from their domain
// factories with byte-parity legs (lazy memoized, one instance per
// process; their tests re-point to these getters).
let _dedup = null;
let _rename = null;
let _split = null;
// #1827: the origin-availability cache is ONE Map per process (the review
// catch: enclosed in the factory it minted one per router, splitting the
// TTL window). Composed here, injected once.
const originAvailabilityCache = new Map();
function dedupService() {
  if (!_dedup) {
    const nodeCrypto = require('node:crypto');
    const dbService = require('../../shared-lib/db-connection-service');
    const { createJobRegistry } = require('../domain/import/job-registry');
    const { createConceptDedup } = require('../domain/concept-dedup/service');
    const { createConceptDedupStore } = require('../adapters/arangodb/concept-dedup-store');
    _dedup = createConceptDedup({
      store: createConceptDedupStore({ getDb: () => dbService.getConnection('default') }),
      jobs: createJobRegistry({ prefix: 'dd', mintSuffix: () => require('node:crypto').randomUUID().slice(0, 6) }),
      nearDupFinder: validationService().findNearDuplicateGroupsDetailed,
      deleteConcept: (...args) => ingestService().deleteConcept(...args),
      audit: auditService(),
      logger,
      withSpan,
      sha256Hex: (s) => nodeCrypto.createHash('sha256').update(s).digest('hex')
    });
  }
  return _dedup;
}
function renameService() {
  if (!_rename) {
    const dbService = require('../../shared-lib/db-connection-service');
    const { slugify } = require('../domain/repository/slug');
    const { workingGraphName } = graphLifecycleService();
    const { createConceptRename } = require('../domain/concept-rename/service');
    const { createConceptRenameStore } = require('../adapters/arangodb/concept-rename-store');
    _rename = createConceptRename({
      store: createConceptRenameStore({ getDb: () => dbService.getConnection('default') }),
      repoFacet: repoService(),
      audit: auditService(),
      workingGraphName,
      logger,
      withSpan,
      slugify
    });
  }
  return _rename;
}
function splitOperation() {
  if (!_split) {
    const { createConceptSplitOperation } = require('../domain/concept-split/operation');
    _split = createConceptSplitOperation({
      logger,
      env: process.env,
      nowIso: () => new Date().toISOString(),
      metaService: conceptMetaService(),
      piiService: piiService(),
      extractConceptLinks: (...args) => parserService().extractConceptLinks(...args),
      effectiveCeiling: (...args) => ceilingService().effectiveCeiling(...args),
      conceptTooLargeError: (...args) => ceilingService().conceptTooLargeError(...args),
      workingGraphName: (...args) => graphLifecycleService().workingGraphName(...args)
    });
  }
  return _split;
}

// ONE controller per process, whatever the number of routers that mount it:
// okf-routes and repos-routes share the repository controller, and the
// repository controller's superadmin gate is the evaluation-context
// controller's own (it used to build a second one just to read the gate).
let _repositoryController = null;
let _evalCtxController = null;
function evaluationContextController() {
  if (!_evalCtxController) _evalCtxController = createEvaluationContextController();
  return _evalCtxController;
}
function repositoryController() {
  if (!_repositoryController) _repositoryController = createRepositoryController();
  return _repositoryController;
}

function createRepositoryController() {
  return require('./http/controllers/repository-controller').createRepositoryController({
    repoService: repoService(),
    accessControlService: aclGate(),
    conceptMetaService: conceptMetaService(),
    piiService: piiService(),
    ingestService: ingestService(),
    dedupService: dedupService(),
    splitOperation: splitOperation(),
    versionService: versionService(),
    auditService: auditService(),
    conceptRenameService: renameService(),
    parserService: parserService(),
    scopeAuthzService: scopeAuthz(),
    lifecycleService: lifecycleService(),
    bundleExportService: bundleExportService(),
    conformanceService: conformanceService(),
    docRepoClient: docRepoClient(),
    typeInference: typeInference(),
    crawlConversionService: crawlConversionService(),
    producerService: producerService(),
    headTestService: headTestService(),
    evaluationContextService: evalCtxService(),
    headSuiteService: headSuiteService(),
    studioDraftService: studioDraftService(),
    ragasSuiteService: ragasSuiteService(),
    validationService: validationService(),
    topicLinks: topicLinkAuthoring(),
    llmCuration: llmCuration(),
    conceptCeiling: ceilingService(),
    originAvailabilityCache,
    requireSuperadminGate: evaluationContextController().requireSuperadminGate
  });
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
  createEvaluationContextController,
  get dedupService() {
    return dedupService();
  },
  get renameService() {
    return renameService();
  },
  get splitOperation() {
    return splitOperation();
  },
  get validationService() {
    return validationService();
  },
  get studioDraftService() {
    return studioDraftService();
  },
  createRepositoryController,
  get repositoryController() {
    return repositoryController();
  },
  get evaluationContextController() {
    return evaluationContextController();
  }
};
