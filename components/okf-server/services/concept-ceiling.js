'use strict';

// Lazy Proxy shim at the LEGACY path (leaf wave L6, #2711) — the ceiling's
// DOMAIN factory lives in src/domain/concept-ceiling/service.js; the full
// design commentary follows, verbatim from the pre-move module.
//
// concept-ceiling — the SINGLE authority on the maximum size of one concept
// document (the plan's §4: "compute it once … rather than letting each service
// derive independently — two derivations are two things to drift").
//
// Contextual Retrieval truncates a document's context to a budget derived from
// the serving model's window; a document larger than that budget has its deep
// chunks embedded against a description of its start. The ceiling is the same
// number, so "over the ceiling" and "will be truncated" are the same condition
// — which is why the remedy is to split rather than discover the truncation at
// query time.
//
// 250000 is sized for the default 65536-token window. MEASURED 2026-11-06 in
// the running container: the derived per-chunk document-context budget on that
// window is ~219 700 characters (254 prompt + 2106 batch + 8192 output tokens
// reserved), so a concept AT the ceiling has its document context truncated.
// The gap is tracked as #1588: the ceiling is a STATIC literal and the budget
// is DISCOVERED at runtime, so no config-validator check can keep them in
// step — only an operator can, by hand, against the window their endpoint
// actually serves.
//
// #1205 (2026-11-16, ruling: SELF-DISCOVERY) closes that gap: the ceiling is
// now DERIVED from the serving-model window the SAME endpoint dataprep reads
// (/v1/models, cached, stale-served), so the number is right on every
// deployment instead of right on one. The derivation lives in
// services/contextual-budget-mirror.js (dataprep's formula, mirrored and
// pinned by a config-validator check) and the window comes from
// services/llm-window.js (dataprep's discovery tiers, mirrored).
//
// WHY THIS IS A SEPARATE MODULE (2026-11-06): the ceiling was read from
// `process.env` inside ingest-service, so the two OTHER paths that must
// enforce it — the editor save (repository-controller) and the publish gate
// (lifecycle-service) — had no way to reach the same number without importing
// the whole import service (and with it a cycle: ingest-service ⇄ concept-meta-
// service). One module, one reader, one number.
//
// Doctrine (22 prior slices): lazy then-guard, write-through MUTABLE
// STATIC_VALUES, ownKeys dedupe, gOPD VALUE descriptors, NO bind in the get
// trap — and ONE composed instance per process (lastKnownDerived +
// the warn-once set are shared by every consumer). The deps inject at
// first touch: parsePositiveInt (shared-lib), deriveCeiling (the
// contextual-budget mirror), the window view (the llm-window shim),
// the logger, and process.env (#2901: the domain factory reads nothing
// of the world itself).

const STATIC_VALUES = {
  CEILING_SOURCES: require('../src/domain/concept-ceiling/service').CEILING_SOURCES,
  DEFAULT_MAX_CONCEPT_DOC_CHARS: require('../src/domain/concept-ceiling/service').DEFAULT_MAX_CONCEPT_DOC_CHARS
};
let cached = null;
const promote = (name) =>
  function () {
    const { svc } = build();
    return svc[name].apply(svc, arguments);
  };

function build() {
  if (cached) return cached;
  const { parsePositiveInt } = require('../shared-lib/validation-utils');
  const { logger } = require('../shared-lib/logger');
  const { createConceptCeiling } = require('../src/domain/concept-ceiling/service');
  const svc = createConceptCeiling({
    parsePositiveInt,
    deriveCeiling: (window) => require('./contextual-budget-mirror').deriveCeiling(window),
    currentWindow: () => require('./llm-window').currentWindow(),
    logger,
    env: process.env
  });
  Object.assign(STATIC_VALUES, {
    effectiveCeiling: promote('effectiveCeiling'),
    maxConceptDocChars: promote('maxConceptDocChars'),
    ConceptTooLargeError: svc.ConceptTooLargeError,
    conceptTooLargeError: promote('conceptTooLargeError'),
    _resetForTesting: promote('_resetForTesting')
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
