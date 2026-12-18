// The ONE active-user predicate (#2661): the analytics and session user
// counts read it, so the dashboard's count and the session unique-users
// figure cannot drift apart on an empty-string userId. Alias-parameterized
// because each query names its own loop variable.

/**
 * @param {string} alias - the AQL loop variable the document is bound to;
 *   trusted AQL text from the call site, never user input
 * @returns {string} the AQL filter that excludes anonymous rows
 */
function activeUserPredicate(alias) {
  return `${alias}.userId != null AND ${alias}.userId != ""`;
}

module.exports = { activeUserPredicate };
