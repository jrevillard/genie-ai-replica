// The ONE active-user predicate (#2661): every figure that counts "users"
// reads it, so the dashboard's count and the unique-users metrics cannot
// drift apart on an empty-string userId. Alias-parameterized because each
// query names its own loop variable.

/**
 * @param {string} alias - the AQL loop variable the document is bound to
 * @returns {string} the AQL filter that excludes anonymous rows
 */
function activeUserPredicate(alias) {
  return `${alias}.userId != null AND ${alias}.userId != ""`;
}

module.exports = { activeUserPredicate };
