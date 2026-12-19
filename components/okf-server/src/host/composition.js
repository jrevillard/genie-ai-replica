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
// ── D5b fresh compositions (the wave-1 wires) ────────────────────────────
// head-suite: the domain factories' closure state (in-flight Maps, cancel
// sets, AsyncJobGate) makes ONE instance per process load-bearing; the lease
// stamp composes here (os + pid — R1 keeps both out of the domain); the env
// injects as a LIVE VIEW; the db driver binds at BUILD (IIFE capture — the
// ragas-suite header doctrine).
let _headSuite = null;
function headSuiteService() {
  if (!_headSuite) {
    const dbs = require('../../shared-lib/db-connection-service');
    const os = require('os');
    const nodeCrypto = require('node:crypto');
    const { routeKnobs, routeParity, intEnv } = routeKnobsSvc();
    const { norm } = ragasAttributionSvc();
    const headFailureClasses = require('../domain/head/failure-classes');
    const { rerankTexts } = require('../adapters/http/rerank-client');
    const { sidecar } = require('../adapters/http/ragas-sidecar-client');
    const LIVE_ENV = new Proxy(
      {},
      {
        get(_, key) {
          return process.env[key];
        },
        has(_, key) {
          return key in process.env;
        }
      }
    );
    _headSuite = require('../domain/head-suite/service').createHeadSuite({
      getDb: (
        (d) => async () =>
          d.getConnection()
      )(dbs),
      logger,
      withSpan,
      isArangoNotFound: arangoErrors().isArangoNotFound,
      normText: norm,
      frontmatterService: frontmatterService(),
      modelCache: vllmModelCacheSvc(),
      repositoryService: repoService(),
      headTestService: headTestService(),
      pairingService: evaluationPairingSvc(),
      evaluationContextService: evalCtxService(),
      rerankTexts,
      sidecar,
      headFailureClasses,
      nodeCrypto,
      routeKnobs,
      routeParity,
      intEnv,
      leaseInstance: os.hostname() + ':' + process.pid,
      nowMs: () => Date.now(),
      nowIso: () => new Date().toISOString(),
      env: LIVE_ENV
    });
  }
  return _headSuite;
}
// ragas-suite: same shape; getServiceToken rides the staying shim.
let _ragasSuite = null;
function ragasSuiteService() {
  if (!_ragasSuite) {
    const dbs = require('../../shared-lib/db-connection-service');
    const nodeCrypto = require('node:crypto');
    const { rerankTexts } = require('../adapters/http/rerank-client');
    const { sidecar } = require('../adapters/http/ragas-sidecar-client');
    const LIVE_ENV = new Proxy(
      {},
      {
        get(_, key) {
          return process.env[key];
        },
        has(_, key) {
          return key in process.env;
        }
      }
    );
    _ragasSuite = require('../domain/ragas/suite').createRagasSuite({
      getDb: (
        (d) => async () =>
          d.getConnection()
      )(dbs),
      logger,
      withSpan,
      isArangoNotFound: arangoErrors().isArangoNotFound,
      createHash: nodeCrypto.createHash,
      frontmatterService: frontmatterService(),
      modelCache: vllmModelCacheSvc(),
      repositoryService: repoService(),
      headTestService: headTestService(),
      pairingService: evaluationPairingSvc(),
      modelConfigService: modelConfigSvc(),
      ragasAttributionService: ragasAttributionSvc(),
      rerankTexts,
      getServiceToken: serviceTokenSvc().getServiceToken,
      sidecar,
      nowMs: () => Date.now(),
      nowIso: () => new Date().toISOString(),
      env: LIVE_ENV
    });
  }
  return _ragasSuite;
}
// topic-link: the lease holder (INSTANCE_ID) is computed ONCE per process and
// injected AND exported as the SAME string (the identity contract the suite
// pins); the runGate is the in-process reservation gate — ONE instance.
let _topicLink = null;
const TOPIC_LINK_INSTANCE_ID = require('os').hostname();
const topicLinkRunGate = new (require('../domain/import/async-job-gate').AsyncJobGate)();
function topicLinkAuthoring() {
  if (!_topicLink) {
    const dbService = require('../../shared-lib/db-connection-service');
    const { parsePositiveInt } = require('../../shared-lib/validation-utils');
    const { runPool } = require('../domain/run-pool');
    const modelCache = vllmModelCacheSvc();
    const { createTopicLinkStore } = require('../adapters/arangodb/topic-link-store');
    const domain = require('../domain/topic-link/service');
    const store = createTopicLinkStore({ getDb: () => dbService.getConnection('default') });
    const knobs = {
      defaultBatch: parseInt(process.env.OKF_TOPIC_LINK_BATCH, 10) || 8,
      defaultLanes: parseInt(process.env.OKF_TOPIC_LINK_LANES, 10) || 4,
      defaultMaxPerConcept: parseInt(process.env.OKF_TOPIC_LINK_MAX_PER_CONCEPT, 10) || 6,
      defaultNeighbors: parseInt(process.env.OKF_TOPIC_LINK_NEIGHBORS, 10) || 12,
      defaultSnippetChars: parseInt(process.env.OKF_TOPIC_LINK_SNIPPET_CHARS, 10) || 700,
      defaultCatalogCap: parseInt(process.env.OKF_TOPIC_LINK_CATALOG_CAP, 10) || 60,
      maxTokens: parseInt(process.env.OKF_TOPIC_LINK_MAX_TOKENS, 10) || 2000,
      timeoutMs: parseInt(process.env.OKF_TOPIC_LINK_TIMEOUT_MS, 10) || 60000,
      heartbeatIntervalMs: parsePositiveInt(process.env.OKF_TOPIC_LINK_HEARTBEAT_MS, 10000),
      heartbeatFreshMs: parsePositiveInt(process.env.OKF_TOPIC_LINK_HEARTBEAT_FRESH_MS, 60000)
    };
    const svc = domain.createTopicLinkService({
      store,
      createHash: require('crypto').createHash,
      instanceId: TOPIC_LINK_INSTANCE_ID,
      runGate: topicLinkRunGate,
      runPool,
      writeAudit: auditService().writeAudit,
      withSpan,
      logger,
      modelCache,
      conceptMeta: () => conceptMetaService(),
      adaptiveChatCompletion: (...a) => adaptiveLlmCall().adaptiveChatCompletion(...a),
      openAiChatUrl: (...a) => require('../domain/model-config/llm-url').openAiChatUrl(...a),
      env: process.env,
      knobs
    });
    // The legacy export surface — the domain consts + INSTANCE_ID (the
    // promote members ride the svc natively on a plain object).
    Object.assign(svc, {
      LINK_TYPES: domain.LINK_TYPES,
      INSTANCE_ID: TOPIC_LINK_INSTANCE_ID,
      buildNeighborIndex: domain.buildNeighborIndex,
      buildReduceIndex: domain.buildReduceIndex,
      buildLinkMapPrompt: domain.buildLinkMapPrompt,
      buildBatches: domain.buildBatches,
      resolveHandle: domain.resolveHandle,
      reduceProposals: domain.reduceProposals,
      tokensFor: domain.tokensFor,
      norm: domain.norm,
      emptyCursor: domain.emptyCursor,
      normalizeCursor: domain.normalizeCursor,
      advanceCursor: domain.advanceCursor
    });
    _topicLink = svc;
  }
  return _topicLink;
}
// producer: the #1744 content-claim registry moves INTACT (the DUPLICATE-
// CONTENT gate's check-then-act window closer); the conversion registry is
// the crawl shim's ('live' — producer requires the crawl service, never the
// reverse); MAX_FILES reads env at the builder (the shim's module-load
// moment = the barrel's first-touch moment).
let _producer = null;
const contentClaims = new Map(); // claim key -> owning repo_id
function claimContent(repoId, kind, values) {
  const keys = values.map((value) => `${kind}:${value}`);
  for (const key of keys) {
    const owner = contentClaims.get(key);
    if (owner !== undefined && owner !== repoId) {
      logger.warn('Content claim refused — the same content is in flight into another repository', {
        repo_id: repoId,
        claimed_by: owner
      });
      // Its own code: DUPLICATE_CONTENT means "already imported — retract or
      // delete that repository", and that remedy is WRONG for a run that is
      // still in flight. The message says "in flight" so the web client
      // shows its wait-for-the-run advice instead.
      throw Object.assign(
        new Error('the same content is in flight into another OKF repository — wait for that import to finish'),
        { code: 'DUPLICATE_CONTENT_IN_FLIGHT', status: 409 }
      );
    }
  }
  for (const key of keys) contentClaims.set(key, repoId);
  return keys;
}
function resetContentClaims() {
  contentClaims.clear();
}
function releaseContent(repoId, keys) {
  if (!keys) return;
  for (const key of keys) {
    if (contentClaims.get(key) === repoId) contentClaims.delete(key);
  }
}
function producerService() {
  if (!_producer) {
    const config = require('../host/config');
    const { authedAxios } = serviceTokenSvc();
    const crawlConv = crawlConversionService();
    const { MAX_PARTS } = require('../domain/concept-split/concept-splitter');
    const MAX_FILES = Math.max(1, parseInt(process.env.OKF_MAX_IMPORT_FILES, 10) || 100);
    const dbService = require('../../shared-lib/db-connection-service');
    const { createProducerDocumentsStore } = require('../adapters/arangodb/producer-documents-store');
    const getDb = () => dbService.getConnection('default');
    const { createProducerSource } = require('../adapters/doc-repo/producer-source');
    const { createDocumentExtractors } = require('../adapters/documents/extractors');
    const { createDocRepoClient } = require('../adapters/doc-repo/client');
    const { convertXlsx, slugify } = convertersXlsx();
    const { convertCsv } = convertersCsv();
    const domain = require('../domain/producer-documents/service');
    _producer = domain.createProducerDocumentsService({
      store: createProducerDocumentsStore({ getDb }),
      docRepo: createDocRepoClient({ authedAxios, config }),
      sourceHttp: createProducerSource({ authedAxios, config, logger }),
      extractors: createDocumentExtractors(),
      converters: { convertXlsx, convertCsv, slugify },
      ingest: ingestService(),
      topicLinkAuthoring: topicLinkAuthoring(),
      crawlConversion: crawlConv,
      claims: { claimContent, releaseContent },
      // lazy thunk — the legacy loaded gray-matter on the first frontmatter-bearing .md
      safeMatter: (...a) => require('../adapters/frontmatter/safe-frontmatter').safeMatter(...a),
      logger,
      withSpan,
      config,
      getDb,
      maxSegmentsPerFile: MAX_PARTS,
      maxFiles: MAX_FILES
    });
    Object.assign(_producer, {
      MAX_FILES,
      live: crawlConv.live,
      __resetContentClaims: resetContentClaims,
      structurePlainText: domain.structurePlainText,
      isHeadingCandidate: domain.isHeadingCandidate,
      resolveCrossFileLinks: domain.resolveCrossFileLinks
    });
  }
  return _producer;
}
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
const arangoErrors = () => require('../../services/arango-errors');
// D5b (#2711): the wave-1 wires' surfaced legs — same lazy-accessor doctrine.
const routeKnobsSvc = () => require('../../services/route-knobs');
const ragasAttributionSvc = () => require('../../services/ragas-attribution-service');
const frontmatterService = () => require('../../services/frontmatter-service');
const evaluationPairingSvc = () => require('../../services/evaluation-pairing-service');
const modelConfigSvc = () => require('../../services/model-config-service');
const serviceTokenSvc = () => require('../../services/service-token');
const adaptiveLlmCall = () => require('../../services/adaptive-llm-call');
const convertersXlsx = () => require('../../services/converters/xlsxSheetConverter');
const convertersCsv = () => require('../../services/converters/csvSheetConverter');
const vllmModelCacheSvc = () => require('../../services/vllm-model-cache');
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
  get headSuiteService() {
    return headSuiteService();
  },
  get ragasSuiteService() {
    return ragasSuiteService();
  },
  get topicLinkAuthoring() {
    return topicLinkAuthoring();
  },
  get producerService() {
    return producerService();
  },
  createRepositoryController,
  get repositoryController() {
    return repositoryController();
  },
  get evaluationContextController() {
    return evaluationContextController();
  }
};
