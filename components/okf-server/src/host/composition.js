'use strict';

// The COMPOSITION BARREL (#2711) — the per-process composition of every
// OKF service. Each composition is built LAZILY, a memoized build on first
// access: composing at module load would run assertPort before a consumer's
// jest.mock lands. The dissolution waves D1-D5k moved the wiring here; the
// only remaining services/ edge is the deferred authz-resolver shim (#2997).
//
// SINGLE-INSTANCE RULE: a per-process state is composed ONCE and shared by
// identity. The stateful pieces live in their domain modules (the
// content-claim registry, the conversion runtime); this file composes one
// instance of each and hands it to every consumer. Keycloak's token cache is
// the one memoized composition that stays local (_keycloakAccess). A
// composer that builds a second instance of any of them splits the state.

const { logger } = require('../../shared-lib/logger');

// A LIVE VIEW over process.env, never the object itself: suites may replace
// process.env wholesale, and a captured reference would read the stale
// snapshot forever. The view re-resolves per access.
function liveEnv() {
  return new Proxy(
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
}

// The http-client port over the platform fetch, late-bound: a suite's global
// fetch mock must stay visible, so the call resolves `fetch` at call time.
let _fetchClient = null;
function fetchClient() {
  if (!_fetchClient) {
    _fetchClient = require('../adapters/http/fetch-client').createFetchClient({
      fetchImpl: (...a) => fetch(...a)
    });
  }
  return _fetchClient;
}
const { withSpan } = require('../../shared-lib/tracing');
const { createAccessHolders } = require('../domain/access/holders');
const { parsePositiveInt } = require('../../shared-lib/validation-utils');

const { createBudgetMirror } = require('../domain/concept-ceiling/budget-mirror');
const { createConceptCeiling } = require('../domain/concept-ceiling/service');
const { createLlmWindowService } = require('../domain/model-config/llm-window-service');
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
    const { routeKnobs, routeParity, intEnv } = routeKnobsService();
    const { norm } = ragasAttributionService();
    const headFailureClasses = require('../domain/head/failure-classes');
    // The lease vocabulary is a HOST module: the domain may not import it
    // (the architecture gate), so the composition hands it over. The module
    // object itself is injected (never destructured) so a caller's spy on
    // its exports lands on the live binding.
    const runLease = require('./http/lib/run-lease');
    const { rerankTexts } = require('../adapters/http/rerank-client');
    const { sidecar } = require('../adapters/http/ragas-sidecar-client');
    const LIVE_ENV = liveEnv();
    _headSuite = require('../domain/head-suite/service').createHeadSuite({
      store: require('../adapters/arangodb/head-suite-store').createHeadSuiteStore({
        getDb: (
          (d) => async () =>
            d.getConnection()
        )(dbs),
        logger
      }),
      getDb: (
        (d) => async () =>
          d.getConnection()
      )(dbs),
      logger,
      withSpan,
      normText: norm,
      frontmatterService: frontmatterService(),
      modelCache: vllmModelCacheSvc(),
      repositoryService: repoService(),
      headTestService: headTestService(),
      pairingService: evaluationPairingService(),
      evaluationContextService: evaluationContextService(),
      rerankTexts,
      sidecar,
      headFailureClasses,
      nodeCrypto,
      routeKnobs,
      routeParity,
      intEnv,
      leaseInstance: os.hostname() + ':' + process.pid,
      runLease,
      nowMs: () => Date.now(),
      nowIso: () => new Date().toISOString(),
      env: LIVE_ENV
    });
  }
  return _headSuite;
}
// ragas-suite: same shape; getServiceToken rides the staying shim.
// ONE ragas store instance for the suite and the attribution (the collection
// ensure is per-instance, and both read the same collection family).
let _ragasStore = null;
function ragasStore() {
  if (!_ragasStore) {
    const dbs = require('../../shared-lib/db-connection-service');
    _ragasStore = require('../adapters/arangodb/ragas-store').createRagasStore({
      getDb: (
        (d) => async () =>
          d.getConnection()
      )(dbs),
      logger
    });
  }
  return _ragasStore;
}
let _ragasSuite = null;
function ragasSuiteService() {
  if (!_ragasSuite) {
    const nodeCrypto = require('node:crypto');
    const { rerankTexts } = require('../adapters/http/rerank-client');
    const { sidecar } = require('../adapters/http/ragas-sidecar-client');
    // The lease vocabulary is a HOST module: the domain may not import it, so
    // the composition hands it over (injected whole — a caller's spy on its
    // exports lands on the live binding).
    const runLease = require('./http/lib/run-lease');
    const LIVE_ENV = liveEnv();
    _ragasSuite = require('../domain/ragas/suite').createRagasSuite({
      store: ragasStore(),
      // The merged domain's lease heartbeats take the db handle per call.
      getDb: async () => require('../../shared-lib/db-connection-service').getConnection('default'),
      fetchClient: fetchClient(),
      logger,
      withSpan,
      createHash: nodeCrypto.createHash,
      nodeCrypto,
      frontmatterService: frontmatterService(),
      modelCache: vllmModelCacheSvc(),
      repositoryService: repoService(),
      headTestService: headTestService(),
      pairingService: evaluationPairingService(),
      modelConfigService: modelConfigSvc(),
      ragasAttributionService: ragasAttributionService(),
      rerankTexts,
      getServiceToken: serviceTokenSvc().getServiceToken,
      sidecar,
      runLease,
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
// producer: the #1744 content-claim registry (one per process, shared home
// below — BOTH writers claim through it, #3400); the conversion registry is
// the crawl conversion service's ('live' — producer requires the crawl
// service, never the reverse); MAX_FILES reads env at the builder
// (first-touch moment).
// The #1744 content-claim registry — one per process, the shared home of
// BOTH writers since #3400: the documents import claims its files + hashes
// and the crawl start claims its source's file id + content hash; a second
// repository claiming the same key in flight gets DUPLICATE_CONTENT_IN_FLIGHT.
let _contentClaims = null;
function contentClaims() {
  if (!_contentClaims) {
    const { createContentClaims } = require('../domain/content-claims');
    _contentClaims = createContentClaims({ warn: (message, meta) => logger.warn(message, meta) });
  }
  return _contentClaims;
}

let _producer = null;
function producerService() {
  if (!_producer) {
    const config = require('../host/config');
    const { authedAxios } = serviceTokenSvc();
    const crawlConv = crawlConversionService();
    const { MAX_PARTS } = require('../domain/concept-split/concept-splitter');
    const claims = contentClaims();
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
      claims,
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
      __resetContentClaims: claims.resetContentClaims,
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
// shim INTACT, and its proxy-only member (maybeSweepStaleDrafts) lands on
// the composed object.
let _validation = null;
function validationService() {
  if (!_validation) {
    const dbService = require('../../shared-lib/db-connection-service');
    const { createValidationStore } = require('../adapters/arangodb/validation-store');
    const { createValidation } = require('../domain/validation/service');
    _validation = createValidation({
      repositoryService: repoService(),
      ingestService: ingestService(),
      conceptMeta: conceptMetaService(),
      store: createValidationStore({ getDb: (...args) => dbService.getConnection(...args) }),
      getDb: (...args) => dbService.getConnection(...args),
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
      clockNow: () => new Date(),
      stampSweep: () => {
        _lastSweepAt = Date.now();
      },
      onDraftWritten: () => maybeSweepStaleDrafts()
    });
    _draft.maybeSweepStaleDrafts = maybeSweepStaleDrafts;
  }
  return _draft;
}

// ── D5c (#2711): the wave-2 wires compose FRESH ───────────────────────────
// route-knobs: ONE loader per process (the warn-once registry lives in the
// composed instance's closure); env PASSED LIVE (per-run read). The domain's
// parity tables + pure parse helpers ride the composed object (the shim's
// STATIC_VALUES).
let _routeKnobs = null;
function routeKnobsService() {
  if (!_routeKnobs) {
    const domain = require('../domain/route-knobs');
    const svc = domain.createRouteKnobs({ logger, env: process.env });
    Object.assign(svc, {
      ROUTE_KNOB_DEFAULTS: domain.ROUTE_KNOB_DEFAULTS,
      ROUTE_KNOB_ENV: domain.ROUTE_KNOB_ENV,
      ROUTE_KNOB_TYPES: domain.ROUTE_KNOB_TYPES,
      floatEnv: domain.floatEnv,
      intEnv: domain.intEnv
    });
    _routeKnobs = svc;
  }
  return _routeKnobs;
}
// ragas-attribution: the tei-embed leg stays a LAZY call-time thunk through
// the frontmatter shim (a jest.mock of that path binds at call time); the
// domain's four consts ride the composed object.
let _attribution = null;
function ragasAttributionService() {
  if (!_attribution) {
    const domain = require('../domain/ragas/attribution');
    const svc = domain.createRagasAttribution({
      store: ragasStore(),
      teiEmbed: (...args) => frontmatterService().teiEmbed(...args),
      logger
    });
    Object.assign(svc, {
      COVERAGE_MIN: domain.COVERAGE_MIN,
      PROBE_STRIDE: domain.PROBE_STRIDE,
      PROBE_WINDOW_WORDS: domain.PROBE_WINDOW_WORDS,
      RANK_PROBE_CAVEAT: domain.RANK_PROBE_CAVEAT
    });
    _attribution = svc;
  }
  return _attribution;
}
// evaluation-pairing: logger only; the floor const rides the composed object.
let _pairing = null;
function evaluationPairingService() {
  if (!_pairing) {
    const domain = require('../domain/ragas/evaluation-pairing');
    const svc = domain.createEvaluationPairing({ logger });
    Object.assign(svc, { MIN_POOL_COVERAGE: domain.MIN_POOL_COVERAGE });
    _pairing = svc;
  }
  return _pairing;
}
// keycloak-access: the four env consts read at FIRST TOUCH — the composer
// body is the same moment the shim's lazy build() ran (the coverage suite
// stages env around the getter call, so the timing parity holds). fetch is
// wired LATE-BOUND (the suites' global fetch mocks keep working after the
// barrel loads). The DEEP shared-lib spelling (Docker-resolved — see
// components/CLAUDE.md § deep imports). Token cache: the composed service's
// own — ONE instance per process.
let _keycloakAccess = null;
function keycloakAccessService() {
  if (!_keycloakAccess) {
    const { createClientCredentialsMinter } = require('../../shared-lib/client-credentials');
    const consts = {
      keycloakUrl: process.env.KEYCLOAK_URL,
      keycloakRealm: process.env.KEYCLOAK_REALM,
      clientId: process.env.KC_OKF_ACCESS_CLIENT_ID || 'genie-proxy-client',
      clientSecret: process.env.KC_OKF_ACCESS_CLIENT_SECRET || ''
    };
    const { createKeycloakAccess } = require('../domain/keycloak-access/service');
    const { createKeycloakAdmin } = require('../adapters/http/keycloak-admin');
    _keycloakAccess = createKeycloakAccess({
      admin: createKeycloakAdmin({
        fetchImpl: (...args) => fetch(...args),
        createMinter: createClientCredentialsMinter,
        logger,
        consts
      }),
      logger,
      consts,
      clockNow: () => Date.now()
    });
  }
  return _keycloakAccess;
}
// head-test: the LIVE_ENV view + the db driver bound at BUILD (IIFE capture —
// the ragas-suite header doctrine); the frontmatter/repository shims inject
// as the shim MODULE OBJECTS (the same first-touch moment); the vector
// primitives + knob parsers destructure off the staying modules.
let _headTest = null;
function headTestService() {
  if (!_headTest) {
    const fm = frontmatterService();
    const rk = routeKnobsService();
    const LIVE_ENV = liveEnv();
    _headTest = require('../domain/head-test/service').createHeadTest({
      // dbService binds at BUILD time (the legacy module-load moment) — a
      // deferred require here resolves a POST-resetModules module in suites
      // that reset the registry mid-file, splitting the db mock identity.
      store: require('../adapters/arangodb/head-test-store').createHeadTestStore({
        getDb: (
          (dbs) => async () =>
            dbs.getConnection()
        )(require('../../shared-lib/db-connection-service'))
      }),
      logger,
      withSpan,
      frontmatterService: fm,
      repositoryService: repoService(),
      averageVectors: fm.averageVectors,
      combinePerFieldVectors: fm.combinePerFieldVectors,
      routeKnobs: rk.routeKnobs,
      floatEnv: rk.floatEnv,
      intEnv: rk.intEnv,
      env: LIVE_ENV
    });
  }
  return _headTest;
}
// evaluation-context: EVERY external effect injects — the ONE authority
// (authz-resolver, #2629's deferred home) destructured at compose, the
// scope-authz helpers destructured, the audit write destructured (a mock
// lacking writeAudit would break every suite), the keycloak facility the
// wave's OWN fresh composer. The collection name + the domain error class
// ride the composed object (ONE identity).
let _evalCtx = null;
const EVALCTX_COLLECTION = 'okf_evaluation_contexts';
function evaluationContextService() {
  if (!_evalCtx) {
    const dbService = require('../../shared-lib/db-connection-service');
    const { createEvaluationContextStore } = require('../adapters/arangodb/evaluation-context-store');
    const domain = require('../domain/evaluation-context/service');
    const scopeAuthzMod = scopeAuthz();
    const svc = domain.createEvaluationContextService({
      store: createEvaluationContextStore({ getDb: () => dbService.getConnection('default') }),
      resolveGraphSet: authzResolverSvc().resolveGraphSet,
      deriveReadAuthz: scopeAuthzMod.deriveReadAuthz,
      baseWithinMode: scopeAuthzMod.baseWithinMode,
      parseOkfScope: scopeAuthzMod.parseOkfScope,
      callerMayTraverseRepo: aclGate().callerMayTraverseRepo,
      servingRepos: retrievalConfigSvc().servingRepos,
      keycloakAccess: keycloakAccessService(),
      writeAudit: auditService().writeAudit,
      logger,
      withSpan,
      runPool: require('../domain/run-pool').runPool,
      sha256Hex: (s) => require('crypto').createHash('sha256').update(s).digest('hex').slice(0, 32),
      mintId: () => require('crypto').randomUUID()
    });
    Object.assign(svc, { COLLECTION: EVALCTX_COLLECTION, EvalContextError: domain.EvalContextError });
    _evalCtx = svc;
  }
  return _evalCtx;
}
// Residual services/ shim not yet dissolved (#2997).
const authzResolverSvc = () => require('../../services/authz-resolver-service');
const safeFrontmatterSvc = () => require('../adapters/frontmatter/safe-frontmatter');

// ── D5g (#2711): the first ten wires compose FRESH (byte-parity to the
// deleted shims' build(); the getters above call THESE now). The sibling
// legs read through the same getters the D5f rewires introduced — with the
// shims gone, those getters ARE the fresh composers.
function aclGate() {
  return require('../domain/access/acl-gate'); // pure domain re-export (the deleted facade was byte-identical)
}
function typeInference() {
  return require('../domain/repository/type-inference'); // pure domain re-export
}
let _scopeAuthz = null;
function scopeAuthz() {
  if (!_scopeAuthz) {
    _scopeAuthz = require('../domain/access/scope-authz').createScopeAuthz({ logger, env: process.env });
  }
  return _scopeAuthz;
}
let _auditSvc = null;
function auditService() {
  if (!_auditSvc) {
    const { trace, context } = require('@opentelemetry/api');
    const dbService = require('../../shared-lib/db-connection-service');
    const { createAuditStore } = require('../adapters/arangodb/audit-store');
    _auditSvc = require('../domain/audit/service').createAuditService({
      store: createAuditStore({ getDb: () => dbService.getConnection('default') }),
      logger,
      withSpan,
      clock: () => new Date(),
      readTraceId: () => {
        const activeSpan = trace.getSpan(context.active());
        return activeSpan ? activeSpan.spanContext().traceId : null;
      }
    });
  }
  return _auditSvc;
}
let _serviceToken = null;
function serviceTokenSvc() {
  if (!_serviceToken) {
    const axios = require('axios');
    const https = require('https');
    const { createClientCredentialsMinter } = require('../../shared-lib/client-credentials');
    _serviceToken = require('../domain/service-token/client').createServiceTokenClient({
      env: process.env,
      config: () => require('./config'),
      logger,
      createMinter: createClientCredentialsMinter,
      transport: require('../adapters/http/token-transport').createTokenTransport({
        axiosImpl: axios,
        env: process.env,
        httpsAgentFactory: (opts) => new https.Agent(opts)
      })
    });
  }
  return _serviceToken;
}
let _docRepo = null;
function docRepoClient() {
  if (!_docRepo) {
    _docRepo = require('../adapters/doc-repo/client').createDocRepoClient({
      authedAxios: serviceTokenSvc().authedAxios,
      config: require('./config')
    });
  }
  return _docRepo;
}
let _bundleExport = null;
function bundleExportService() {
  if (!_bundleExport) {
    const dbService = require('../../shared-lib/db-connection-service');
    const AdmZip = require('adm-zip');
    const domain = require('../domain/bundle-export/service');
    const svc = domain.createBundleExport({
      rows: require('../adapters/arangodb/bundle-rows').createBundleRows({
        getDb: () => dbService.getConnection('default')
      }),
      docRepoClient: docRepoClient(),
      config: require('./config'),
      logger,
      withSpan,
      zipFactory: () => new AdmZip(),
      stringify: require('../adapters/frontmatter/safe-frontmatter').stringify,
      versionedGraphName: graphLifecycleService().versionedGraphName,
      slugFor: require('../domain/repository/slug').slugFor,
      linkBundle: (...args) => versionService().linkBundleToVersion(...args),
      clockNow: () => Date.now()
    });
    Object.assign(svc, { ExportError: domain.ExportError });
    _bundleExport = svc;
  }
  return _bundleExport;
}
let _backingFile = null;
function backingFileSvc() {
  if (!_backingFile) {
    const dbService = require('../../shared-lib/db-connection-service');
    _backingFile = require('../domain/backing-file/service').createBackingFileService({
      store: require('../adapters/arangodb/backing-file-store').createBackingFileStore({
        getDb: () => dbService.getConnection('default')
      }),
      logger,
      withSpan,
      docRepoClient: docRepoClient()
    });
  }
  return _backingFile;
}
let _graphRetract = null;
function graphRetractSvc() {
  if (!_graphRetract) {
    const dbService = require('../../shared-lib/db-connection-service');
    _graphRetract = require('../domain/graph-retract/service').createGraphRetract({
      store: require('../adapters/arangodb/graph-retract-store').createGraphRetractStore({
        getDb: () => dbService.getConnection('default')
      }),
      audit: auditService(),
      logger,
      withSpan,
      workingGraphName: graphLifecycleService().workingGraphName,
      slugFor: require('../domain/repository/slug').slugFor
    });
  }
  return _graphRetract;
}
let _retrievalConfig = null;
function retrievalConfigSvc() {
  if (!_retrievalConfig) {
    const dbService = require('../../shared-lib/db-connection-service');
    const config = require('./config');
    _retrievalConfig = require('../domain/retrieval-config/service').createRetrievalConfig({
      store: require('../adapters/arangodb/retrieval-config-store').createRetrievalConfigStore({
        getDb: () => dbService.getConnection('default')
      }),
      authz: { deriveReadAuthz: scopeAuthz().deriveReadAuthz, baseWithinMode: scopeAuthz().baseWithinMode },
      filterServingByAcl: aclGate().filterServingByAcl,
      audit: auditService(),
      validator: require('./http/validators/retrieval-config-validator'),
      workingGraphName: graphLifecycleService().workingGraphName,
      retrievalEnv: config.retrieval,
      logger,
      clockNow: () => Date.now(),
      withSpan,
      nowIso: () => require('luxon').DateTime.now().toUTC().toISO()
    });
  }
  return _retrievalConfig;
}

// D5c (#2711): the wave-2 accessors — authz-resolver (#2629's dep surfaced)
// and retrieval-config. The six wave-2 wires compose FRESH below.
const convertersXlsx = () => require('../adapters/xlsx/sheet-converter');
// D5j (#2711): the CSV converter family composes fresh — the topics
// service carries the two injected world reads (the model-cache opt-in
// gate, the frontmatter-service chat primitive), the adapter receives it.
let _convertersCsv = null;
function convertersCsv() {
  if (!_convertersCsv) {
    const { createCsvSheetConverter } = require('../adapters/csv/sheet-converter');
    const { createCsvTopicsService } = require('../domain/csv-topics/service');
    const topics = createCsvTopicsService({
      logger,
      requireModelCache: () => vllmModelCacheSvc(),
      requireChat: () => frontmatterService().vllmChatCompletions
    });
    _convertersCsv = createCsvSheetConverter({ topicsService: topics });
  }
  return _convertersCsv;
}

// ── D5h (#2711): the second eight wires compose FRESH (byte-parity to the
// deleted shims' build(); the getters call THESE now).
let _edge = null;
function edgeSvc() {
  if (!_edge) {
    const dbService = require('../../shared-lib/db-connection-service');
    const { createHash } = require('node:crypto');
    const { DateTime } = require('luxon');
    const { getMeter } = require('../../shared-lib/metrics');
    // The legacy module-scope counter — ONE per process.
    const edgesCounter = getMeter().createCounter('okf_edges_written_total', {
      description: 'OKF concept->concept edges written'
    });
    const recordEdges = (n) => {
      try {
        edgesCounter.add(n || 0, {});
      } catch {
        /* meter no-op when observability off */
      }
    };
    const domain = require('../domain/edge/service');
    const svc = domain.createEdge({
      store: require('../adapters/arangodb/edge-store').createEdgeStore({
        getDb: () => dbService.getConnection('default')
      }),
      logger,
      withSpan,
      audit: auditService(),
      workingGraphName: graphLifecycleService().workingGraphName,
      recordEdges,
      nowIso: () => DateTime.now().toUTC().toISO(),
      hash24: (v) => createHash('sha256').update(String(v)).digest('hex').slice(0, 24)
    });
    Object.assign(svc, { normalizeConceptId: domain.normalizeConceptId });
    // One-arg signature (repo_id): the hexagon owns the connection through
    // the store, so no db handle crosses the domain boundary.
    _edge = svc;
  }
  return _edge;
}
let _adaptive = null;
function adaptiveLlmCall() {
  if (!_adaptive) {
    const domain = require('../domain/model-config/adaptive-llm-call');
    const svc = domain.createAdaptiveLlmCall({
      post: (url, body, config) => require('axios').post(url, body, config),
      logger
    });
    Object.assign(svc, {
      NO_THINK_PARAMS: domain.NO_THINK_PARAMS,
      MAX_TOKENS_CEILING: domain.MAX_TOKENS_CEILING
    });
    _adaptive = svc;
  }
  return _adaptive;
}
let _conformance = null;
function conformanceService() {
  if (!_conformance) {
    const dbService = require('../../shared-lib/db-connection-service');
    const { getMeter } = require('../../shared-lib/metrics');
    const domain = require('../domain/conformance/service');
    const opsCounter = getMeter().createCounter('okf_conformance_operations_total', {
      description: 'OKF conformance validation + metrics operations'
    });
    const recordOp = (operation, status) => {
      try {
        opsCounter.add(1, { operation, status });
      } catch {
        /* no-op when observability off */
      }
    };
    const svc = domain.createConformanceService({
      store: require('../adapters/arangodb/conformance-store').createConformanceStore({
        getDb: () => dbService.getConnection('default'),
        aql: require('arangojs').aql
      }),
      conceptMeta: () => conceptMetaService(),
      statusValues: require('../domain/repository/okf-vocabulary').STATUS_VALUES,
      utcToday: () => require('luxon').DateTime.now().toUTC().toISODate(),
      utcNow: () => require('luxon').DateTime.now().toUTC().toMillis(),
      recordOp,
      withSpan,
      logger
    });
    Object.assign(svc, { HARD_ERROR_CODES: domain.HARD_ERROR_CODES });
    _conformance = svc;
  }
  return _conformance;
}
let _modelConfig = null;
function modelConfigSvc() {
  if (!_modelConfig) {
    const dbService = require('../../shared-lib/db-connection-service');
    const { isArangoNotFound } = arangoErrors();
    const audit = auditService();
    const modelCache = vllmModelCacheSvc();
    const store = require('../adapters/arangodb/model-config-store').createModelConfigStore({
      getDb: () => dbService.getConnection(),
      isArangoNotFound,
      logger
    });
    _modelConfig = require('../domain/model-config/service').createModelConfigService({
      store,
      fetchClient: fetchClient(),
      randomUUID: () => require('node:crypto').randomUUID(),
      isArangoNotFound,
      auditService: audit,
      modelCache,
      openAiModelsUrl: (base) => require('../domain/model-config/llm-url').openAiModelsUrl(base),
      openAiChatUrl: (base) => require('../domain/model-config/llm-url').openAiChatUrl(base),
      adaptiveChatCompletion: (...a) => adaptiveLlmCall().adaptiveChatCompletion(...a),
      withSpan,
      env: process.env
    });
  }
  return _modelConfig;
}
let _parser = null;
function parserService() {
  if (!_parser) {
    const { getMeter } = require('../../shared-lib/metrics');
    const { DateTime } = require('luxon');
    const domainParser = require('../domain/repository/parser');
    const opsCounter = getMeter().createCounter('okf_parse_operations_total', {
      description: 'OKF concept parsing operations'
    });
    const recordOp = (status) => {
      try {
        opsCounter.add(1, { operation: 'parse', status });
      } catch {
        /* meter is a no-op when observability is disabled — ignore */
      }
    };
    const svc = domainParser.createOkfParser({
      md: require('../adapters/markdown/markdown-it').createMarkdownIt(),
      safeMatter: require('../adapters/frontmatter/safe-frontmatter').safeMatter,
      DateTime,
      withSpan,
      logger,
      recordOp
    });
    Object.assign(svc, {
      ParseError: domainParser.ParseError,
      deriveTrustTier: domainParser.deriveTrustTier,
      conceptIdFromPath: domainParser.conceptIdFromPath,
      extractCitationsFromBody: domainParser.extractCitationsFromBody,
      extractWikiLinks: domainParser.extractWikiLinks,
      // W4.1 (§6, ADR okf-046 D1): the path-resolution helper surface — the
      // ONE §6/§12.1 authority (pathResolution is the domain module; the shim
      // re-exports so the flat services' callers and W5.3's superseded_by
      // resolve through the same objects).
      resolvePathField: domainParser.resolvePathField,
      classifyPathValue: domainParser.classifyPathValue,
      versionAllowsRootRetry: domainParser.versionAllowsRootRetry,
      dirnamePosix: domainParser.dirnamePosix
    });
    _parser = svc;
  }
  return _parser;
}
let _repo = null;
function repoService() {
  if (!_repo) {
    const { getMeter } = require('../../shared-lib/metrics');
    const nodeCrypto = require('node:crypto');
    // The lease vocabulary module (#2625) — read through a const at call
    // time so a spy on its exports lands on the live binding.
    const runLeaseModule = require('./http/lib/run-lease');
    _repo = require('../domain/repository/service').createRepositoryService({
      store: require('../adapters/arangodb/repository-store').createRepositoryStore({
        ensureTreeIndex: (db, collection, fields) => conceptMetaService().ensureTreeIndex(db, collection, fields)
      }),
      logger,
      withSpan,
      meter: getMeter(),
      audit: auditService(),
      conformance: conformanceService(),
      pii: piiService(),
      graphRetract: { retractRepoGraph: graphRetractSvc().retractRepoGraph },
      backingFiles: backingFileSvc(),
      graphLifecycle: graphLifecycleService(),
      // The read-path self-heal (#2554): the repository read path closes the
      // conversion records whose holder is gone — the crawl domain owns the
      // primitives, the composition hands the delegate over.
      healStrandedConversions: async () => crawlConversionService().healStrandedConversions(),
      // The delete grace window is the env's knob, parsed by the domain
      // (#2901: the env read lives at the wiring; the getter keeps it lazy).
      deleteGraceHours: () => process.env.OKF_DELETE_GRACE_HOURS,
      // The lease vocabulary stays the shared host lib (#2625); the domain
      // receives the one field it strips — without this the conversion
      // lease stamp would leak into every full-document repo response.
      // The module is read through a const at call time (injected whole,
      // never destructured — the sibling wirings' convention): a caller's
      // spy on runLease.stripLease lands on the live binding.
      stripLease: (...a) => runLeaseModule.stripLease(...a),
      conversionLeaseField: runLeaseModule.LEASE_FIELD.CONVERSION,
      availability: require('../domain/ragas/availability-service'),
      conceptMeta: conceptMetaService(),
      frontmatter: frontmatterService(),
      intentName: require('../domain/repository/slug').intentName,
      uuidv4: require('uuid').v4,
      mintId: () => nodeCrypto.randomUUID(),
      clock: () => new Date()
    });
    // The static vocabulary the callers/suites destructure or instanceof
    // against (the deleted shim routed these to the model without
    // constructing the service).
    const model = require('../domain/repository/model');
    // Absence-guarded: a suite's factory mock may pre-seed a static (the
    // write-through seam) — the real vocabulary only fills the gaps.
    for (const k of ['RepoError', 'LIFECYCLE_STATES', 'headTuningLedgerTsv']) {
      if (_repo[k] === undefined) _repo[k] = model[k];
    }
  }
  return _repo;
}
let _arangoErrors = null;
function arangoErrors() {
  if (!_arangoErrors) {
    const { isExpectedAbsence, hasNotFoundStatus } = require('../../shared-lib/arango-absence');
    _arangoErrors = require('../domain/arango-errors').createArangoErrors({
      isExpectedAbsence,
      hasNotFoundStatus
    });
  }
  return _arangoErrors;
}
let _vllm = null;
function vllmModelCacheSvc() {
  if (!_vllm) {
    const nodeCrypto = require('node:crypto');
    const domain = require('../domain/model-config/vllm-model-cache');
    // A LIVE VIEW over process.env, never the object itself: suites (and a
    // config reload) can REPLACE process.env wholesale — a captured reference
    // would read the stale snapshot forever. The view re-resolves per access.
    const LIVE_ENV = liveEnv();
    const svc = domain.createVllmModelCache({
      get: (...args) => require('axios').get(...args),
      sha256Hex: (key) => nodeCrypto.createHash('sha256').update(key).digest('hex'),
      logger,
      env: LIVE_ENV,
      now: () => Date.now(),
      random: () => Math.random()
    });
    Object.assign(svc, { MAX_SANE_MODEL_WINDOW_TOKENS: domain.MAX_SANE_MODEL_WINDOW_TOKENS });
    if (svc.coerceWindow === undefined) svc.coerceWindow = domain.coerceWindow;
    _vllm = svc;
  }
  return _vllm;
}

// ── D5i (#2711): the five heavy shims hand-transcribed (byte-parity to the
// deleted shims' build(); the promote() indirection retires — the composed
// object IS the service, so a spy on a member is the spy the old promote
// wrapper only approximated; the static vocabulary rides absence-guarded).
let _lifecycle = null;
function lifecycleService() {
  if (!_lifecycle) {
    const { parsePositiveInt } = require('../../shared-lib/validation-utils');
    const domain = require('../domain/lifecycle/service');
    // A LIVE VIEW over process.env, never the object itself: suites may
    // replace process.env wholesale — a captured reference would read the
    // stale snapshot forever. The view re-resolves per access.
    const LIVE_ENV = liveEnv();
    const svc = domain.createLifecycle({
      store: require('../adapters/arangodb/lifecycle-store').createLifecycleStore({
        getDb: async () => require('../../shared-lib/db-connection-service').getConnection('default')
      }),
      logger,
      withSpan,
      isArangoLockTimeout: arangoErrors().isArangoLockTimeout,
      nowIso: () => require('luxon').DateTime.now().toUTC().toISO(),
      now: () => Date.now(),
      parsePositiveInt,
      auditService: auditService(),
      versionService: versionService(),
      ackCurrency: require('../adapters/arangodb/pii-ack-currency'),
      bundleExportService: bundleExportService(),
      graphLifecycle: graphLifecycleService(),
      graphRetract: graphRetractSvc(),
      backingFileService: backingFileSvc(),
      conceptMetaService: conceptMetaService(),
      effectiveCeiling: ceilingService().effectiveCeiling,
      crawlConversion: () => crawlConversionService(),
      docRepoClient: () => docRepoClient(),
      frontmatter: () => frontmatterService(),
      env: LIVE_ENV
    });
    // The state-machine table, the action list and the error class rode the
    // legacy module view — absence-guarded (a suite's factory mock may
    // pre-seed a static; the real vocabulary only fills the gaps).
    if (svc.TRANSITIONS === undefined) svc.TRANSITIONS = domain.TRANSITIONS;
    if (svc.ACTIONS === undefined) svc.ACTIONS = domain.ACTIONS;
    if (svc.LifecycleError === undefined) svc.LifecycleError = domain.LifecycleError;
    _lifecycle = svc;
  }
  return _lifecycle;
}
let _graphLifecycle = null;
function graphLifecycleService() {
  if (!_graphLifecycle) {
    const dbService = require('../../shared-lib/db-connection-service');
    const { slugFor } = require('../domain/repository/slug');
    const domain = require('../domain/graph-lifecycle/service');
    // The slug SSOT's three pure NAME functions — the deleted shim derived
    // them at module scope and injected the same functions as deps.
    const versionedGraphName = (repo) => `OKF_${slugFor(repo && repo.name)}_v${(repo && repo.version) || 1}`;
    const workingGraphName = (repo) => {
      const servingLike = !!(repo && (repo.ingested_at || repo.lifecycle_state === 'publish'));
      const n = servingLike ? (repo && repo.version) || 1 : ((repo && repo.version) || 0) + 1;
      return `OKF_${slugFor(repo && repo.name)}_v${n}`;
    };
    const draftGraphName = (repo) => `OKF_${slugFor(repo && repo.name)}_v${((repo && repo.version) || 0) + 1}`;
    const svc = domain.createGraphLifecycleService({
      store: require('../adapters/arangodb/graph-lifecycle-store').createGraphLifecycleStore({
        getDb: () => dbService.getConnection('default')
      }),
      logger,
      withSpan,
      audit: auditService(),
      versionedGraphName,
      workingGraphName,
      draftGraphName
    });
    if (svc.versionedGraphName === undefined) svc.versionedGraphName = versionedGraphName;
    if (svc.workingGraphName === undefined) svc.workingGraphName = workingGraphName;
    if (svc.draftGraphName === undefined) svc.draftGraphName = draftGraphName;
    if (svc.GraphLifecycleError === undefined) svc.GraphLifecycleError = domain.GraphLifecycleError;
    _graphLifecycle = svc;
  }
  return _graphLifecycle;
}
let _version = null;
function versionService() {
  if (!_version) {
    const { DateTime } = require('luxon');
    const { createHash } = require('node:crypto');
    const { getMeter } = require('../../shared-lib/metrics');
    const domain = require('../domain/version/service');
    // The fp:2 format prefix (#1650) — the module-scope per-process hasher.
    const FINGERPRINT_FORMAT = 'fp:2';
    const fingerprintOf = (concepts) => {
      const sig = (issues) =>
        (Array.isArray(issues) ? issues : [])
          .filter((i) => i && i.code)
          .map((i) => `${i.code}:${i.severity || 'warning'}`)
          .sort()
          .join(',');
      const summarySig = (summary) => {
        if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return '';
        return Object.keys(summary)
          .sort()
          .map((k) => `${k}:${summary[k]}`)
          .join(',');
      };
      const parts = (concepts || [])
        .map(
          (c) =>
            `${c.concept_id}:${c.content_hash || ''}:${c.pii_state || 'unknown'}:${sig(c.conformance_issues)}:${summarySig(c.pii_hits_summary)}`
        )
        .sort();
      return `${FINGERPRINT_FORMAT}:${createHash('sha256').update(parts.join('\n')).digest('hex')}`;
    };
    // The module-scope per-process counter (the legacy shape).
    const opsCounter = getMeter().createCounter('okf_version_operations_total', {
      description: 'OKF version mint operations'
    });
    const recordOp = (operation, status) => {
      try {
        opsCounter.add(1, { operation, status });
      } catch {
        /* meter no-op when observability off */
      }
    };
    const svc = domain.createVersionService({
      store: require('../adapters/arangodb/version-store').createVersionStore({
        getDb: () => require('../../shared-lib/db-connection-service').getConnection('default')
      }),
      logger,
      withSpan,
      audit: auditService(),
      conceptMeta: conceptMetaService(),
      backingFiles: backingFileSvc(),
      recordOp,
      nowIso: () => DateTime.now().toUTC().toISO(),
      fingerprintOf
    });
    if (svc.fingerprintOf === undefined) svc.fingerprintOf = fingerprintOf;
    if (svc.VersionError === undefined) svc.VersionError = domain.VersionError;
    if (svc.TRIGGERS === undefined) svc.TRIGGERS = domain.TRIGGERS;
    _version = svc;
  }
  return _version;
}
let _llmCuration = null;
function llmCuration() {
  if (!_llmCuration) {
    const domain = require('../domain/llm-curation/service');
    const LIVE_ENV = liveEnv();
    const svc = domain.createLlmCuration({
      store: require('../adapters/arangodb/llm-curation-store').createLlmCurationStore({
        getDb: (...args) => require('../../shared-lib/db-connection-service').getConnection(...args)
      }),
      logger,
      withSpan,
      modelCache: vllmModelCacheSvc(),
      resolveModelOverride: (...args) => modelConfigSvc().resolveModelOverride(...args),
      adaptiveChatCompletion: (...args) => adaptiveLlmCall().adaptiveChatCompletion(...args),
      composeIngestLabels: (...args) => ingestService().composeIngestLabels(...args),
      env: LIVE_ENV,
      now: () => Date.now()
    });
    // The shared vocabulary pair rode the legacy module view.
    if (svc.TYPE_ENUM === undefined) svc.TYPE_ENUM = domain.TYPE_ENUM;
    if (svc.NO_LABEL === undefined) svc.NO_LABEL = domain.NO_LABEL;
    _llmCuration = svc;
  }
  return _llmCuration;
}
let _pii = null;
function piiService() {
  if (!_pii) {
    const dbService = require('../../shared-lib/db-connection-service');
    const { aql } = require('arangojs');
    const { getMeter } = require('../../shared-lib/metrics');
    const { createPiiClient } = require('../adapters/pii/client');
    // The client builds LAZILY through a view: the deleted shim loaded it at
    // first member access, so suites that mock the host config without
    // piiService never saw the build. The view restores that shape.
    let _piiClient = null;
    const piiClient = new Proxy(
      {},
      {
        get(t, prop) {
          _piiClient = _piiClient || createPiiClient({ config: require('./config') });
          return _piiClient[prop];
        },
        has(t, prop) {
          _piiClient = _piiClient || createPiiClient({ config: require('./config') });
          return prop in _piiClient;
        }
      }
    );
    const ackCurrency = require('../adapters/arangodb/pii-ack-currency');
    const domain = require('../domain/pii/service');
    const { createJobRegistry } = require('./jobs/job-registry');
    const { createPiiStore } = require('../adapters/arangodb/pii-store');
    // NFR-P2: the ops counter — the recorder rides the meter no-op when
    // observability is off (the try/catch is INSIDE the injected fn).
    const meter = getMeter();
    const opsCounter = meter.createCounter('okf_pii_operations_total', {
      description: 'OKF PII scan/gate/version operations'
    });
    const recordOp = (operation, status) => {
      try {
        opsCounter.add(1, { operation, status });
      } catch {
        /* meter no-op when observability off */
      }
    };
    const store = createPiiStore({
      getDb: () => dbService.getConnection('default'),
      aql,
      // Injected: the lease vocabulary lives in the host layer (#2482).
      runLease: require('./http/lib/run-lease')
    });
    const svc = domain.createPiiService({
      store,
      createHash: require('node:crypto').createHash,
      randomUUID: () => require('node:crypto').randomUUID(),
      recordOp,
      isArangoNotFound: arangoErrors().isArangoNotFound,
      piiClient,
      ackCurrency,
      auditService: auditService(),
      conceptMeta: () => conceptMetaService(),
      bulkPiiJobs: createJobRegistry({
        prefix: 'bp',
        mintSuffix: () => require('node:crypto').randomUUID().slice(0, 6)
      }),
      // Bracket access is deliberate: the #1358 egress sweep harvests dotted
      // call sites and pins their base expression, and this forwarder has no
      // base of its own (the URL comes from the caller).
      docRepoClient: docRepoClient(),
      withSpan,
      logger,
      env: process.env,
      // The lease vocabulary (#2482) is a HOST module: the domain may not
      // import it, so the composition hands it over (injected whole).
      runLease: require('./http/lib/run-lease')
    });
    // The domain pures that rode the legacy module surface verbatim.
    if (svc.subtractAccepted === undefined) svc.subtractAccepted = domain.subtractAccepted;
    if (svc.getDocumentReference === undefined) svc.getDocumentReference = domain.getDocumentReference;
    if (svc.flattenFrontmatter === undefined) svc.flattenFrontmatter = domain.flattenFrontmatter;
    _pii = svc;
  }
  return _pii;
}

// ── D5k (#2711): the four mid shims compose FRESH (byte-parity to the
// deleted shims' build(); the getters call THESE now) — services/ ends at
// authz-resolver only (#2629 keeps its home).
let _conceptMeta = null;
function conceptMetaService() {
  if (!_conceptMeta) {
    const dbService = require('../../shared-lib/db-connection-service');
    const { createHash } = require('node:crypto');
    const { DateTime } = require('luxon');
    const { getMeter } = require('../../shared-lib/metrics');
    const { aql } = require('arangojs');
    const config = require('./config');
    const { createConceptMetaStore } = require('../adapters/arangodb/concept-meta-store');
    const domain = require('../domain/concept-meta/service');
    const vocabulary = require('../domain/repository/okf-vocabulary');
    // meter + recordOp (the legacy wiring, carried) — ONE per process.
    const opsCounter = getMeter().createCounter('okf_concepts_meta_operations_total', {
      description: 'OKF concepts-meta UPSERT operations (create/update)'
    });
    const recordOp = (operation, status) => {
      try {
        opsCounter.add(1, { operation, status });
      } catch {
        /* meter no-op when observability off */
      }
    };
    const { isArangoUniqueViolation, isArangoNotFound } = arangoErrors();
    const svc = domain.createConceptMetaService({
      store: createConceptMetaStore({ getDb: () => dbService.getConnection('default'), aql }),
      createHash,
      DateTime,
      withSpan,
      logger,
      modelCache: vllmModelCacheSvc(),
      parserService: parserService(),
      stringify: (...a) => require('../adapters/frontmatter/safe-frontmatter').stringify(...a),
      config,
      LIFECYCLE_STATUSES: vocabulary.STATUS_VALUES,
      ALL_TYPES: vocabulary.ALL_TYPES,
      CONTENT_TYPES: vocabulary.CONTENT_TYPES,
      STATUS_VALUES: vocabulary.STATUS_VALUES,
      isArangoUniqueViolation,
      isArangoNotFound,
      recordOp,
      graphNameForRepo: (repoId) => edgeSvc().graphNameForRepo(repoId),
      composeIngestLabels: (repoDoc, labels) => ingestService().composeIngestLabels(repoDoc, labels),
      validateConcept: (parsed) => conformanceService().validateConcept(parsed),
      adaptiveChatCompletion: (arg) => adaptiveLlmCall().adaptiveChatCompletion(arg),
      openAiChatUrl: (host) => require('../domain/model-config/llm-url').openAiChatUrl(host)
    });
    if (svc.DRAIN_CLAIM_RESET === undefined) svc.DRAIN_CLAIM_RESET = domain.DRAIN_CLAIM_RESET;
    if (svc.contentChangedSince === undefined) svc.contentChangedSince = domain.contentChangedSince;
    if (svc.dedupeLinksForStorage === undefined) svc.dedupeLinksForStorage = domain.dedupeLinksForStorage;
    if (svc.buildSummaryPrompt === undefined) svc.buildSummaryPrompt = domain.buildSummaryPrompt;
    if (svc.mergeFrontmatter === undefined) svc.mergeFrontmatter = domain.mergeFrontmatter;
    if (svc.deriveTitleFromBody === undefined) svc.deriveTitleFromBody = domain.deriveTitleFromBody;
    _conceptMeta = svc;
  }
  return _conceptMeta;
}
let _frontmatter = null;
function frontmatterService() {
  if (!_frontmatter) {
    const dbService = require('../../shared-lib/db-connection-service');
    const axios = require('axios');
    // Single source of truth for the tag ceilings — the SAME constants the
    // write path validates against.
    const { TAG_LIMITS } = require('./http/validators/repository-validator');
    const { createJobRegistry } = require('./jobs/job-registry');
    const { createFrontmatterStore } = require('../adapters/arangodb/frontmatter-store');
    const { createTeiEmbed } = require('../adapters/http/tei-embed');
    const domain = require('../domain/frontmatter/service');
    const { isRetriableUpstreamError } = require('../domain/model-config/llm-transient-errors');
    // The env-driven config block (the shim read it at module load; the
    // composer reads it at first composition — the same once-per-process).
    // David 2026-10-08: the vLLM endpoint is on a foreign host and DOES work
    // in this deployment; the base rule (env endpoint, else the compose
    // service) lives in ONE place with the provenance labels:
    // vllm-model-cache.deploymentVllmBase(). The embed service is also on a
    // foreign host — the compose fallback 'http://tei:80' is the local-mode
    // service name; TEI_EMBED_HOST still wins when explicitly set.
    const teiEmbedHost = process.env.TEI_EMBED_HOST || process.env.EMBEDDING_SERVICE_URL || 'http://tei:80';
    const embeddingDim = parseInt(process.env.EMBEDDING_DIM || '1024', 10);
    const validateBatchSize = Math.max(1, parseInt(process.env.OKF_FRONTMATTER_VALIDATE_BATCH_SIZE || '4', 10));
    const suggestPerLabelRows = parseInt(process.env.OKF_FRONTMATTER_PER_LABEL_ROWS || '4', 10);
    const sampleN = parseInt(process.env.OKF_FRONTMATTER_SAMPLE_N || '400', 10);
    const promptChars = parseInt(process.env.OKF_FRONTMATTER_PROMPT_CHARS || '20000', 10);
    const validateSamplePct = parseFloat(process.env.OKF_FRONTMATTER_VALIDATE_SAMPLE_PCT || '0.1');
    const inconsistencyThreshold = parseFloat(process.env.OKF_FRONTMATTER_INCONSISTENCY_THRESHOLD || '0.3');
    const svc = domain.createFrontmatterService({
      store: createFrontmatterStore({ getDb: () => dbService.getConnection('default') }),
      postEmbed: createTeiEmbed({ axiosImpl: axios }).postEmbed,
      withSpan,
      logger,
      modelCache: vllmModelCacheSvc(),
      resolveModelOverride: (arg) => modelConfigSvc().resolveModelOverride(arg),
      openAiChatUrl: (host) => require('../domain/model-config/llm-url').openAiChatUrl(host),
      adaptiveChatCompletion: (arg) => adaptiveLlmCall().adaptiveChatCompletion(arg),
      isRetriableUpstreamError,
      createJobRegistry: (opts) =>
        createJobRegistry({ ...opts, mintSuffix: () => require('node:crypto').randomUUID().slice(0, 6) }),
      TAG_LIMITS,
      env: process.env,
      teiEmbedHost,
      embeddingDim,
      validateBatchSize,
      suggestPerLabelRows,
      sampleN,
      promptChars,
      validateSamplePct,
      inconsistencyThreshold
    });
    for (const k of [
      'FrontmatterError',
      'frontmatterToHeadText',
      'extractJson',
      'parseLlmJson',
      'averageVectors',
      'combinePerFieldVectors',
      'FRONTMATTER_COLLECTION',
      'FRONTMATTER_SUMMARY_COLLECTION',
      'FIELD_RANGES',
      '_internals'
    ]) {
      if (svc[k] === undefined) svc[k] = domain[k];
    }
    _frontmatter = svc;
  }
  return _frontmatter;
}
let _crawlConversion = null;
function crawlConversionService() {
  if (!_crawlConversion) {
    const dbService = require('../../shared-lib/db-connection-service');
    const { authedAxios } = serviceTokenSvc();
    const config = require('./config');
    const identity = require('../domain/repository/crawl-identity');
    const domain = require('../domain/crawl-conversion/service');
    // The CONVERSION-RUNTIME state (the in-process registry, the FIFO
    // semaphore, the once-per-process sweep latch) lives in its domain
    // module; composition builds ONE instance per process (the memo below).
    const runtime = require('../domain/crawl-conversion/runtime').createConversionRuntime({
      env: liveEnv(),
      logger
    });
    const { createCrawlConversionStore } = require('../adapters/arangodb/crawl-conversion-store');
    const { createCrawlSourceStream } = require('../adapters/crawl/source-stream');
    const { createDocRepoClient } = require('../adapters/doc-repo/client');
    // The RAW runtime primitives are injected under reserveConversion/
    // releaseConversion: the #2482 lease wraps (stamp at claim, release +
    // idle-stop) live INSIDE the domain factory, so every consumer gets the
    // leased reservation and a second wiring cannot un-lease a conversion
    // (review round #3072 — altitude fix).
    const svc = domain.createCrawlConversionService({
      store: createCrawlConversionStore({ getDb: () => dbService.getConnection('default') }),
      stream: createCrawlSourceStream({ authedAxios, config }),
      docRepo: createDocRepoClient({ authedAxios, config }),
      // The per-file doc-repo stamps (issue #1791): the same PATCH leg the
      // documents path uses for okf_repo_id (+ the restriction snapshot).
      sourceHttp: require('../adapters/doc-repo/producer-source').createProducerSource({
        authedAxios,
        config,
        logger
      }),
      ingest: ingestService(),
      identity,
      logger,
      withSpan,
      dlog: runtime.dlog,
      reserveConversion: runtime.reserveConversion,
      releaseConversion: runtime.releaseConversion,
      acquireSlot: runtime.acquireSlot,
      releaseSlot: runtime.releaseSlot,
      slotStats: runtime.slotStats,
      claimSweep: runtime.claimSweep,
      releaseSweep: runtime.releaseSweep,
      heldRuns: runtime.heldRuns,
      // The lease vocabulary (#2482) is a HOST module: the domain may not
      // import it, so the composition hands it over (injected whole — never
      // destructured — so a caller's spy lands on the live binding).
      runLease: require('./http/lib/run-lease'),
      // The #1744 content claims (#3400): the same per-process registry the
      // documents path claims through — the crawl start claims its source's
      // file id + content hash to close the gate's check-then-act window.
      claims: contentClaims(),
      maxSourceBytes: runtime.maxSourceBytes,
      config
    });
    if (svc.TERMINAL_STATES === undefined) svc.TERMINAL_STATES = domain.TERMINAL_STATES;
    if (svc.MODE_A_SOURCE_LIMIT_BYTES === undefined) svc.MODE_A_SOURCE_LIMIT_BYTES = domain.MODE_A_SOURCE_LIMIT_BYTES;
    if (svc.sanitizeCrawlBody === undefined) svc.sanitizeCrawlBody = domain.sanitizeCrawlBody;
    if (svc.failedConversionRecord === undefined) svc.failedConversionRecord = domain.failedConversionRecord;
    if (svc.isTerminal === undefined) svc.isTerminal = domain.isTerminal;
    if (svc.live === undefined) svc.live = runtime.live;
    // reserveConversion/releaseConversion need no surface backfill: the
    // domain factory owns the #2482 lease wraps and returns them wrapped.
    if (svc.acquireSlot === undefined) svc.acquireSlot = runtime.acquireSlot;
    if (svc.releaseSlot === undefined) svc.releaseSlot = runtime.releaseSlot;
    if (svc.maxSourceBytesFromEnv === undefined) svc.maxSourceBytesFromEnv = runtime.maxSourceBytes;
    if (svc.deriveTitleFromUrl === undefined) svc.deriveTitleFromUrl = identity.deriveTitleFromUrl;
    if (svc.deriveTitleFromBody === undefined) svc.deriveTitleFromBody = identity.deriveTitleFromBody;
    if (svc.cleanTitle === undefined) svc.cleanTitle = identity.cleanTitle;
    if (svc.conceptPathForUrl === undefined) svc.conceptPathForUrl = identity.conceptPathForUrl;
    _crawlConversion = svc;
  }
  return _crawlConversion;
}
let _ingest = null;
function ingestService() {
  if (!_ingest) {
    const config = require('./config');
    const dbService = require('../../shared-lib/db-connection-service');
    const { getMeter } = require('../../shared-lib/metrics');
    const { aql } = require('arangojs');
    const { stringify } = require('../adapters/frontmatter/safe-frontmatter');
    const {
      conceptPathForUrl,
      deriveTitleFromUrl,
      deriveTitleFromBody,
      cleanTitle
    } = require('../domain/repository/crawl-identity');
    const { slugify: slugSSOT } = require('../domain/repository/slug');
    const { splitConceptBody, partPath } = require('../domain/concept-split/concept-splitter');
    const domain = require('../domain/ingest/service');
    const { createIngestStore } = require('../adapters/arangodb/ingest-store');
    const { createZipIntake } = require('../adapters/zip/zip-intake');
    // !1081 — 1000 (the full rationale rode the deleted shim's header; the
    // cap is checked AFTER the document-ceiling split). It is NOT a safety
    // limit on its own: the bounds that protect the machine are the
    // per-concept doc ceiling and the lane caps.
    const DEFAULT_MAX_CONCEPTS = 1000;
    const ENQUEUE_TIMEOUT_MS = 30000; // 4f cap — never hang the request on doc-repo
    // Decompressed size cap (zip-bomb guard). 256 MiB keeps the guard doing
    // its actual job (stopping a decompression bomb) while admitting ordinary
    // large corpora. A bomb guard, NOT a capacity knob.
    const DEFAULT_MAX_ZIP_BYTES = 268435456; // 256 MiB decompressed cap
    const opsCounter = getMeter().createCounter('okf_ingest_operations_total', {
      description: 'OKF orchestrator import operations'
    });
    const recordOp = (operation, status) => {
      try {
        opsCounter.add(1, { operation, status });
      } catch {
        /* meter no-op when observability off */
      }
    };
    /** OKF_INGEST_MAX_CONCEPTS resolver shared by the controller pre-check and
     * the service cap (a garbage env value falls back to the default). */
    function maxConceptsFromEnv() {
      const parsed = parseInt(process.env.OKF_INGEST_MAX_CONCEPTS || '', 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_CONCEPTS;
    }
    /** Decompressed zip size cap (zip-bomb guard). */
    function maxZipBytesFromEnv() {
      const parsed = parseInt(process.env.OKF_INGEST_MAX_ZIP_BYTES || '', 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_ZIP_BYTES;
    }
    /** Slugify a title (or name) into a stable path component. ASCII-fold
     * (the #1190 SSOT's only folding consumer), lowercase, non-alphanum → '-'.
     * May return '' for non-Latin input — uniquifySlug() handles that. */
    const slugify = (value) => slugSSOT(value, { fold: true });
    /** IMPORT CONCURRENCY (perf, David 2026-09-05): the fallback stays 1
     * while the DEPLOYMENT default is 4 (compose / env / env.j2 / docs,
     * !1080) — deliberately different surfaces. Raising the fallback to 4
     * was TRIED and REVERTED: import-links-integration.test.js fails at 4
     * lanes against a mock DB. Sequential is also the safer behaviour for
     * anything running okf-server outside compose. */
    function importConcurrency() {
      const parsed = parseInt(process.env.OKF_IMPORT_CONCURRENCY || '', 10);
      return Math.min(Math.max(Number.isFinite(parsed) && parsed > 0 ? parsed : 1, 1), 16);
    }
    const svc = domain.createIngestService({
      store: createIngestStore({ getDb: () => dbService.getConnection('default'), aql }),
      parseZip: createZipIntake().parseZipEntries,
      parserService: parserService(),
      conformanceService: conformanceService(),
      conceptMetaService: conceptMetaService(),
      piiService: piiService(),
      repositoryService: repoService(),
      typeInference: typeInference(),
      auditService: auditService(),
      workingGraphName: graphLifecycleService().workingGraphName,
      llmCuration: () => llmCuration(),
      crawlIdentity: { conceptPathForUrl, deriveTitleFromUrl, deriveTitleFromBody, cleanTitle },
      slugify,
      splitConceptBody,
      partPath,
      maxConceptDocChars: ceilingService().maxConceptDocChars,
      conceptTooLargeError: ceilingService().conceptTooLargeError,
      stringify,
      runPool: require('../domain/run-pool').runPool,
      recordOp,
      withSpan,
      logger,
      config,
      crawlHelpers: {
        failedConversionRecord: (...a) => crawlConversionService().failedConversionRecord(...a),
        // The whole conversion vocabulary the domain reaches (#2482 waves):
        // the durable close (with its arm), the foreign-close warning, and
        // the zip-run registry.
        closeConversionDurably: (...a) => crawlConversionService().closeConversionDurably(...a),
        warnForeignClose: (...a) => crawlConversionService().warnForeignClose(...a),
        beginZipRun: (repoId) => crawlConversionService().beginZipRun(repoId),
        endZipRun: (run) => crawlConversionService().endZipRun(run)
      },
      maxConceptsFromEnv,
      maxZipBytesFromEnv,
      importConcurrency,
      piiWebConcurrency: () => process.env.PII_WEB_CONCURRENCY,
      enqueueTimeoutMs: ENQUEUE_TIMEOUT_MS,
      docRepoClient: docRepoClient(),
      cores: require('os').cpus().length
    });
    for (const [k, v] of [
      ['IngestError', domain.IngestError],
      ['deriveAclLabels', domain.deriveAclLabels],
      ['findDuplicateEntryNames', domain.findDuplicateEntryNames],
      ['maxConceptsFromEnv', maxConceptsFromEnv],
      ['maxZipBytesFromEnv', maxZipBytesFromEnv],
      ['maxConceptDocChars', ceilingService().maxConceptDocChars],
      ['partPath', partPath]
    ]) {
      if (svc[k] === undefined) svc[k] = v;
    }
    _ingest = svc;
  }
  return _ingest;
}

let _holders = null;
function buildHolders() {
  if (_holders) return _holders;
  _holders = createAccessHolders({
    directory: {
      usersWithAttribute: keycloakAccessService().usersWithAttribute,
      roleMembers: keycloakAccessService().roleMembers
    },
    logger,
    clockNow: () => Date.now()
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
    const { getServedWindow, deploymentVllmBase, credentialForBase, coerceWindow, ttlSeconds } = vllmModelCacheSvc();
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
    Object.assign(_ceiling, {
      CEILING_SOURCES: require('../domain/concept-ceiling/service').CEILING_SOURCES,
      DEFAULT_MAX_CONCEPT_DOC_CHARS: require('../domain/concept-ceiling/service').DEFAULT_MAX_CONCEPT_DOC_CHARS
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
    const { createJobRegistry } = require('./jobs/job-registry');
    const { createConceptDedup } = require('../domain/concept-dedup/service');
    const { createConceptDedupStore } = require('../adapters/arangodb/concept-dedup-store');
    _dedup = createConceptDedup({
      store: createConceptDedupStore({
        getDb: () => dbService.getConnection('default'),
        eligibleRow: require('./http/lib/eligible-row').ELIGIBLE_ROW
      }),
      // #2481: doc-backed so a poll on a second replica reads the job.
      jobs: createJobRegistry({
        prefix: 'dd',
        db: () => dbService.getConnection('default'),
        mintSuffix: () => require('node:crypto').randomUUID().slice(0, 6)
      }),
      nearDupFinder: validationService().findNearDuplicateGroupsDetailed,
      // The corpus evidence pair (#2694): both from the validation domain.
      listEligibleIds: validationService().listEligibleIds,
      gradeLoad: validationService().gradeLoad,
      deleteConcept: (...args) => ingestService().deleteConcept(...args),
      audit: auditService(),
      logger,
      withSpan,
      sha256Hex: (s) => nodeCrypto.createHash('sha256').update(s).digest('hex'),
      clockNow: () => new Date()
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
    evaluationContextService: evaluationContextService(),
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
    evalCtxService: evaluationContextService(),
    scopeAuthz: scopeAuthz()
  });
}

function createAccessController() {
  return require('./http/controllers/access-controller')({
    keycloakAccess: keycloakAccessService(),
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
  get routeKnobs() {
    return routeKnobsService();
  },
  get ragasAttributionService() {
    return ragasAttributionService();
  },
  get pairingService() {
    return evaluationPairingService();
  },
  get keycloakAccess() {
    return keycloakAccessService();
  },
  get headTestService() {
    return headTestService();
  },
  get evaluationContextService() {
    return evaluationContextService();
  },
  get repositoryController() {
    return repositoryController();
  },
  get evaluationContextController() {
    return evaluationContextController();
  },

  // ── D5e (#2711): the host-rewiring getters — the seven host files
  // (ingestWorker, require-scope, internal/model-config/retrieval-config
  // controllers, okf-routes, the republish script) ride THESE instead of
  // requiring the staying shims directly. Each returns the shim MODULE
  // OBJECT (the composed singleton with its write-through proxy), so the
  // consumers' jest.mock seams keep landing. The accessors retire in the
  // dissolution waves that follow.
  get auditService() {
    return auditService();
  },
  get scopeAuthz() {
    return scopeAuthz();
  },
  get serviceToken() {
    return serviceTokenSvc();
  },
  get conceptMetaService() {
    return conceptMetaService();
  },
  get edgeService() {
    return edgeSvc();
  },
  get modelConfigService() {
    return modelConfigSvc();
  },
  get retrievalConfigService() {
    return retrievalConfigSvc();
  },
  get arangoErrors() {
    return arangoErrors();
  },
  get graphLifecycleService() {
    return graphLifecycleService();
  },
  get lifecycleService() {
    return lifecycleService();
  },
  get frontmatterService() {
    return frontmatterService();
  },
  get safeFrontmatter() {
    return safeFrontmatterSvc();
  },
  get aclGate() {
    return aclGate();
  },
  get docRepoClient() {
    return docRepoClient();
  },
  get bundleExportService() {
    return bundleExportService();
  },
  get typeInference() {
    return typeInference();
  },
  get versionService() {
    return versionService();
  },
  get ingestService() {
    return ingestService();
  },
  get conformanceService() {
    return conformanceService();
  },
  get parserService() {
    return parserService();
  },
  get repositoryService() {
    return repoService();
  },
  get vllmModelCache() {
    return vllmModelCacheSvc();
  },
  get adaptiveLlmCall() {
    return adaptiveLlmCall();
  },
  get piiService() {
    return piiService();
  },
  get repoService() {
    return repoService();
  },
  get llmCuration() {
    return llmCuration();
  },
  get crawlConversionService() {
    return crawlConversionService();
  },
  get contentClaims() {
    return contentClaims();
  },
  get graphRetractService() {
    return graphRetractSvc();
  },
  get backingFileService() {
    return backingFileSvc();
  },
  createRepositoryController
};
