// The one locale rule of the catalog: translation rows are keyed UPPER-CASE
// and filtered against a LOWER-CASE projection of the stored code. The
// service (validation, write keys) and the connector (reads) both call here,
// so the two sides cannot disagree on trim or case.
/**
 * @param {string} code - any caller-supplied language code
 * @returns {string} the stored form
 */
const localeKey = (code) => String(code).trim().toUpperCase();

/**
 * @param {string} code - any caller-supplied language code
 * @returns {string} the form the read filters compare against
 */
const localeFilter = (code) => localeKey(code).toLowerCase();

module.exports = { localeKey, localeFilter };
