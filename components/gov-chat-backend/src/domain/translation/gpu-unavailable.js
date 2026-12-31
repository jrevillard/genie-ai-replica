'use strict';

const { UnavailableError } = require('../errors');

/**
 * Translation refuses because the configured GPU API is unreachable and the
 * service started DEGRADED (#3296).
 *
 * The service is up on purpose: a remote inference endpoint is exactly the
 * kind of dependency that goes down for maintenance, and taking the whole
 * backend with it turned a partial outage (translation unavailable) into a
 * total one (every route lost). While degraded, every translation entry
 * point throws this class instead of touching a backend that is not there —
 * the deployment named a GPU API, so there is deliberately no CPU fallback
 * to slide into.
 *
 * It is an `UnavailableError` so the status code lives with the refusal: a
 * route that answers it directly sends 503, and one that hands it to the
 * error middleware would answer 503 without knowing the number.
 */
class TranslationUnavailableError extends UnavailableError {
  constructor() {
    super(
      'Translation is unavailable: the configured GPU API is unreachable — the service started degraded and is re-probing in the background'
    );
    this.code = 'GPU_UNAVAILABLE';
  }
}

/**
 * Tells whether an error is the degraded-translation refusal.
 *
 * The check accepts the code as well as the class: the error crosses a
 * module boundary (a service throws it, a route reads it), and a code that
 * survived the crossing still says what happened — the same rule
 * `isUnsupportedLanguage` applies.
 *
 * @param {*} error - The error to classify.
 * @returns {boolean} True when the error is the degraded-translation refusal.
 */
function isTranslationUnavailable(error) {
  return error instanceof TranslationUnavailableError || error?.code === 'GPU_UNAVAILABLE';
}

/**
 * The body the degraded refusal is answered with — the `{ error, message }`
 * shape every other coded error of this backend uses (the shape the
 * frontend's error parser reads).
 *
 * @param {Error} error - The refusal.
 * @returns {{error: string, message: string}} The body to answer with.
 */
function translationUnavailableBody(error) {
  return { error: error.code, message: error.message };
}

module.exports = { TranslationUnavailableError, isTranslationUnavailable, translationUnavailableBody };
