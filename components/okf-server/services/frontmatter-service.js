'use strict';

// services/frontmatter-service.js — the INTERIM wiring shim (MR 4n of the
// hexagonal carry-over, #2711). ZERO policy and zero AQL live here: the
// suggest/validate/embed pipeline, the vectorized head, the #2619 JSON
// salvage and the repo-doc reads all live in the domain; every storage
// effect crosses the frontmatter-store port; the /embed wire crosses the
// tei-embed adapter; the chat thunks (model-config override, llm-url,
// adaptive-llm-call), the classifier, the job registry, the tag ceilings,
// axios/dbService/logger/tracing and the env knobs are this shim wiring.
// The chat thunks stay LAZY (jest.mock of their paths must bind at call
// time; model-config-service also requires sibling services).

const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const axios = require('axios');
// Single source of truth for the tag ceilings — the SAME constants the write
// path validates against. See the domain cap() definition for why the
// suggester cannot be allowed to exceed them.
const { TAG_LIMITS } = require('../src/host/http/validators/repository-validator');
const { createJobRegistry } = require('../src/host/jobs/job-registry');

// ---------- Config (env-driven; env vars match the docker-compose template) ----------
//
// David 2026-10-08: the vLLM endpoint is on a foreign host and DOES work
// in this deployment; the previous hard-coded default
// 'http://vllm-llm-served:8000' was a Swarm service name that doesn't
// resolve in the local build (and the local GPU services are scaled to
// 0 anyway per local_build_patches.md). Read the same VLLM_ENDPOINT
// variable the existing okf-server curation engine (line 705 of
// docker-compose.yaml) and the dataprep/embedding/reranker OPEA services
// use — it resolves to the remote GPU URL in this deployment
// (https://ai.assembly.govstack.global/llm) and to a local service
// fallback (http://vllm:8000) when no GPU_NODE_HOST is configured. This
// is the project-wide convention (per feedback_cloud-deploy-defaults:
// env defaults must work for local Docker AND cloud Ansible, not one or
// the other).
// The base rule (env endpoint, else the compose service) lives in ONE place
// with the provenance labels: vllm-model-cache.deploymentVllmBase().
const modelCache = require('./vllm-model-cache');
// The chat model id is NOT defaulted here — it is resolved per call under
// the !631 discovery policy (services/vllm-model-cache.js): explicit pick >
// env pin (VLLM_LLM_MODEL_ID / VLLM_MODEL_ID) > /v1/models discovery >
// loud ModelDiscoveryError. The old hardcoded fallback named a model the
// endpoint may not serve (#1181).

// David 2026-10-08 (sequence of three): the embed service is also on a
// foreign host. The previous default 'http://embedding-tei:80' is a
// Compose service name that does not resolve in this local build
// (GPU/TEI services scaled to 0 per local_build_patches.md). Read the
// same EMBEDDING_SERVICE_URL the OPEA retriever / chatqna / embedding
// services use (docker-compose.yaml:1204, 1348, 1515). The compose
// fallback 'http://tei:80' is the local-mode service name; the remote
// URL is the same env var. Back-compat: TEI_EMBED_HOST still wins
// when explicitly set.
const TEI_EMBED_HOST = process.env.TEI_EMBED_HOST || process.env.EMBEDDING_SERVICE_URL || 'http://tei:80';
const EMBEDDING_DIM = parseInt(process.env.EMBEDDING_DIM || '1024', 10);

const OKF_FRONTMATTER_VALIDATE_BATCH_SIZE = Math.max(
  1,
  parseInt(process.env.OKF_FRONTMATTER_VALIDATE_BATCH_SIZE || '4', 10)
);
// 1-8g-n (David 2026-10-11: "why is the budget 20 rows... the resultant
// labels would hardly describe a 900 topic repository adequately" / "can we
// make it dynamic"): the flat 20 was sized when repos held 5-20 concepts.
// Concept COUNT does not discriminate real repos (Indonesia 999 concepts /
// 7 labels vs www-gov-uk 997 / 24 — nearly identical size, very different
// subject surface). The dimension that matters is the LABEL SURFACE, so the
// sample is spent ROUND-ROBIN across labels until the prompt budget is full:
//
//   rows = fill(labels, per-label cap) subject to (a) a per-label ceiling, so
//   no single label dominates, and (b) the prompt character budget, so a
//   wide repo simply gets a wider prompt — still ONE call.
//
// The two knobs are safety rails, not the policy. Their VALUES are set from
// a MEASURED latency budget, not guessed: the endpoint is SYNCHRONOUS and the
// gateway caps at 60s, so we keep the prompt in the range where one call
// returns comfortably. Measured 2026-10-11 against the live vLLM: 30KB of
// prompt took 25.7s (finish_reason 'length'), so the ceiling here is ~20KB
// (~15-17s) — a 5x improvement on the old 20-row/6KB prompt while staying
// well inside the timeout. Going wider needs the async (202+poll) treatment
// the suite generator already uses; that is the queued follow-up.
const SUGGEST_PER_LABEL_ROWS = parseInt(process.env.OKF_FRONTMATTER_PER_LABEL_ROWS || '4', 10);
const OKF_FRONTMATTER_PROMPT_CHARS = parseInt(process.env.OKF_FRONTMATTER_PROMPT_CHARS || '20000', 10);
const OKF_FRONTMATTER_VALIDATE_SAMPLE_PCT = parseFloat(process.env.OKF_FRONTMATTER_VALIDATE_SAMPLE_PCT || '0.1');
const OKF_FRONTMATTER_INCONSISTENCY_THRESHOLD = parseFloat(
  process.env.OKF_FRONTMATTER_INCONSISTENCY_THRESHOLD || '0.3'
);

