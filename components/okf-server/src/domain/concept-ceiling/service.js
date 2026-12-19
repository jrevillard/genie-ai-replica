// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// concept-ceiling — the SINGLE authority on the maximum size of one concept
// document (the plan's §4: "compute it once … rather than letting each service
// derive independently — two derivations are two things to drift") — the
// DOMAIN factory (leaf wave L6, #2711). The full design commentary — the
// derivation, the #1205 self-discovery ruling, the ladder's why, and why
// this is a separate module — moved here from the dissolved wiring shim
// (services/concept-ceiling.js, deleted in D5f); the commentary below is
// that header's content.
//
// THE LADDER (deliberately NOT dataprep's fail-closed guess):
//   1. operator pin   — OKF_MAX_CONCEPT_DOC_CHARS, uncapped (a deliberate
//                       operator statement is never overruled).
//   2. derived        — the window dataprep reads, minus dataprep's own
//                       reservations, in characters.
//   3. last-known     — the last derived value, kept across endpoint
//                       failures (stale beats broken: an endpoint blip must
//                       not silently widen the ceiling).
//   4. static default — 250000, with a loud warning.
//
// Injected (the #2901 purity doctrine — this module reads NOTHING of the
// world itself): `env` (the operator pin), `parsePositiveInt` (the shared
// positive-int policy, not a parallel env-int dialect), `currentWindow`
// (the llm-window view — synchronous, never network), `deriveCeiling`
// (the contextual-budget mirror's formula), `logger`.

/** Default ceiling when `OKF_MAX_CONCEPT_DOC_CHARS` is unset or unusable. */
const DEFAULT_MAX_CONCEPT_DOC_CHARS = 250000;

/** Where the effective ceiling came from — the refusal names it, so a
 * curator knows WHICH lever moves the number. */
const CEILING_SOURCES = {
  OPERATOR_PIN: 'operator-pin',
  DERIVED: 'discovered-from-window',
  LAST_KNOWN: 'last-known-derived',
  STATIC_DEFAULT: 'static-default'
};

/**
 * @param {(raw: string, fallback: number|null, opts?: {min?: number}) => number|null} deps.parsePositiveInt
 * @param {(window: number) => {fits: boolean, ceiling: number|null, terms: {total: number}}} deps.deriveCeiling
 * @param {() => {window: number|null, source: string}} deps.currentWindow
 * @param {{warn: Function}} deps.logger
 * @param {object} deps.env
 */
