// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The ACCESS HOLDERS — "who holds this repository's access", computed ONCE
// and shared by every surface that asks (#2192).
//
// WHY THIS EXISTS (measured 2026-11-26): every AccessPanel mount fired
// ~12 Keycloak admin calls in ONE second — the panel's read, its group
// search and its user search each asked the same question (which users and
// groups hold this repository's two scope roles) and each asked it again
// through a different door. For a repository with no grant yet every one of
// those calls 404s (the role does not exist), so the panel's mount cost a
// dozen round-trips to learn "nobody holds it yet".
//
// The computation is now ONE function with ONE memo:
//
//   the panel's read, the summary and the two pickers' searches all read
//   the same answer — so the second and third asking cost NOTHING.
//
// The memo is invalidated by the writes that change the answer (grant /
// revoke / toggle) — so a grant still shows up at once. The TTL is only
// the safety net for a grant made outside this server.
//
// The ROLE STATE travels with it: "this repository's read role does not
// exist yet" is a fact the panel can show, and the reason the 404 fan-out
// happened at all.

'use strict';

const keycloakAccess = require('./keycloak-access-service');
const { logger } = require('../shared-lib/logger');

const LEVELS = ['read', 'admin'];

/**
 * How long the holders' memo may be served. The writes that change it
 * (grant / revoke) invalidate it at once; this only bounds an answer
 * changed by something else.
 */
const HOLDERS_TTL_MS = 30_000;

const memo = new Map(); // repo_id -> { at, value }

/** The scope string a repository's access level is named as. */
function scopeFor(repoId, level) {
  return `okf:t:${repoId}:${level}`;
}

/**
 * Merge one level's holders into the rows the panel renders: a user who
 * holds BOTH levels is ONE row carrying both, and the same for a group.
 *
 * @param {Array<{user_id: string, username: string, via: string}>} userRows
 * @param {Array<{group_id: string, name: string}>} groupRows
 * @param {string} level
 * @param {'user'|'role'} via - how this level's holder holds the access
 */
function mergeLevel(userRows, groupRows, level, users, groups, via) {
  users.forEach((u) => {
    const row = userRows.find((h) => h.user_id === u.id);
    if (row) {
      if (!row.levels.includes(level)) row.levels.push(level);
    } else {
      userRows.push({ user_id: u.id, username: u.username, levels: [level], via });
    }
  });
  groups.forEach((g) => {
    const row = groupRows.find((h) => h.group_id === g.id);
    if (row) {
      if (!row.levels.includes(level)) row.levels.push(level);
    } else {
      groupRows.push({ group_id: g.id, name: g.name, levels: [level] });
    }
  });
}

/**
 * The holders — computed, or served from the memo.
 *
 * @param {object} repo - the repository doc (its repo_id is the scope root)
 * @param {{fresh?: boolean}} [opts] - `fresh` bypasses the memo (tests)
 * @returns {Promise<{user_holders: Array, group_holders: Array, levels: Object, role_state: Object}>}
 */
async function holdersFor(repo, opts = {}) {
  const repoId = repo.repo_id;
  if (!repoId) throw new Error('holdersFor needs a repository');
  const cached = memo.get(repoId);
  if (!opts.fresh && cached && Date.now() - cached.at < HOLDERS_TTL_MS) {
    // The memo HIT is the whole point of the service: the second and third
    // asking cost NOTHING. Logged, because a silent cache is invisible to
    // whoever wonders why the answer is the same twice.
    logger.info('OKF access: holders served from the memo', {
      repo_id: repoId,
      age_ms: Date.now() - cached.at,
      users: cached.value.user_holders.length,
      groups: cached.value.group_holders.length
    });
    return cached.value;
  }
  const levels = {};
  const roleState = {};
  for (const level of LEVELS) {
    const scope = scopeFor(repoId, level);
    const attributeUsers = await keycloakAccess.usersWithAttribute(scope);
    let members = { users: [], groups: [], roleExists: true };
    try {
      members = await keycloakAccess.roleMembers(scope);
    } catch (err) {
      // A role that was never created has no members. The 404 is not an
      // error — it is the answer ("no grant ever ran").
      if (!err || err.statusCode !== 404) throw err;
      members = { users: [], groups: [], roleExists: false };
    }
    levels[level] = {
      users: attributeUsers || [],
      groups: members.groups || [],
      role_users: members.users || []
    };
    roleState[scope] = members.roleExists === false ? 'missing' : 'present';
  }

  const userRows = [];
  const groupRows = [];
  for (const level of LEVELS) {
    mergeLevel(userRows, groupRows, level, levels[level].users, levels[level].groups, 'user');
    // direct user-role assignments (not via attribute) count as user holders
    mergeLevel(userRows, groupRows, level, levels[level].role_users, [], 'role');
  }

  const value = { user_holders: userRows, group_holders: groupRows, levels, role_state: roleState };
  memo.set(repoId, { at: Date.now(), value });
  logger.info('OKF access: holders computed', {
    repo_id: repoId,
    users: userRows.length,
    groups: groupRows.length,
    role_state: roleState
  });
  return value;
}

/**
 * The holders of ONE level — the grant picker's "already has access" set.
 *
 * @param {object} repo
 * @param {string} level
 */
async function holdersAtLevel(repo, level) {
  const value = await holdersFor(repo);
  const at = value.levels[level] || { users: [], groups: [], role_users: [] };
  return {
    users: [...(at.users || []), ...(at.role_users || [])],
    groups: at.groups || []
  };
}

/** A write changed the answer — drop the memo for this repository. */
function invalidate(repoId) {
  if (repoId) memo.delete(repoId);
  else memo.clear();
  logger.info('OKF access: holders memo invalidated', { repo_id: repoId || 'all' });
}

/** Test hook: drop the memo (the TTL governs in production). */
function _resetHoldersCache() {
  memo.clear();
}

module.exports = {
  holdersFor,
  holdersAtLevel,
  invalidate,
  LEVELS,
  HOLDERS_TTL_MS,
  _resetHoldersCache
};
