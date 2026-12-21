// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// contextual-budget-mirror — the MIRROR of dataprep's Contextual Retrieval
// budget arithmetic, in Node, for the OKF concept-document ceiling (#1205,
// closes #1588) — the DOMAIN factory (leaf wave L7, #2711; commentary
// re-homed here when its interim shim dissolved in wave D2).
//
// WHY A MIRROR AT ALL. dataprep derives the per-document context budget from
// the serving model's window at runtime
// (genie-ai-overlay/dataprep/genieai_dataprep_arangodb.py: _serving_model_window
// + _resolve_doc_budget). okf-server enforces a ceiling on one concept
// document so that "over the ceiling" and "the document context will be
// truncated" are the SAME condition — the equivalence the shared number
// exists for (the ceiling service header, this domain; plan §4). A static literal
// cannot stay in step with a runtime derivation, and no validator can
// compare a literal against a runtime answer: the ceiling had to become a
// derivation, and a derivation has to live in two languages.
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
// THE BATCH TERM — WHY THE SMALLEST CONFIGURED CHUNK SIZE (the argument
// behind smallestChunkSize() below). dataprep reserves the serialized user
// turn of the LARGEST chunks of the document it is processing, so its
// budget SHRINKS as the chunk size grows. The ceiling must be a number that
// is safe for EVERY document, i.e. it must be at most the largest budget
// any document can have — and the largest budget belongs to the SMALLEST
// configured chunk size. Deriving from the smallest chunk size therefore
// makes "over the ceiling ⇒ truncated" hold for every document type, while
// deriving from the largest would let a document pass a gate whose own
// (smaller) budget would have truncated it.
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
//
// THE MIRROR IS PINNED, NOT TRUSTED: every DEFAULT constant below is
// compared against dataprep's python source by
// tests/config-validator/validators/validate-contextual-mirror.js, which
// parses THIS FILE's source text — the consts deliberately stay top-level
// literal declarations in the exact legacy spelling, so the parse keeps
// working across the move.
//
// Injected (the #2901 purity doctrine): `env` and `parsePositiveInt` —
// this module reads nothing of the world itself.

/** dataprep: CHARS_PER_TOKEN = 4 (~4 chars/token for English prose). */
const CHARS_PER_TOKEN = 4;

/** dataprep: DATAPREP_CONTEXTUAL_MAX_TOKENS (default 512). */
const CONTEXTUAL_MAX_TOKENS_DEFAULT = 512;

/** dataprep: DATAPREP_LLM_LABEL_BATCH_SIZE (default 4). */
const LABEL_LLM_BATCH_SIZE_DEFAULT = 4;

/** dataprep: DATAPREP_CHUNK_SIZE (the global fallback, default 500). */
const CHUNK_SIZE_DEFAULT = 500;

/** The per-extension chunk-size map dataprep resolves
 * (genieai_dataprep_microservice.py: get_chunk_size_for_file). */
const CHUNK_SIZE_EXTENSIONS = [
  ['.pdf', 'DATAPREP_CHUNK_SIZE_PDF'],
  ['.docx', 'DATAPREP_CHUNK_SIZE_DOCX'],
  ['.xlsx', 'DATAPREP_CHUNK_SIZE_XLSX'],
  ['.pptx', 'DATAPREP_CHUNK_SIZE_PPTX'],
  ['.html', 'DATAPREP_CHUNK_SIZE_HTML'],
  ['.txt', 'DATAPREP_CHUNK_SIZE_TXT'],
  ['.md', 'DATAPREP_CHUNK_SIZE_MD']
];

/** dataprep: DOC_CONTEXT_HEADER. */
const DOC_CONTEXT_HEADER = 'Document content (may be truncated):\n';

/** dataprep: DOC_CONTEXT_TRUNCATION_MARKER. */
const DOC_CONTEXT_TRUNCATION_MARKER = '...[truncated]';

/** dataprep: _CONTEXTUAL_RETRIEVAL_PROMPT_DEFAULT, as dataprep MEASURES it —
 * `.strip()`ped (1014 of the literal's 1016 chars). The validator pins this
 * number against dataprep's source with the same strip applied. */
const CONTEXTUAL_RETRIEVAL_PROMPT_DEFAULT_CHARS = 1014;

/** The representative scaffolding a concept document carries: the filename
 * line and a two-label line, joined the way dataprep joins them
 * (a newline between the prefix and the header). */
