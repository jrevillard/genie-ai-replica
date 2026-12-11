// The one LIKE-pattern rule of the ArangoDB connectors: a user-supplied term is
// a LITERAL, so every metacharacter (and the escape char itself) is escaped.
// AQL's LIKE always escapes with backslash - there is no ESCAPE clause to
// interpolate a configurable character into.

/**
 * @param {string} term
 * @returns {string} the term with \ % _ escaped
 */
function escapeLikePattern(term) {
  return String(term).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

module.exports = { escapeLikePattern };
