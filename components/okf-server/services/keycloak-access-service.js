// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Story 6-1c — the GRANT/REVOKE facility, built for enterprise scale.
//
// TWO grant mechanisms, both consumed by the same enforcement (the token's
// okf-scopes list — middleware/auth.js merges all sources):
//   1. PER-USER attribute grants: `okf:{tenant}:{repo}:{level}` entries in
//      the user's okf_scopes attribute (the realm's existing user-attribute
//      protocol mapper ships them in the JWT). Auditable per user, visible
//      in the Keycloak admin console.
//   2. GROUP grants via ROLES NAMED AS SCOPE STRINGS: the facility creates
//      a realm role per (repo, level) — name == the scope string — and
//      assigns it to a GROUP; every member inherits it in
//      realm_access.roles at token mint (verified live on KC 26). One
//      operation scales to any member count; Keycloak manages bulk
//      membership natively.
//
// Holder enumeration is SERVER-SIDE: Keycloak attribute search
// (GET /users?q=okf_scopes:<scope>) and role-member endpoints
// (/roles/{name}/users, /roles/{name}/groups — colons in role names are
// legal path characters, sent RAW). The first cut listed the whole realm
// client-side with a 300-user cap — a prototype decision that does not
// survive enterprise scale and was replaced wholesale.
//
// Auth mode: the genie-proxy-client service account. okf-server gets its
// OWN credentials (KC_OKF_ACCESS_CLIENT_ID/SECRET): empty secret = the
// facility is UNCONFIGURED and the access routes answer 503 — enforcement
// (access-control-service) never needs Keycloak and keeps working.

// The DEEP shared-lib spelling (Docker-resolved; the barrel would drag
// shared/lib's whole world — validator, geoip-lite — which okf-server does
// not ship). See components/CLAUDE.md § deep imports.
const { createClientCredentialsMinter } = require('../shared-lib/client-credentials');
const { logger } = require('../shared-lib/logger');

const KEYCLOAK_URL = process.env.KEYCLOAK_URL;
const KEYCLOAK_REALM = process.env.KEYCLOAK_REALM;
const CLIENT_ID = process.env.KC_OKF_ACCESS_CLIENT_ID || 'genie-proxy-client';
const CLIENT_SECRET = process.env.KC_OKF_ACCESS_CLIENT_SECRET || '';

const FETCH_TIMEOUT_MS = 10_000;
const USERS_PAGE = 100; // per-page ceiling for paginated user queries

// ONE client-credentials minter (#1168): the old cache here held the bare
// token STRING with no expiry — a dead token was discovered on the wire by
// the 401 retry, one wasted roundtrip per expiry. The shared minter caches
// with the token's own expires_in (refreshed before death) and single-flights
// concurrent refreshes. Built LAZILY (first use) so the endpoint derives from
// the env as it stands when the service is first exercised (the historical
// test pattern stages env after module load).
let _minter = null;
function minter() {
  if (!_minter) {
    // The load-time consts FIRST (the require-time capture contract — one
    // suite stages env only around the require), falling back to the env
    // AS IT STANDS at first use (the other suite stages env per test after
    // load; the historical mint URL was built from the same consts either
    // way, and the fetch seam is URL-agnostic).
    const kcUrl = KEYCLOAK_URL || process.env.KEYCLOAK_URL;
    const kcRealm = KEYCLOAK_REALM || process.env.KEYCLOAK_REALM;
    _minter = createClientCredentialsMinter({
      clientId: CLIENT_ID || process.env.KC_OKF_ACCESS_CLIENT_ID || 'genie-proxy-client',
      clientSecret: CLIENT_SECRET || process.env.KC_OKF_ACCESS_CLIENT_SECRET || '',
      tokenEndpoints: kcUrl && kcRealm ? [`${kcUrl}/realms/${kcRealm}/protocol/openid-connect/token`] : [],
      timeoutMs: FETCH_TIMEOUT_MS,
      logger
    });
  }
  return _minter;
}

function isConfigured() {
  return Boolean(KEYCLOAK_URL && KEYCLOAK_REALM && CLIENT_ID && CLIENT_SECRET);
}

