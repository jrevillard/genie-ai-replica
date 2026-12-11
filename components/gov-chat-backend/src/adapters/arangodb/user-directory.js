// The ArangoDB connector of the user-directory port. It owns the AQL, the
// `users` collection name and the admin user projection; the admin service
// keeps its pagination policy, logging and response assembly.

// Escape LIKE wildcards so a user-supplied search term matches literally;
// ArangoDB LIKE treats % and _ as wildcards unless backslash-escaped.
function escapeLikePattern(value) {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

const COUNT_USERS_AQL = `
  RETURN LENGTH(FOR u IN users FILTER u.deleted != true RETURN 1)
`;

const COUNT_NEW_USERS_AQL = `
  LET oneMonthAgo = DATE_SUBTRACT(DATE_NOW(), 1, "month")
  RETURN LENGTH(
    FOR u IN users
      FILTER u.deleted != true
      FILTER DATE_TIMESTAMP(u.createdAt) >= DATE_TIMESTAMP(oneMonthAgo)
      RETURN 1
  )
`;

const LIST_RECENT_USERS_AQL = `
  FOR u IN users
    FILTER u.deleted != true
    SORT u.updatedAt DESC
    LIMIT @limit
    RETURN {
      _key: u._key,
      loginName: u.loginName,
      email: u.email,
      fullName: HAS(u, "personalIdentification") ? u.personalIdentification.fullName : u.name,
      roles: HAS(u, "roles") ? (FOR r IN u.roles FILTER r != "offline_access" AND r != "uma_authorization" AND r NOT LIKE "default-roles-%" RETURN r) : (HAS(u, "role") ? [u.role] : [])
    }
`;

// The term filter is field-specific; the escaped LIKE pattern is bound as
// @term (or @exactTerm for the exact-email match).
function buildFilter(field, term) {
  const filterParams = {};
  if (!term) return { filterParams, filterCondition: '' };

  const likeTerm = `%${escapeLikePattern(term.toLowerCase())}%`;
  switch (field) {
    case 'name':
      filterParams.term = likeTerm;
      return {
        filterParams,
        filterCondition: `
          LOWER(u.loginName) LIKE @term
          OR LOWER(u.name) LIKE @term
          OR (HAS(u, "personalIdentification") AND LOWER(u.personalIdentification.fullName) LIKE @term)
        `
      };
    case 'email':
      filterParams.term = likeTerm;
      return { filterParams, filterCondition: `LOWER(u.email) LIKE @term` };
    case 'exactEmail':
      filterParams.exactTerm = term.toLowerCase();
      return { filterParams, filterCondition: `LOWER(u.email) == @exactTerm` };
    case 'role':
      filterParams.term = likeTerm;
      return {
        filterParams,
        filterCondition: `HAS(u, "roles") AND LENGTH(FOR r IN u.roles FILTER LOWER(r) LIKE @term RETURN 1) > 0`
      };
    case 'all':
    default:
      filterParams.term = likeTerm;
      return {
        filterParams,
        filterCondition: `
          LOWER(u.loginName) LIKE @term
          OR LOWER(u.email) LIKE @term
          OR LOWER(u.name) LIKE @term
          OR (HAS(u, "personalIdentification") AND LOWER(u.personalIdentification.fullName) LIKE @term)
          OR (HAS(u, "roles") AND LENGTH(FOR r IN u.roles FILTER LOWER(r) LIKE @term RETURN 1) > 0)
        `
      };
  }
}

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createUserDirectory({ getDb }) {
  return {
    async countUsers() {
      const cursor = await getDb().query(COUNT_USERS_AQL);
      return (await cursor.next()) || 0;
    },

    async countNewUsersInLastMonth() {
      const cursor = await getDb().query(COUNT_NEW_USERS_AQL);
      return (await cursor.next()) || 0;
    },

    async listRecentlyUpdatedUsers(limit) {
      const cursor = await getDb().query(LIST_RECENT_USERS_AQL, { limit });
      return cursor.all();
    },

    async searchUsers({ field, term, limit, offset }) {
      const { filterParams, filterCondition } = buildFilter(field, term);
      const optionalFilter = filterCondition ? `FILTER ${filterCondition}` : '';
      // LIMIT values stay bind vars — interpolating them into the query
      // text is an AQL injection sink.
      const countQuery = `
        RETURN LENGTH(
          FOR u IN users
            FILTER u.deleted != true
            ${optionalFilter}
            RETURN 1
        )
      `;
      const usersQuery = `
        FOR u IN users
          FILTER u.deleted != true
          ${optionalFilter}
          SORT u.updatedAt DESC
          LIMIT @offset, @limit
          RETURN {
            _key: u._key,
            loginName: u.loginName,
            email: u.email,
            fullName: HAS(u, "personalIdentification") ? u.personalIdentification.fullName : u.name,
            roles: HAS(u, "roles") ? (FOR r IN u.roles FILTER r != "offline_access" AND r != "uma_authorization" AND r NOT LIKE "default-roles-%" RETURN r) : (HAS(u, "role") ? [u.role] : []),
            sub: HAS(u, "sub") ? u.sub : null,
            createdAt: u.createdAt,
            updatedAt: u.updatedAt
          }
      `;

      // Sequential on purpose: an admin delete racing the search would see
      // count and users hit different Arango snapshots under Promise.all,
      // leaving total to disagree with users.length.
      const countCursor = await getDb().query(countQuery, filterParams);
      const usersCursor = await getDb().query(usersQuery, {
        ...filterParams,
        limit,
        offset
      });

      return {
        total: await countCursor.next(),
        users: await usersCursor.all()
      };
    }
  };
}

module.exports = { createUserDirectory };
