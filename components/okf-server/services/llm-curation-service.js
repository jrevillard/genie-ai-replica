'use strict';

// Lazy Proxy shim at the LEGACY path (giant wave L15, #2711) — the
// curation pass's DOMAIN factory lives in
// src/domain/llm-curation/service.js; the full design commentary
// follows, verbatim from the pre-move module.
//
/**
 * services/llm-curation-service.js
 *
 * OKF import-time curation engine — Stage-1 fix D-B (issue #980) and the
 * autocorrect PROPOSE endpoint (D-L, issue #990). David's acceptance bar:
 * LLM-assisted must be far more accurate and complete than heuristics —
 * a real KH-L2 label auto-assigned per concept (bounded to the repo's
 * Subject Area), a proper type, and a description — slower is acceptable,
 * progress must be visible, and every decision must be logged
 * (spans + INFO decisions + OKF_CONVERSION_DEBUG transcripts).
 *
 * Contract:
 *   classification 'heuristics' -> zero LLM calls (labels stay a visible gap).
 *   classification 'llm'        -> LLM classifies type (TAXONOMY ALWAYS:
 *                                  clobbered), labels, describes every concept.
 *   classification 'hybrid'     -> heuristics type kept; LLM reviews only
 *                                  absent/'topic' placeholder types; LLM
 *                                  labels + describes everything.
 *   Fail-soft: any LLM failure degrades that concept to heuristics with
 *   curation.resolved_by='llm-error' — import NEVER blocks on the LLM.
 *   Bounded labels: a proposed label must be in the Subject Area's L2 list
 *   (or 'no_label') — the LLM can never invent knowledge-hierarchy entries.
 *
 * KH source of truth: `serviceCategories` (L1, nameEN) + `services`
 * (L2, categoryId). The repo's Subject Area is its `domain`, matched to L1
 * by slugified nameEN (verified live: domain 'Indonesia' -> L1 'Indonesia'
 * -> services History/Culture/Politics/...).
 */
//
// Doctrine (24 prior slices): lazy then-guard, write-through MUTABLE
// STATIC_VALUES (the shared vocabulary pair, read from the domain
// module), ownKeys dedupe, gOPD VALUE descriptors, NO bind in the get
// trap — and ONE composed instance per process. The world injects at
// first touch: the DB connection (per-call thunk — a jest.mock or a
// spy of the shared driver binds), the logger, withSpan, the
// model-cache shim view, and the three lazy call-time thunks
// (model-config override, adaptive chat call, ingest label composer —
// jest.mock of those paths binds at call time, and the ingest thunk
// breaks the documented cycle exactly as the house style did). The env
// injects as a LIVE VIEW over process.env (suites may replace it
// wholesale); the clock is a live thunk.

const domain = require('../src/domain/llm-curation/service');
const STATIC_VALUES = {
  TYPE_ENUM: domain.TYPE_ENUM,
  NO_LABEL: domain.NO_LABEL
};
let cached = null;
const promote = (name) =>
  function () {
    const { svc } = build();
    return svc[name].apply(svc, arguments);
  };

function build() {
  if (cached) return cached;
  const { logger } = require('../shared-lib/logger');
  const { withSpan } = require('../shared-lib/tracing');
  const { createLlmCuration } = require('../src/domain/llm-curation/service');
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
  const svc = createLlmCuration({
    getDb: (...args) => require('../shared-lib/db-connection-service').getConnection(...args),
    logger,
    withSpan,
    modelCache: require('../src/host/composition').vllmModelCache,
    resolveModelOverride: (...args) =>
      require('../src/host/composition').modelConfigService.resolveModelOverride(...args),
    adaptiveChatCompletion: (...args) =>
      require('../src/host/composition').adaptiveLlmCall.adaptiveChatCompletion(...args),
    composeIngestLabels: (...args) => require('../src/host/composition').ingestService.composeIngestLabels(...args),
    env: LIVE_ENV,
    now: () => Date.now()
  });
  Object.assign(STATIC_VALUES, {
    resolveAreaContext: promote('resolveAreaContext'),
    curateRepoConcepts: promote('curateRepoConcepts'),
    proposeFrontmatter: promote('proposeFrontmatter'),
    proposeLinks: promote('proposeLinks'),
    parseCurationResponse: promote('parseCurationResponse'),
    buildCurationPrompt: promote('buildCurationPrompt')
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
    set(target, prop, value) {
      // write-through: jest.spyOn / manual rewrites land in STATIC_VALUES so
      // later reads see them.
      build();
      STATIC_VALUES[prop] = value;
      return true;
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