async function getServiceAccountToken(forceRefresh = false) {
  try {
    return await minter().getToken(forceRefresh);
  } catch (err) {
    // The shared minter's failure names every endpoint it tried; the
    // route contract here stays the historical 502.
    logger.error('OKF access: service account token failed', { error: err.message.slice(0, 300) });
    throw Object.assign(new Error(`service account token failed: ${err.message.slice(0, 120)}`), { statusCode: 502 });
  }
}

async function adminApi(method, path, body = null, retried = false) {
  const token = await getServiceAccountToken();
  const options = {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  };
  if (body !== null) options.body = JSON.stringify(body);
  const response = await fetch(`${KEYCLOAK_URL}/admin/realms/${KEYCLOAK_REALM}${path}`, options);
  // Token expiry between calls — one refresh retry (the minter's cache is
  // invalidated so the replay mints fresh, not the just-rejected token).
  if (response.status === 401 && !retried) {
    minter().invalidate();
    return adminApi(method, path, body, true);
  }
  return response;
}

async function jsonOrThrow(r, what) {
  if (!r.ok) {
    const text = await r.text();
    logger.error(`OKF access: ${what} failed`, { status: r.status, body: text.slice(0, 300) });
    throw Object.assign(new Error(`${what} failed: ${r.status}`), { statusCode: r.status === 404 ? 404 : 502 });
  }
  // Keycloak returns 201 with an EMPTY body for POST /roles and POST /groups
  // (and 204 for the mapping writes). Parsing an empty body throws
  // "Unexpected end of JSON input" and surfaced as the grant-group 500
  // (2026-10-17) — read the text first, parse only when there is content.
  const text = await r.text();
  if (!text) return null;
  return JSON.parse(text);
}

/** Exact-username lookup → the Keycloak user representation (or null). */
async function findUserByUsername(username) {
  const users = await jsonOrThrow(
    await adminApi('GET', `/users?username=${encodeURIComponent(username)}&exact=true&max=2`),
    'user lookup'
  );
  return users.length === 1 ? users[0] : null;
}

/**
 * General user search for the grant picker (steward types a name, picks from
 * results). SERVER-SIDE q search across username/email/first/last — never a
 * full realm listing. One page (the picker is incremental; the steward
 * narrows with the query).
 */
async function searchUsers(term, limit = 50) {
  const max = Math.max(1, Math.min(100, limit));
  const q = (term || '').trim();
  const suffix = `first=0&max=${max}`;
  const path = q ? `/users?q=${encodeURIComponent(q)}&${suffix}` : `/users?${suffix}`;
  const users = await jsonOrThrow(await adminApi('GET', path), 'user search');
  return users.map(minimalUser);
}

/** Total users matching a query (the picker's "select all N matching" bar).
 * Empty q = whole realm count. */
async function countUsers(term) {
  const q = (term || '').trim();
  const path = q ? `/users/count?q=${encodeURIComponent(q)}` : '/users/count';
  return jsonOrThrow(await adminApi('GET', path), 'user count');
}

/** EVERY user matching a query, all pages — the grant-by-search bulk path
 * ("grant all N users matching '<q>'"). Hard cap as a runaway guard; a realm
 * so large that matching users exceed it should use GROUP grants instead. */
async function usersMatching(term, cap = 10000) {
  const q = (term || '').trim();
  const out = [];
  let first = 0;
  for (;;) {
    const path = `/users?q=${encodeURIComponent(q)}&first=${first}&max=${USERS_PAGE}`;
    const page = await jsonOrThrow(await adminApi('GET', path), 'user search (bulk)');
    out.push(...page);
    if (page.length < USERS_PAGE || out.length >= cap) return out.slice(0, cap);
    first += USERS_PAGE;
  }
}

/** Keep only what the picker + grant paths need — never leak full profiles. */
function minimalUser(u) {
  return {
    id: u.id,
    username: u.username,
    name: [u.firstName, u.lastName].filter(Boolean).join(' ') || null,
    email: u.email || null,
    enabled: u.enabled !== false
  };
}