// ONE identity: the pure vocabulary and the primitives live in the domain
// module; the shim re-exports the SAME objects.
const {
  createFrontmatterService,
  FrontmatterError,
  frontmatterToHeadText,
  extractJson,
  parseLlmJson,
  averageVectors,
  combinePerFieldVectors,
  FRONTMATTER_COLLECTION,
  FRONTMATTER_SUMMARY_COLLECTION,
  FIELD_RANGES,
  DEFAULT_SAMPLE_N,
  _internals
} = require('../src/domain/frontmatter/service');

// The operator knob's default is the domain's own constant (#3035) — one home
// for the number the docs name.
const OKF_FRONTMATTER_SAMPLE_N = parseInt(process.env.OKF_FRONTMATTER_SAMPLE_N || String(DEFAULT_SAMPLE_N), 10);

// The transient-failure classifier (which upstream errors deserve another
// attempt) is shared with the model-discovery probe — one home in
// src/domain/model-config/llm-transient-errors.js.
const { isRetriableUpstreamError } = require('../src/domain/model-config/llm-transient-errors');

const STATICS = new Set([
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
]);

// One MUTABLE store backing every static — jest.spyOn installs through
// the write-through set/defineProperty traps (the MR4c semantics,
// extended to statics). head-test-service DESTRUCTURES
// averageVectors/combinePerFieldVectors at module load — these are EAGER,
// never lazy-resolved.
function resolveStatic(prop) {
  return STATIC_VALUES[prop];
}
const STATIC_VALUES = {
  FrontmatterError,
  frontmatterToHeadText,
  extractJson,
  parseLlmJson,
  averageVectors,
  combinePerFieldVectors,
  FRONTMATTER_COLLECTION,
  FRONTMATTER_SUMMARY_COLLECTION,
  FIELD_RANGES,
  _internals
};

let _svc = null;
function build() {
  if (_svc) return _svc;
  const { createFrontmatterStore } = require('../src/adapters/arangodb/frontmatter-store');
  const { createTeiEmbed } = require('../src/adapters/http/tei-embed');
  _svc = createFrontmatterService({
    store: createFrontmatterStore({ getDb: () => dbService.getConnection('default') }),
    postEmbed: createTeiEmbed({ axiosImpl: axios }).postEmbed,
    withSpan,
    logger,
    modelCache,
    resolveModelOverride: (arg) => require('./model-config-service').resolveModelOverride(arg),
    openAiChatUrl: (host) => require('../src/domain/model-config/llm-url').openAiChatUrl(host),
    adaptiveChatCompletion: (arg) => require('./adaptive-llm-call').adaptiveChatCompletion(arg),
    isRetriableUpstreamError,
    // #2481: the registry is backed by the job DOC in ArangoDB, so a poll on
    // a second replica reads the same job instead of 404ing; the doc handle
    // resolves lazily (the service's db connection is async).
    createJobRegistry: (opts) =>
      createJobRegistry({
        ...opts,
        db: () => dbService.getConnection(),
        mintSuffix: () => require('node:crypto').randomUUID().slice(0, 6)
      }),
    TAG_LIMITS,
    env: process.env,
    teiEmbedHost: TEI_EMBED_HOST,
    embeddingDim: EMBEDDING_DIM,
    validateBatchSize: OKF_FRONTMATTER_VALIDATE_BATCH_SIZE,
    suggestPerLabelRows: SUGGEST_PER_LABEL_ROWS,
    sampleN: OKF_FRONTMATTER_SAMPLE_N,
    promptChars: OKF_FRONTMATTER_PROMPT_CHARS,
    validateSamplePct: OKF_FRONTMATTER_VALIDATE_SAMPLE_PCT,
    inconsistencyThreshold: OKF_FRONTMATTER_INCONSISTENCY_THRESHOLD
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
