// The driver-absence -> domain 404 idiom, once for every ArangoDB connector.
// ArangoDB's error numbers are storage-engine vocabulary, so the grading lives
// with the engine's adapter, never in the domain.
const { isExpectedAbsence } = require('../../../shared-lib/arango-absence');
const { NotFoundError } = require('../../domain/errors');

/**
 * Grade a driver error as the domain 404 when it is an EXPECTED ABSENCE;
 * return it unchanged otherwise, so a real fault (a missing collection, a
 * broken route) keeps its own shape and reaches the error log.
 *
 * @param {Error} error - the error thrown by the driver
 * @param {string} message - the domain message of the 404
 * @param {Object} [options]
 * @param {boolean} [options.cause] - keep the driver error on the 404 (and its
 *   errorNum) so the route layer can tell "vanished mid-flight" from "never
 *   existed". A probe of an unknown id leaves it off: there is no race to name.
 * @returns {Error} the error to throw
 */
function notFoundOr(error, message, { cause = false } = {}) {
  if (!isExpectedAbsence(error)) return error;
  const absence = new NotFoundError(message);
  if (cause) {
    absence.cause = error;
    // The retry wrapper grades by errorNum: a routine miss must not log at ERROR.
    if (error.errorNum != null) absence.errorNum = error.errorNum;
  }
  return absence;
}

module.exports = { notFoundOr };