/**
 * Users holding a specific scope entry, via SERVER-SIDE attribute search
 * (KC 19+ `?q=attr:value`; colon-laden values verified live on KC 26).
 * Paginated — no cap, no client-side realm listing.
 */
async function usersWithAttribute(scope) {
  const out = [];
  let first = 0;
  for (;;) {
    const page = await jsonOrThrow(
      await adminApi('GET', `/users?q=${encodeURIComponent(`okf_scopes:${scope}`)}&first=${first}&max=${USERS_PAGE}`),
      'attribute search'
    );
    out.push(...page);
    if (page.length < USERS_PAGE) return out;
    first += USERS_PAGE;
  }
}

/** Server-side group search for the grant combobox (KC `?search=` matches
 * names, recursive; we return the top-level hits). */
async function searchGroups(term, limit = 50) {
  const max = Math.max(1, Math.min(100, limit));
  const q = (term || '').trim();
  const path = `/groups?search=${encodeURIComponent(q)}&max=${max}`;
  const groups = await jsonOrThrow(await adminApi('GET', path), 'group search');
  return groups.map((g) => ({ id: g.id, name: g.name }));
}

/** Ensure a realm role NAMED as the scope string exists; return its full representation. */
async function ensureRole(scope) {
  try {
    const role = await jsonOrThrow(await adminApi('GET', `/roles/${scope}`), 'role fetch');
    // The role EXISTS — a negative entry about it is stale, and any lookup
    // already in flight must not re-create that entry behind our back.
    missingRoles.delete(scope);
    bumpRoleGeneration(scope);
    return role;
  } catch (err) {
    if (err.statusCode !== 404) throw err;
  }
  await jsonOrThrow(await adminApi('POST', '/roles', { name: scope }), 'role create');
  // The role now exists — the negative entry would hide the members it
  // just gained.
  missingRoles.delete(scope);
  bumpRoleGeneration(scope);
  return jsonOrThrow(await adminApi('GET', `/roles/${scope}`), 'role fetch');
}

/**
 * The REALM roles a group carries. This is the group → scope direction: a
 * group grant is a realm role whose NAME is a scope string, and a member of
 * the group carries that role in `realm_access.roles` — the reduction the
 * Evaluation Context resolves through (a multi-group token's scope list).
 *
 * @param {string} groupId - the group's Keycloak id
 * @returns {Promise<Array<{id: string, name: string}>>} the realm role mappings
 */
async function groupRealmRoles(groupId) {
  const roles = await jsonOrThrow(
    // ENCODED: the group id reaches this path from a caller-supplied
    // principal reference. Unencoded, a reference like `../roles` escapes the
    // `/groups/{id}` segment and reads a different admin-API collection
    // (measured 2026-11-22). The id is an opaque Keycloak uuid, so
    // encoding costs nothing and closes the traversal.
    await adminApi('GET', `/groups/${encodeURIComponent(groupId)}/role-mappings/realm`),
    'group role mappings'
  );
  return Array.isArray(roles) ? roles : [];
}

/** Find a top-level group by exact name (search is substring; match client-side). */
async function findGroupByName(name) {
  const groups = await jsonOrThrow(
    await adminApi('GET', `/groups?search=${encodeURIComponent(name)}&max=100`),
    'group search'
  );
  return groups.find((g) => g.name === name) || null;
}

/**
 * The MEMBERS of a group — the "who does this membership stand for" surface
 * the evaluation-context composer shows an operator.
 *
 * ENCODED: the group id reaches this path from a caller-supplied principal
 * reference, exactly like `groupRealmRoles` above — unencoded, a reference
 * like `../users` escapes the `/groups/{id}` segment.
 *
 * The username and the id only: the composer needs to name the people a
 * membership stands for, and the email is not that.
 */