const REPRESENTATIVE_SCAFFOLD_PREFIX = 'Filename: concept.md\nDocument labels: category, service';

/** The env vars the budget terms read — the MEMO key below. Knobs change
 * only at deployment time, but the tests move them at runtime, so the key
 * is the VALUES: any change recomputes, everything else reuses. */
const TERM_ENV_KEYS = [
  'DATAPREP_LLM_LABEL_BATCH_SIZE',
  'DATAPREP_CONTEXTUAL_MAX_TOKENS',
  'DATAPREP_CHUNK_SIZE',
  'DATAPREP_CHUNK_SIZE_PDF',
  'DATAPREP_CHUNK_SIZE_DOCX',
  'DATAPREP_CHUNK_SIZE_XLSX',
  'DATAPREP_CHUNK_SIZE_PPTX',
  'DATAPREP_CHUNK_SIZE_HTML',
  'DATAPREP_CHUNK_SIZE_TXT',
  'DATAPREP_CHUNK_SIZE_MD',
  'CONTEXTUAL_RETRIEVAL_PROMPT'
];

/**
 * @param {(raw: string, fallback: number|null, opts?: {min?: number}) => number|null} deps.parsePositiveInt
 * @param {object} deps.env the live env object (the knobs read through it)
 */
function createBudgetMirror({ parsePositiveInt, env }) {
  /** Read an int env var, or the default when unset/unusable — the shared
   * positive-int policy, not a fourth hand-rolled parse. */
  function intEnv(name, fallback) {
    const raw = env[name];
    if (raw === undefined || raw === null) return fallback;
    return parsePositiveInt(String(raw).trim(), fallback, { min: 1 });
  }

  /** The last computed terms and the env they were computed from. The ladder
   * runs on every concept GET, editor save, import batch and publish gate —
   * re-parsing a dozen env vars per call was the wasteful part. */
  let termsMemo = { key: null, terms: null };

  /** The batch size dataprep would use (DATAPREP_LLM_LABEL_BATCH_SIZE). */
  function labelBatchSize() {
    return intEnv('DATAPREP_LLM_LABEL_BATCH_SIZE', LABEL_LLM_BATCH_SIZE_DEFAULT);
  }

  /** The output reservation dataprep would make:
   * DATAPREP_CONTEXTUAL_MAX_TOKENS per chunk of the batch. */
  function outputTokens() {
    return intEnv('DATAPREP_CONTEXTUAL_MAX_TOKENS', CONTEXTUAL_MAX_TOKENS_DEFAULT) * labelBatchSize();
  }

  /** The SMALLEST chunk size the deployment configures — the one whose budget
   * is the largest, and therefore the one a document-agnostic ceiling must be
   * derived from (see THE BATCH TERM in the header). Unknown extensions fall back to
   * dataprep's global default, so that default is part of the set. */
  function smallestChunkSize() {
    const globalDefault = intEnv('DATAPREP_CHUNK_SIZE', CHUNK_SIZE_DEFAULT);
    let smallest = globalDefault;
    for (const [, envName] of CHUNK_SIZE_EXTENSIONS) {
      const size = intEnv(envName, globalDefault);
      if (size < smallest) smallest = size;
    }
    return smallest;
  }

  /** The serialized user turn of a batch of chunks, as dataprep's
   * json.dumps produces it — python's DEFAULT separators (", " between
   * items, ": " after the keys) are part of the reservation, and the
   * ensure_ascii escaping is modeled at its WORST case: every chunk
   * character as a six-character \uXXXX escape (dataprep:
   * _batch_user_turn_chars measures the REAL turn per document; a
   * policy ceiling has no document, so it reserves the worst script).
   *
   * @param {number} batchSize number of chunks in the batch
   * @param {number} chunkChars characters per chunk
   * @returns {number} the serialized length in characters
   */
  function serializedBatchChars(batchSize, chunkChars) {
    // The reservation is the WORST-CASE serialized shape: python's
    // ensure_ascii escaping expands EVERY non-ASCII character to a
    // six-character \uXXXX escape, and the ceiling must hold for every
    // script a corpus can carry (an ASCII-only basis would let a CJK
    // document at the ceiling pass the gate and truncate anyway — the
    // exact #1588 condition, reborn for multilingual corpora). The JSON
    // scaffolding around each item does not escape: the per-item cost is
    // the scaffolding plus chunkChars × 6.
    const itemOverhead = `{"index": 0, "text": ""}`.length;
    const textChars = chunkChars * 6; // ensure_ascii worst case
    return batchSize * (itemOverhead + textChars) + (batchSize > 0 ? batchSize - 1 : 0) * 2;
  }

  /** The prompt tokens reserved from the window: the per-chunk system prompt
   * (CONTEXTUAL_RETRIEVAL_PROMPT when the deployment sets it — stripped, the
   * way dataprep measures it — else dataprep's default length). */
  function promptTokens() {
    // The env override is CONTEXTUAL_RETRIEVAL_PROMPT — the SAME spelling
    // dataprep reads (a DATAPREP_-prefixed mirror name would be a knob
    // nothing sets: the drift the mirror exists to prevent). dataprep
    // strips the value before measuring (`_ctx_env.strip() or default`),
    // so the mirror strips too.
    const override = env.CONTEXTUAL_RETRIEVAL_PROMPT;
    const chars =
      override && String(override).trim() !== ''
        ? String(override).trim().length
        : CONTEXTUAL_RETRIEVAL_PROMPT_DEFAULT_CHARS;
    return Math.ceil(chars / CHARS_PER_TOKEN);
  }

  /** The scaffold tokens reserved from the window (filename + labels + header
   * + truncation marker) — the representative allowance (see THE SCAFFOLD TERM in the header). */
  function scaffoldTokens() {
    const chars =
      REPRESENTATIVE_SCAFFOLD_PREFIX.length + 1 + DOC_CONTEXT_HEADER.length + DOC_CONTEXT_TRUNCATION_MARKER.length;
    return Math.ceil(chars / CHARS_PER_TOKEN);
  }

  /**
   * The terms the derivation subtracts from the window.
   *
   * @returns {{prompt:number,batch:number,output:number,scaffold:number,total:number,chunkChars:number,batchSize:number}}
   */
  function budgetTerms() {
    const key = JSON.stringify(TERM_ENV_KEYS.map((name) => env[name]));
    if (termsMemo.key === key) return termsMemo.terms;
    const batchSize = labelBatchSize();
    const chunkChars = smallestChunkSize();
    const prompt = promptTokens();
    const batch = Math.ceil(serializedBatchChars(batchSize, chunkChars) / CHARS_PER_TOKEN);
    const output = outputTokens();
    const scaffold = scaffoldTokens();
    const terms = { prompt, batch, output, scaffold, total: prompt + batch + output + scaffold, chunkChars, batchSize };
    termsMemo = { key, terms };
    return terms;
  }

  /** Test hook: forget the memo (a test that swapped the module's env and
   * wants a guaranteed-fresh computation can call it, though the env-keyed
   * memo above already recomputes on any change). */
  function _resetTermsForTesting() {
    termsMemo = { key: null, terms: null };
  }

  /**
   * The concept-document ceiling implied by a serving-model window.
   *
   * Mirrors dataprep's `_resolve_doc_budget`: the usable window minus the
   * reservations, in tokens, converted to characters.
   *
   * @param {number} windowTokens the serving model's context window in tokens
   * @returns {{ceiling:number, usableTokens:number, terms:object, fits:boolean}}
   *   `fits` false = the window cannot even hold the reservations: dataprep
   *   skips contextualization there (raw chunks, no truncation), so there is
   *   NO ceiling to derive — the caller must fall back.
   */
  function deriveCeiling(windowTokens) {
    const terms = budgetTerms();
    const usableTokens = Number(windowTokens) - terms.total;
    if (!Number.isFinite(usableTokens) || usableTokens <= 0) {
      return { ceiling: 0, usableTokens: 0, terms, fits: false };
    }
    return { ceiling: usableTokens * CHARS_PER_TOKEN, usableTokens, terms, fits: true };
  }

  return {
    budgetTerms,
    deriveCeiling,
    labelBatchSize,
    outputTokens,
    serializedBatchChars,
    smallestChunkSize,
    _resetTermsForTesting
  };
}

// The EXPORTS are the module's real consumers: the ceiling (the factory),
// the readout controller (budgetTerms, deriveCeiling, CHARS_PER_TOKEN) and
// the tests. The constants above are pinned by the config-validator, which
// parses this file's SOURCE TEXT — they are deliberately NOT exported (only
// CHARS_PER_TOKEN, the legacy surface), so the module's surface stays what
// is actually imported.
module.exports = {
  createBudgetMirror,
  CHARS_PER_TOKEN
};
