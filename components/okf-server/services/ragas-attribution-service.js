'use strict';

// Lazy Proxy shim at the LEGACY path (leaf wave L11, #2711) — the
// attribution ladder's DOMAIN factory lives in
// src/domain/ragas/attribution.js; the full design commentary follows,
// verbatim from the pre-move module.
//
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// ragas-attribution-service — Story 8-6 (2026-10-23): the EVIDENCE layer
// behind the RAGAS failure attribution.
//
// The attribution matrix used to answer "where was the expected passage
// lost?" from data that could not answer it:
//
//   * the run stored 24 candidate KEYS but only 8 candidate TEXTS, each
//     truncated to 200 chars;
//   * the matrix matched the reference passage against those 8 truncated
//     texts with an 80-char prefix test.
//
// Both discards bias the same way — toward "not found" — so a passage the
// vector stage HAD surfaced (rank 9..24) was reported as "the expected
// passage is not retrievable", and the advisor told the curator to write
// content that was already indexed. Measured on the live El Salvador run
// (rr1792684450748-f9b8b1): 18 of 29 failures were attributed to a corpus
// gap that did not exist — every one of those passages was in the corpus.
//
// This service supplies the missing facts, and nothing else:
//
//   1. WHERE is the expected passage? (corpus / candidate pool / selected
//      contexts) — proven, not inferred.
//   2. HOW MUCH of it is there? (coverage fraction per tier)
//   3. WHERE would it have ranked? (the candidate-rank probe: the vector
//      rank of the carrier chunk, so "the dense stage missed it" becomes
//      "raise OKF_RAGAS_CANDIDATE_K from 24 to 32")
//
// Method, and why each part is there (all of it measured, 2026-10-23):
//
//   * CONTAINMENT probe (needle = 8 consecutive words of the passage, at
//     stride 4) finds candidate chunks cheaply in one AQL scan. 8 words is
//     deliberate: a 12-word needle straddles chunk boundaries and reports
//     FALSE ABSENCES — 17 of 29 passages looked absent at 12 words and
//     every one of them was present at 8.
//   * COVERAGE filter (token overlap >= 0.85 between the passage and the
//     chunk) keeps only chunks that really carry the passage. Containment
//     alone is too loose: one generic chunk matched 11 unrelated rows.
//     The 0.85 threshold sits in an empty band — true carriers score
//     96-100%, generic matches 40-65% — and the ladder is stable across
//     0.75-0.90. Validated against a non-circular ground truth (the
//     passage's rarest corpus tokens identify one chunk): 30/30.
//   * The carrier is looked up by KEY against the run's candidate_keys
//     (24) and context_keys (3), so "was it a candidate?" and "was it
//     selected?" are set membership — exact, not text matching.
//
// The corpus tier is the one that must never be wrong in the expensive
// direction: it is the verdict that sends a curator to write content. A
// passage with no carrier after the containment+coverage probe is reported
// as `corpus` ONLY with the probe method recorded alongside it, and rows
// in that state are also counted as UNFAIR QUESTIONS (see
// `collectEvidence`) — because a benchmark row whose expected passage is
// not in the corpus cannot be answered by the system it is measuring.
//
// Pure data, no judgement: this service returns FACTS. Turning facts into
// a stage and a recommendation is ragas-suite-service's matrix, which
// stays synchronous and side-effect free.
//
// Doctrine (24 prior slices): lazy then-guard, write-through MUTABLE
// STATIC_VALUES, ownKeys dedupe, gOPD VALUE descriptors, NO bind in the
// get trap — and ONE composed instance per process. The deps inject at
// first touch: the logger (shared-lib) and the tei-embed wire — kept
// LAZY, a call-time thunk through the frontmatter shim, so a jest.mock
// of that path binds at call time.

const domain = require('../src/domain/ragas/attribution');
const STATIC_VALUES = {
  COVERAGE_MIN: domain.COVERAGE_MIN,
  PROBE_STRIDE: domain.PROBE_STRIDE,
  PROBE_WINDOW_WORDS: domain.PROBE_WINDOW_WORDS,
  RANK_PROBE_CAVEAT: domain.RANK_PROBE_CAVEAT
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
  const { createRagasAttribution } = require('../src/domain/ragas/attribution');
  const svc = createRagasAttribution({
    teiEmbed: (...args) => require('./frontmatter-service').teiEmbed(...args),
    logger
  });
  Object.assign(STATIC_VALUES, {
    collectEvidence: promote('collectEvidence'),
    coverage: promote('coverage'),
    needlesFor: promote('needlesFor'),
    norm: promote('norm'),
    probeCandidateRank: promote('probeCandidateRank'),
    tokenSet: promote('tokenSet')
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