async function groupMembers(groupId) {
  // PAGED, and capped: Keycloak's admin API returns at most `max` rows per
  // call with no server-side "there are more" marker. Five pages of 200 is
  // far beyond any membership a composer pass needs to reason about — and
  // when even that is not enough, the caller is TOLD (`truncated`) instead
  // of being shown a smaller population as if it were the whole one.
  const PAGE = 200;
  const MAX_PAGES = 5;
  const members = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const rows = await jsonOrThrow(
      await adminApi('GET', `/groups/${encodeURIComponent(groupId)}/members?max=${PAGE}&first=${page * PAGE}`),
      'group members'
    );
    const mapped = (Array.isArray(rows) ? rows : []).map((u) => ({
      id: u.id,
      username: u.username || null
    }));
    members.push(...mapped);
    if (mapped.length < PAGE) return { members, truncated: false };
  }
  return { members, truncated: true };
}

/** Create the group if missing; return its representation. */
async function ensureGroup(name) {
  const existing = await findGroupByName(name);
  if (existing) return existing;
  await jsonOrThrow(await adminApi('POST', '/groups', { name }), 'group create');
  const created = await findGroupByName(name);
  if (!created) throw Object.assign(new Error('group create succeeded but group not found'), { statusCode: 502 });
  return created;
}

/**
 * Assign / remove a role on a group. The role-mappings endpoint needs the
 * FULL representation (id + name) — a name-only body 404s (verified live).
 */
async function setGroupRole(group, role, assign) {
  const verb = assign ? 'POST' : 'DELETE';
  await jsonOrThrow(
    await adminApi(verb, `/groups/${group.id}/role-mappings/realm`, [{ id: role.id, name: role.name }]),
    'group role mapping'
  );
}

/**
 * The roles that do NOT exist yet — the NEGATIVE cache (#2192).
 *
 * A role named as a scope string is created by the first grant, and a grant
 * runs through THIS server (which drops the entry below). Until then every
 * lookup 404s — and the Access panel asked Keycloak the same question
 * three times in one second, on every mount (measured 2026-11-26: ~12
 * admin calls, all 404s, for a repository with no grant yet).
 *
 * A 404 here is a FACT ("no grant ever ran"), not a transient failure, so
 * it is cached: the entry lives for the SESSION TTL — a role created
 * outside this server is picked up when it expires — and the grant that
 * creates the role invalidates it at once.
 */
// #2498 — the entry carries the ACCESS VERSION it was computed under: a
// grant made on ANOTHER replica bumps the repository's version, and the
// negative entry of the OLD version no longer answers for the new one.
// Without it the cache hid a grant for the whole TTL (30 minutes) on every
// replica but the one that served the grant.
const missingRoles = new Map(); // scope -> { at, version }
const MISSING_ROLE_TTL_MS = 30 * 60 * 1000; // the session TTL (Keycloak's SSO idle timeout)

/**
 * roleGenerations: scope -> number.
 *
 * The counter that makes the negative cache race-safe: `ensureRole` bumps
 * it when it proves the role exists, so a lookup that was already in flight
 * (and already saw a 404) refuses to re-create the negative entry behind
 * the grant's back. Without it, a slow Keycloak answer could re-poison the
 * cache for a role that had just been created — hiding the fresh grant for
 * the whole TTL.
 */
const roleGenerations = new Map();

function bumpRoleGeneration(scope) {
  roleGenerations.set(scope, (roleGenerations.get(scope) || 0) + 1);
}

/**
 * Is this scope's role known to be missing?
 *
 * @param {string} scope - the scope string
 * @param {string} [version] - the access version the answer is asked for.
 *   An entry computed under another version answers nothing (#2498): the
 *   access state moved, so the "no grant ever ran" fact may be stale.
 */
function roleIsMissing(scope, version) {
  const entry = missingRoles.get(scope);
  if (!entry) return false;
  if (Date.now() - entry.at >= MISSING_ROLE_TTL_MS) {
    missingRoles.delete(scope);
    return false;
  }
  if (entry.version !== version) return false;
  return true;
}

/** Direct user members + groups holding the role (raw-colon paths — verified live). */
/**
 * The members of a scope's realm role.
 *
 * @param {string} scope - the scope string
 * @param {{version?: string}} [opts] - the access version the answer is
 *   asked for (see roleIsMissing)
 */
