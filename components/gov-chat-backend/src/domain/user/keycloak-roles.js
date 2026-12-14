// The Keycloak roles that are plumbing, not user roles: they are hidden from
// every role list the product shows (backend AQL projections, the /me context
// route, the frontend store).
const BUILTIN_ROLES = ['offline_access', 'uma_authorization'];
const BUILTIN_ROLE_PREFIX = 'default-roles-';

/**
 * @param {string} role
 * @returns {boolean}
 */
function isBuiltinRole(role) {
  return BUILTIN_ROLES.includes(role) || role.startsWith(BUILTIN_ROLE_PREFIX);
}

module.exports = { BUILTIN_ROLES, BUILTIN_ROLE_PREFIX, isBuiltinRole };