function createConceptCeiling({ parsePositiveInt, deriveCeiling, currentWindow, logger, env }) {
  /** The last derived ceiling — kept across endpoint failures so a blip does
   * not silently widen the gate (stale beats broken). */
  let lastKnownDerived = null;

  /** The windows already warned about as too small (the once-guard above). */
  const tooSmallWarned = new Set();

  /** Read the operator's explicit pin, or null — the shared positive-int
   * policy, not a parallel env-int dialect. */
  function operatorPin() {
    const raw = env.OKF_MAX_CONCEPT_DOC_CHARS;
    if (raw === undefined || raw === null) return null;
    return parsePositiveInt(String(raw).trim(), null, { min: 1 });
  }

  /**
   * The effective ceiling AND where it came from.
   *
   * Read at CALL time (not module load) so a test can move the ceiling
   * without reloading the module, and so a deployment that changes the
   * variable takes effect on the next read.
   *
   * @returns {{ceiling:number, source:string, window:number|null}}
   */
  function effectiveCeiling() {
    const pin = operatorPin();
    if (pin !== null) {
      return { ceiling: pin, source: CEILING_SOURCES.OPERATOR_PIN, window: null };
    }

    const window = currentWindow();
    if (window.window) {
      const derived = deriveCeiling(window.window);
      if (derived.fits) {
        lastKnownDerived = derived.ceiling;
        return {
          ceiling: derived.ceiling,
          source: CEILING_SOURCES.DERIVED,
          window: window.window
        };
      }
      // The window cannot hold the reservations: dataprep serves RAW chunks
      // there (no contextualization, no truncation), so there is no ceiling
      // to derive. The static default applies — with a warning, because a
      // deployment on a small window deserves to know its ceiling is a
      // fallback rather than a derivation. ONCE per window value: the
      // ceiling is read on every concept GET, save, import batch and publish
      // gate — an unguarded line would flood the log with hundreds of
      // duplicates per incident (the house one-line-per-incident rule; the
      // Python twin's _warn_once is the same discipline). The set is keyed
      // by the window so a CHANGED window warns again.
      if (!tooSmallWarned.has(window.window)) {
        tooSmallWarned.add(window.window);
        logger.warn('ceiling.window_too_small', {
          window_tokens: window.window,
          reserved_tokens: derived.terms.total,
          note: 'the serving-model window cannot hold the context reservations — dataprep serves raw chunks there (no truncation), so the static ceiling applies'
        });
      }
    }

    if (lastKnownDerived) {
      return {
        ceiling: lastKnownDerived,
        source: CEILING_SOURCES.LAST_KNOWN,
        window: window.window
      };
    }

    return {
      ceiling: DEFAULT_MAX_CONCEPT_DOC_CHARS,
      source: CEILING_SOURCES.STATIC_DEFAULT,
      window: window.window
    };
  }

  /**
   * Maximum characters in a single concept document.
   *
   * @returns {number} the effective ceiling in characters
   */
  function maxConceptDocChars() {
    return effectiveCeiling().ceiling;
  }

  /**
   * The refusal every ceiling-enforcing path shares.
   *
   * One class, one code, one message shape — the import path, the editor save
   * and the publish gate all answer the SAME question ("this document is over
   * the limit") with the SAME answer, so a curator who hits it in one surface
   * recognises it in the others. The remedy is always named: shorten the source,
   * split it, or raise the ceiling if the served model's window allows it.
   *
   * `status` is 409 (Conflict) rather than 413: the request is well-formed, it
   * conflicts with the current state of the resource — and 409 is the house code
   * for a write refused because of the state it targets (the publish gate's
   * frontmatter gate uses it for the same reason).
   */
  class ConceptTooLargeError extends Error {
    /**
     * @param {string} message the full refusal text (names the size, the ceiling, the remedy)
     * @param {{concept_id?: string, chars?: number, ceiling?: number, ceiling_source?: string}} details structured facts
     */
    constructor(message, details = {}) {
      super(message);
      this.name = 'ConceptTooLargeError';
      this.code = 'CONCEPT_TOO_LARGE';
      this.status = 409;
      this.details = details;
    }
  }

  /**
   * Build the refusal for one over-ceiling document.
   *
   * @param {{label: string, chars: number, ceiling: number, remedy?: string}} params
   *   `ceiling` is the number the CALLER derived (its ladder run); the SOURCE
   *   is read here from the same effective ceiling — one mechanism for the
   *   annotation, so a caller cannot pass a source inconsistent with the
   *   ceiling it hands in.
   * @returns {ConceptTooLargeError}
   */
  function conceptTooLargeError({ label, chars, ceiling, remedy }) {
    const how = `${chars} characters, over the ${ceiling}-character ceiling`;
    const fix =
      remedy ||
      'Shorten the source, split it into smaller concepts, or raise OKF_MAX_CONCEPT_DOC_CHARS ' +
        "if the served model's context window allows a larger document.";
    // The SOURCE rides the refusal (#1205): since the ceiling is now derived,
    // the number alone does not say which lever moves it — the operator pin,
    // the discovered window, or the static fallback. It is read from the
    // same effective ceiling the number came from — no network, no drift.
    const source = effectiveCeiling().source;
    const details = { concept_id: label, chars, ceiling, ceiling_source: source };
    return new ConceptTooLargeError(`${label} is ${how} (${source}). ${fix}`, details);
  }

  return {
    effectiveCeiling,
    maxConceptDocChars,
    ConceptTooLargeError,
    conceptTooLargeError,
    _resetForTesting: () => {
      lastKnownDerived = null;
      tooSmallWarned.clear();
    }
  };
}

module.exports = {
  createConceptCeiling,
  CEILING_SOURCES,
  DEFAULT_MAX_CONCEPT_DOC_CHARS
};