async function roleMembers(scope, opts = {}) {
  // A role that does not exist yet (no grant ever ran, or the realm lost it)
  // HAS no members — Keycloak 404s both member listings. The groups leg always
  // treated that as empty; the users leg threw, surfacing "An error occurred"
  // in the Access panel the first time a repo without a prior grant was
  // opened (live 2026-10-24: "OKF access: role users failed").
  //
  // #2192 — the negative cache: a role that is known missing is answered
  // without asking Keycloak at all.
  if (roleIsMissing(scope, opts.version)) {
    // The negative cache HIT: the answer is known, and asking Keycloak
    // again would cost a round-trip to learn the same thing.
    logger.info('OKF access: role lookup answered from the negative cache', { scope });
    return { users: [], groups: [], roleExists: false };
  }
  const generation = roleGenerations.get(scope) || 0;
  let users;
  let usersMissing = false;
  try {
    users = await jsonOrThrow(await adminApi('GET', `/roles/${scope}/users?max=${USERS_PAGE}`), 'role users');
  } catch (err) {
    if (err.statusCode !== 404) throw err;
    users = [];
    usersMissing = true;
  }
  let groups;
  let groupsMissing = false;
  try {
    groups = await jsonOrThrow(await adminApi('GET', `/roles/${scope}/groups?max=${USERS_PAGE}`), 'role groups');
  } catch (err) {
    if (err.statusCode !== 404) throw err;
    groups = [];
    groupsMissing = true;
  }
  const roleExists = !(usersMissing || groupsMissing);
  if (!roleExists && usersMissing && groupsMissing) {
    // BOTH member listings 404 — the role genuinely does not exist. This is
    // the fact the negative cache is for.
    if ((roleGenerations.get(scope) || 0) === generation) {
      missingRoles.set(scope, { at: Date.now(), version: opts.version });
      logger.info('OKF access: role does not exist — negative-cached', { scope });
    } else {
      // A grant created the role while this lookup was in flight: the
      // negative entry would hide the grant it just made.
      logger.info('OKF access: role does not exist — NOT negative-cached (a grant landed during the lookup)', {
        scope
      });
    }
  } else if (!roleExists) {
    // A PARTIAL failure: one leg 404'd and the other answered. The role
    // may well exist (it was created between the two legs) — so the partial
    // answer is returned as it is, and NOTHING is cached. Caching a partial
    // as "no members" would hide a real grant for the whole TTL.
    logger.info('OKF access: role lookup partially failed — not negative-cached', {
      scope,
      users_missing: usersMissing,
      groups_missing: groupsMissing
    });
  }
  return { users, groups, roleExists };
}

/** Read a user's okf_scopes attribute (always an array). */
function userScopes(user) {
  const raw = user && user.attributes && user.attributes.okf_scopes;
  return Array.isArray(raw) ? raw.filter((s) => typeof s === 'string') : [];
}

/** Write the user's okf_scopes attribute (merge-preserving other attributes). */
async function setUserScopes(user, scopes) {
  const attributes = { ...(user.attributes || {}), okf_scopes: [...new Set(scopes)] };
  const r = await adminApi('PUT', `/users/${user.id}`, { ...user, attributes });
  if (!r.ok && r.status !== 204) {
    const text = await r.text();
    logger.error('OKF access: user attribute write failed', { status: r.status, body: text.slice(0, 300) });
    throw Object.assign(new Error(`user attribute write failed: ${r.status}`), { statusCode: 502 });
  }
}

module.exports = {
  isConfigured,
  findUserByUsername,
  searchUsers,
  searchGroups,
  countUsers,
  usersMatching,
  usersWithAttribute,
  ensureRole,
  groupRealmRoles,
  groupMembers,
  ensureGroup,
  findGroupByName,
  setGroupRole,
  roleMembers,
  userScopes,
  setUserScopes,
  _clearTokenCache() {
    if (_minter) _minter.invalidate();
  },
  /** Test hook: drop the negative role cache (the TTL governs in production). */
  _resetRoleCache() {
    missingRoles.clear();
    roleGenerations.clear();
  },
  MISSING_ROLE_TTL_MS
};
