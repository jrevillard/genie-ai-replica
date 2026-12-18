'use strict';

// Lazy Proxy shim at the LEGACY path (leaf wave L12, #2711) — the split
// operation's DOMAIN factory lives in
// src/domain/concept-split/operation.js; the full design commentary
// follows, verbatim from the pre-move module.
//
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// concept-split-operation.js — #1577 story 1: the CURATOR-INITIATED,
// PER-CONCEPT, LOSSLESS split (the ceiling initiative's deferred half).
//
// Spec: _bmad-output/specs/spec-okf-curator-split/SPEC.md (CAP-1, CAP-2, the
// drain constraint). Grounding: implementation-grounding.md. Story 2 adds
// previewConceptSplit — the PREFLIGHT both surfaces run.
//
// What this is NOT (additive-first): it is NOT resplitRepo — that operation
// deletes every concept + derived graph of a repo and re-ingests from one
// doc-repo file (ingest-service.js). This operation splits ONE concept in
// place through the ONE lossless engine, writing part rows that re-drain.
//
// Losslessness is structural, inherited from splitConceptBody: contiguous
// half-open line ranges whose concatenation reproduces the body byte-for-byte
// (original EOLs preserved). The legacy segmentMarkdown behavior — silently
// discarding sub-200-char sections — is never invoked.
//
// ZERO PARTIAL STATE COVERS THE FAILURE PATH TOO (code-review round on this
// file): the writes run parts 2..N FIRST and the part-1 overwrite LAST, so
// the original row's body is only ever replaced by ONE atomic final update
// that happens after every part row already exists — a mid-loop failure can
// never truncate the concept. Any write failure rolls the created rows back
// (deleteConceptMeta, best-effort) and rethrows, leaving the corpus exactly
// as it was.
//
// ONE PREFLIGHT, ONE REFUSAL SOURCE (story 2): previewConceptSplit runs the
// checks — meta load, engine, within-ceiling, part cap, collision — and
// returns the plan or the typed refusal. splitConcept calls the SAME
// function and throws exactly what the preview returned, so the dialog's
// preview and the POST's refusal can never disagree. The preview writes
// nothing: there is no write call anywhere under the preflight.
//
// Doctrine (24 prior slices): lazy then-guard, write-through MUTABLE
// STATIC_VALUES (none here — every legacy export is a function), ownKeys
// dedupe, gOPD VALUE descriptors, NO bind in the get trap — and ONE
// composed instance per process. The deps inject at first touch: the
// meta and pii services (their own lazy shims, required inside build()
// so a jest.mock of their paths binds), the parser link extractor, the
// ceiling pair and the graph-name helper as LAZY call-time thunks
// (parser-service is a legacy module with heavy package requires — the
// thunk preserves load-on-first-split), the logger (shared-lib),
// process.env PASSED LIVE, and the injected clock (the provenance stamp).

const STATIC_VALUES = {};
let cached = null;
const promote = (name) =>
  function () {
    const { svc } = build();
    return svc[name].apply(svc, arguments);
  };

function build() {
  if (cached) return cached;
  const { logger } = require('../shared-lib/logger');
  const { createConceptSplitOperation } = require('../src/domain/concept-split/operation');
  const svc = createConceptSplitOperation({
    logger,
    env: process.env,
    nowIso: () => new Date().toISOString(),
    metaService: require('./concept-meta-service'),
    piiService: require('./pii-service'),
    extractConceptLinks: (...args) => require('./parser-service').extractConceptLinks(...args),
    effectiveCeiling: (...args) => require('./concept-ceiling').effectiveCeiling(...args),
    conceptTooLargeError: (...args) => require('./concept-ceiling').conceptTooLargeError(...args),
    workingGraphName: (...args) => require('./graph-lifecycle-service').workingGraphName(...args)
  });
  Object.assign(STATIC_VALUES, {
    splitConcept: promote('splitConcept'),
    previewConceptSplit: promote('previewConceptSplit')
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
