'use strict';

// Lazy Proxy shim at the LEGACY path (MR 4p, #2711) — the 15th slice of the
// hexagonal carry-over. The topic-link AUTHORING hexagon lives in
// src/domain/topic-link + src/adapters; this file is the composition root
// the legacy consumers keep requiring. Doctrine (14 prior slices): lazy
// then-guard, write-through MUTABLE STATIC_VALUES, ownKeys dedupe, gOPD
// VALUE descriptors, NO bind in the get trap.

const STATIC_VALUES = {};
let cached = null;
const promote = (name) =>
  function () {
    const { svc } = build();
    return svc[name].apply(svc, arguments);
  };

function build() {
  if (cached) return cached;
  const dbService = require('../shared-lib/db-connection-service');
  const { logger } = require('../shared-lib/logger');
  const { withSpan } = require('../shared-lib/tracing');
  const { parsePositiveInt } = require('../shared-lib/validation-utils');
  const { runPool } = require('../src/domain/run-pool');
  const { writeAudit } = require('./audit-service');
  const modelCache = require('./vllm-model-cache');
  const { AsyncJobGate } = require('../src/domain/import/async-job-gate');
  const { createTopicLinkStore } = require('../src/adapters/arangodb/topic-link-store');
  const domain = require('../src/domain/topic-link/service');

  // The lease holder — computed ONCE per process and injected AND exported
  // as the SAME string (the identity contract the suite pins).
  const INSTANCE_ID = require('os').hostname();
  // The in-process reservation gate — ONE instance per process (the check-
  // then-set race the gate module exists to close).
  const runGate = new AsyncJobGate();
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
    instanceId: INSTANCE_ID,
    runGate,
    runPool,
    writeAudit,
    withSpan,
    logger,
    modelCache,
    conceptMeta: () => require('./concept-meta-service'),
    adaptiveChatCompletion: (...a) => require('./adaptive-llm-call').adaptiveChatCompletion(...a),
    openAiChatUrl: (...a) => require('../src/domain/model-config/llm-url').openAiChatUrl(...a),
    env: process.env,
    knobs
  });

  // The legacy export surface — every name the module exported before the
  // slice. Values resolve through the built service (the instance id from
  // the composition root).
  Object.assign(STATIC_VALUES, {
    LINK_TYPES: domain.LINK_TYPES,
    RUN_STATE_AQL: domain.RUN_STATE_AQL,
    LEASE_TAKE_AQL: domain.LEASE_TAKE_AQL,
    LEASE_REFRESH_AQL: domain.LEASE_REFRESH_AQL,
    LEASE_RELEASE_AQL: domain.LEASE_RELEASE_AQL,
    REPOS_COLLECTION: domain.REPOS_COLLECTION,
    INSTANCE_ID,
    authorRepoTopicLinks: promote('authorRepoTopicLinks'),
    authorRepoTopicLinksGuarded: promote('authorRepoTopicLinksGuarded'),
    startTopicLinkRun: promote('startTopicLinkRun'),
    getTopicLinkRunState: promote('getTopicLinkRunState'),
    buildNeighborIndex: domain.buildNeighborIndex,
    buildReduceIndex: domain.buildReduceIndex,
    buildLinkMapPrompt: domain.buildLinkMapPrompt,
    buildBatches: domain.buildBatches,
    resolveHandle: domain.resolveHandle,
    reduceProposals: domain.reduceProposals,
    tokensFor: domain.tokensFor,
    norm: domain.norm,
    enabled: promote('enabled'),
    batchKey: promote('batchKey'),
    emptyCursor: domain.emptyCursor,
    normalizeCursor: domain.normalizeCursor,
    batchesToSkip: promote('batchesToSkip'),
    advanceCursor: domain.advanceCursor
  });
  cached = { svc };
  return cached;
}

const proxy = new Proxy(
  {},
  {
    get(target, prop) {
      if (prop === 'util.inspect.custom' || prop === '__esModule') return undefined;
      build();
      if (prop in STATIC_VALUES) return STATIC_VALUES[prop];
      const { svc } = cached;
      if (prop in svc) return svc[prop];
      return undefined;
    },
    has(target, prop) {
      build();
      if (prop in STATIC_VALUES) return true;
      return prop in cached.svc;
    },
    ownKeys() {
      build();
      return [...new Set([...Reflect.ownKeys(STATIC_VALUES), ...Reflect.ownKeys(cached.svc)])];
    },
    getOwnPropertyDescriptor(target, prop) {
      build();
      if (prop in STATIC_VALUES) {
        return { value: STATIC_VALUES[prop], writable: true, enumerable: true, configurable: true };
      }
      if (cached && prop in cached.svc) {
        return { value: cached.svc[prop], writable: true, enumerable: true, configurable: true };
      }
      return undefined;
    }
  }
);
module.exports = proxy;
