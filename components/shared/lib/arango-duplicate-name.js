'use strict';

/**
 * Classifies an ArangoDB error as a DUPLICATE NAME — the named object
 * (a collection, a view) already exists, so the create lost a race or
 * the object was there before.
 *
 * MEASURED against arangojs 8.8.1 / 10.1.2 + ArangoDB: the error body
 * carries the HTTP status in `code` and the ArangoDB error number in
 * `errorNum` (ArangoDB answers e.g. {"code":401,"error":true,
 * "errorNum":11,"errorMessage":"not authorized to execute this
 * request"}), so a duplicate name arrives as errorNum 1207
 * (ERROR_ARANGO_DUPLICATE_NAME) with HTTP 409 — the driver surfaces
 * error.code === 409 and error.errorNum === 1207.
 *
 * The rule therefore keys on `errorNum` ONLY. A `code === 1207` arm
 * matches a shape the driver never produces (1207 is not an HTTP
 * status), and that dead arm is exactly what silently disabled the
 * duplicate-name branch of the one copy this class had.
 *
 * It lives in its own module, beside shared/lib/arango-absence.js, for
 * the reason that file does: every component that has to read an
 * ArangoDB error must use the SAME rules, and the absence class has
 * already proven that copies drift (ArangoDB 3.12 moved the simple-query
 * miss from 1204 to errorNum 404, and every copy had to be fixed in
 * lockstep).
 *
 * @param {Error|Object} error - the thrown error (arangojs/ArangoError shape)
 * @returns {Boolean} True when the error means "that name is taken".
 */
function isArangoDuplicateName(error) {
  return !!(error && error.errorNum === 1207);
}

module.exports = { isArangoDuplicateName };
