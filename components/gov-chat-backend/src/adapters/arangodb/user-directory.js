// The ArangoDB connector of the user-directory port. It owns the AQL, the
// `users` collection name and the admin user projection; the admin service
// keeps its pagination policy, logging and response assembly.

const { aql } = require('arangojs');
const { drain } = require('./cursor');
const { BUILTIN_ROLES, BUILTIN_ROLE_PREFIX } = require('../../domain/user/keycloak-roles');

// The role exclusion, built from the one vocabulary.
const BUILTIN_ROLE_FILTER = `${BUILTIN_ROLES.map((role) => `r != "${role}"`).join(
  ' AND '
)} AND r NOT LIKE "${BUILTIN_ROLE_PREFIX}%"`;
// One soft-delete policy for the admin listings below.
const NON_DELETED = 'u.deleted != true';

const { escapeLikePattern } = require('./like-pattern');

const COUNT_USERS_AQL = `
  RETURN LENGTH(FOR u IN users FILTER ${NON_DELETED} RETURN 1)
`;

const COUNT_NEW_USERS_AQL = `
  LET oneMonthAgo = DATE_SUBTRACT(DATE_NOW(), 1, "month")
  RETURN LENGTH(
    FOR u IN users
      FILTER ${NON_DELETED}
      FILTER DATE_TIMESTAMP(u.createdAt) >= DATE_TIMESTAMP(oneMonthAgo)
      RETURN 1
  )
`;

// The identity display name: the personal-identification one, else the
// legacy top-level name.
const USER_FULLNAME = `HAS(u, "personalIdentification") ? u.personalIdentification.fullName : u.name`;

// The identity fields both listings publish, in one place.
const USER_IDENTITY_FIELDS = `
      _key: u._key,
      loginName: u.loginName,
      email: u.email,
      fullName: ${USER_FULLNAME},
      roles: HAS(u, "roles") ? (FOR r IN u.roles FILTER ${BUILTIN_ROLE_FILTER} RETURN r) : (HAS(u, "role") ? [u.role] : [])`;

const LIST_RECENT_USERS_AQL = `
  FOR u IN users
    FILTER ${NON_DELETED}
    SORT u.updatedAt DESC
    LIMIT @limit
    RETURN {${USER_IDENTITY_FIELDS}
    }
`;

// The term filter is field-specific; the escaped LIKE pattern is bound as
// @term (or @exactTerm for the exact-email match).
const FILTER_CONDITIONS = {
  name: `
          LOWER(u.loginName) LIKE @term
          OR LOWER(u.name) LIKE @term
          OR (HAS(u, "personalIdentification") AND LOWER(u.personalIdentification.fullName) LIKE @term)
        `,
  email: `LOWER(u.email) LIKE @term`,
  role: `HAS(u, "roles") AND LENGTH(FOR r IN u.roles FILTER LOWER(r) LIKE @term RETURN 1) > 0`,
  all: `
          LOWER(u.loginName) LIKE @term
          OR LOWER(u.email) LIKE @term
          OR LOWER(u.name) LIKE @term
          OR (HAS(u, "personalIdentification") AND LOWER(u.personalIdentification.fullName) LIKE @term)
          OR (HAS(u, "roles") AND LENGTH(FOR r IN u.roles FILTER LOWER(r) LIKE @term RETURN 1) > 0)
        `
};

function buildFilter(field, term) {
  if (term != null && typeof term !== 'string') {
    // ?term=a&term=b arrives as an array.
    throw new TypeError('term must be a single string');
  }
  if (!term) return { filterParams: {}, filterCondition: '' };
  if (field === 'exactEmail') {
    return { filterParams: { exactTerm: term.toLowerCase() }, filterCondition: `LOWER(u.email) == @exactTerm` };
  }
  const filterParams = { term: `%${escapeLikePattern(term.toLowerCase())}%` };
  // hasOwn, not ?? : an inherited name (constructor, toString) is not a filter.
  const filterCondition = Object.hasOwn(FILTER_CONDITIONS, field) ? FILTER_CONDITIONS[field] : FILTER_CONDITIONS.all;
  return { filterParams, filterCondition };
}

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createUserDirectory({ getDb }) {
  // One numeric answer from one aggregate query.
  const count = async (query) => {
    const [total] = await drain(getDb(), query);
    return total ?? 0;
  };

  return {
    countUsers() {
      return count(COUNT_USERS_AQL);
    },

    countNewUsersInLastMonth() {
      return count(COUNT_NEW_USERS_AQL);
    },

    async findIdentity(userKey) {
      const cursor = await getDb().query(aql`
        FOR u IN users
          FILTER u._key == ${userKey}
          RETURN { sub: u.sub, issSub: u.iss_sub, erasedKey: u.erased_key }
      `);
      const user = await cursor.next();
      if (!user) return null;
      return {
        sub: user.sub || null,
        issSub: user.issSub || null,
        erasedKey: user.erasedKey || null
      };
    },

    async listRecentlyUpdatedUsers(limit) {
      if (!Number.isInteger(limit) || limit < 0) {
        throw new TypeError('listRecentlyUpdatedUsers needs a non-negative integer limit');
      }
      const cursor = await getDb().query(LIST_RECENT_USERS_AQL, { limit });
      return cursor.all();
    },

    async findUserIdentity(userId) {
      // Deliberately unfiltered by soft-delete: the Inspector resolves the
      // owner of an existing query, and a hidden owner hides the citation.
      const [user] = await drain(
        getDb(),
        `FOR u IN users
           FILTER u._key == @userId
           RETURN { fullName: ${USER_FULLNAME}, email: u.email }`,
        { userId }
      );
      if (!user) return null;
      return { fullName: user.fullName || null, email: user.email || null };
    },

    async searchUsers({ field, term, limit, offset }) {
      if (!Number.isInteger(limit) || limit < 0 || !Number.isInteger(offset) || offset < 0) {
        throw new TypeError('searchUsers needs non-negative integer limit and offset');
      }
      const { filterParams, filterCondition } = buildFilter(field, term);
      const optionalFilter = filterCondition ? `FILTER ${filterCondition}` : '';
      // LIMIT values stay bind vars — interpolating them into the query
      // text is an AQL injection sink.
      const countQuery = `
        RETURN LENGTH(
          FOR u IN users
            FILTER ${NON_DELETED}
            ${optionalFilter}
            RETURN 1
        )
      `;
      const usersQuery = `
        FOR u IN users
          FILTER ${NON_DELETED}
          ${optionalFilter}
          SORT u.updatedAt DESC
          LIMIT @offset, @limit
          RETURN {${USER_IDENTITY_FIELDS},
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
        total: (await countCursor.next()) ?? 0,
        users: await usersCursor.all()
      };
    }
  };
}

module.exports = { createUserDirectory };
