'use strict';

// Leaf wave L7 (#2711): the arithmetic lives in the DOMAIN factory
// src/domain/concept-ceiling/budget-mirror.js — createBudgetMirror
// ({parsePositiveInt, env}); the DEFAULT constants stay module-level
// literals THERE (tests/config-validator parses that file's source text
// against dataprep's python — the move keeps every parse pattern intact).
// THIS file is the lazy Proxy shim at the LEGACY path (23rd-slice
// doctrine): ONE composed instance per process (the terms memo is shared
// by every consumer), the env + the shared positive-int policy inject at
// first touch.

// contextual-budget-mirror — the MIRROR of dataprep's Contextual Retrieval
// budget arithmetic, in Node, for the OKF concept-document ceiling (#1205,
// closes #1588).
//
// WHY A MIRROR AT ALL. dataprep derives the per-document context budget from
// the serving model's window at runtime
// (genie-ai-overlay/dataprep/genieai_dataprep_arangodb.py: _serving_model_window
// + _resolve_doc_budget). okf-server enforces a ceiling on one concept
// document so that "over the ceiling" and "the document context will be
// truncated" are the SAME condition — the equivalence the shared number
// exists for (services/concept-ceiling.js header; plan §4). A static literal
// cannot stay in step with a runtime derivation, and no validator can
// compare a literal against a runtime answer: the ceiling had to become a
// derivation, and a derivation has to live in two languages.
//
// THE MIRROR IS PINNED, NOT TRUSTED. Every constant below is read from the
// deployment's own env when that env sets it, and otherwise mirrors the
// dataprep default. The DEFAULTS are pinned against dataprep's python source
// by tests/config-validator (validators/validate-contextual-mirror.js): the
// validator parses the python and compares the values, so the two worlds
// cannot drift silently — which is the failure mode #1588 describes.
//
// WHAT IS MIRRORED AND WHY (dataprep's names):
//   CHARS_PER_TOKEN            dataprep: CHARS_PER_TOKEN = 4
//   CONTEXTUAL_MAX_TOKENS      dataprep: DATAPREP_CONTEXTUAL_MAX_TOKENS (512)
//   LABEL_LLM_BATCH_SIZE       dataprep: DATAPREP_LLM_LABEL_BATCH_SIZE (4)
//   chunk size                 dataprep: DATAPREP_CHUNK_SIZE + the per-extension
//                              map in genieai_dataprep_microservice.py
//                              (get_chunk_size_for_file)
//   prompt length              dataprep: CONTEXTUAL_RETRIEVAL_PROMPT (default
//                              _CONTEXTUAL_RETRIEVAL_PROMPT_DEFAULT, 1014
//                              chars after dataprep's .strip())
//   header / marker            dataprep: DOC_CONTEXT_HEADER,
//                              DOC_CONTEXT_TRUNCATION_MARKER
//
// THE BATCH TERM — WHY THE SMALLEST CONFIGURED CHUNK SIZE. dataprep reserves
// the serialized user turn of the LARGEST chunks of the document it is
// processing, so its budget SHRINKS as the chunk size grows. The ceiling
// must be a number that is safe for EVERY document, i.e. it must be at most
// the largest budget any document can have — and the largest budget belongs
// to the SMALLEST configured chunk size. Deriving from the smallest chunk
// size therefore makes "over the ceiling ⇒ truncated" hold for every
// document type, while deriving from the largest would let a document pass
// a gate whose own (smaller) budget would have truncated it.
//
// THE OUTPUT TERM SCALES WITH THE BATCH. dataprep reserves
// DATAPREP_CONTEXTUAL_MAX_TOKENS per chunk of the batch (max_tokens is
// multiplied by the batch size), so the reservation is
// CONTEXTUAL_MAX_TOKENS × LABEL_LLM_BATCH_SIZE — not a flat cap.
//
// THE SCAFFOLD TERM IS REPRESENTATIVE. dataprep measures the scaffolding
// (the filename line, the labels line, the header, the truncation marker)
// per document, because a filename and a label list are unbounded. The
// ceiling has no document, so it reserves a representative allowance. The
// representative is generous by construction: it assumes a filename and a
// two-label line, which is what the measured deployment carried.

const STATIC_VALUES = {
  CHARS_PER_TOKEN: require('../src/domain/concept-ceiling/budget-mirror').CHARS_PER_TOKEN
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
  const { createBudgetMirror } = require('../src/domain/concept-ceiling/budget-mirror');
  const svc = createBudgetMirror({ parsePositiveInt, env: process.env });
  Object.assign(STATIC_VALUES, {
    budgetTerms: promote('budgetTerms'),
    deriveCeiling: promote('deriveCeiling'),
    labelBatchSize: promote('labelBatchSize'),
    outputTokens: promote('outputTokens'),
    serializedBatchChars: promote('serializedBatchChars'),
    smallestChunkSize: promote('smallestChunkSize'),
    _resetTermsForTesting: promote('_resetTermsForTesting')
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
