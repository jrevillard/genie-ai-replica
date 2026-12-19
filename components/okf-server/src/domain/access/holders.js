// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// DOMAIN — the ACCESS HOLDERS (MR 3e of the hexagonal carry-over, #2711):
// "who holds this repository's access", computed ONCE and shared by every
// surface that asks (#2192).
//
// WHY THIS EXISTS (measured 2026-11-26): every AccessPanel mount fired
// ~12 Keycloak admin calls in ONE second — the panel's read, its group
// search and its user search each asked the same question (which users and
// groups hold this repository's two scope roles) and each asked it again
// through a different door. For a repository with no grant yet every one of
// those calls 404s (the role does not exist), so the panel's mount cost a
// dozen round-trips to learn "nobody holds it yet".
//
// The computation is now ONE function per LEVEL, with ONE memo per level:
//
//   the panel's read, the summary and the two pickers' searches all read
//   the same answer — so the second and third asking cost NOTHING.
//
// PER LEVEL, not per repository: the pickers only ever need the READ level,
// and a failure in the ADMIN level must not break them (the picker's blast
// radius is the level it asked for — the code before this wave read only
// `okf:t:<repo>:read`).
//
// The memo is invalidated by the writes that change the answer (grant /
// revoke) — so a grant still shows up at once. The TTL is only the safety
// net for a grant made outside this server.
//
// The ROLE STATE travels with it: "this repository's read role does not
// exist yet" is a fact the panel can show, and the reason the 404 fan-out
// happened at all.

const { assertPort } = require('../port-check');
const { PORT_MEMBERS } = require('../../ports/access-directory');

const LEVELS = ['read', 'admin'];

/**
 * How long a level's holders may be served. The writes that change it
 * (grant / revoke) invalidate it at once; this only bounds an answer
 * changed by something else.
 */
const HOLDERS_TTL_MS = 30_000;

/**
 * @param {{
 *   directory: {usersWithAttribute: Function, roleMembers: Function},
 *   logger: {info: Function, error: Function, warn: Function, debug: Function},
 *   clockNow?: () => number
 * }} deps — clockNow is injectable (the seam tests age time); default
 *   Date.now is byte-parity with the legacy module-level reads.
 */
function createAccessHolders({ directory, logger, clockNow = Date.now }) {
  assertPort(directory, 'access-directory', PORT_MEMBERS);

  /**
   * memo: repo_id -> { levels: { <level>: { at, value } } }
   *
   * A PER-LEVEL memo: the read level and the admin level are computed (and
   * cached) independently, so a surface that only needs one of them never
   * pays for the other — and a failure in one level never breaks the other.
   */
  const memo = new Map();

  /**
   * generations: repo_id -> number.
   *
   * The generation counter that makes the invalidation race-safe: a write
   * that lands WHILE a computation is in flight bumps the generation, and the
   * completing computation sees the bump and refuses to cache its now-stale
   * answer. Without it, a grant during a computation would be overwritten by
   * the pre-grant answer it was still computing — and the grant would stay
   * invisible for a whole TTL.
   */
  const generations = new Map();

  /** The scope string a repository's access level is named as. */
  function scopeFor(repoId, level) {
    return `okf:t:${repoId}:${level}`;
  }

  /**
   * The minimal shape of a Keycloak user this service keeps.
   *
   * Keycloak answers with the WHOLE user representation (email, name,
   * attributes). Only the id and the username ever reach the response, and
   * this service holds its answer in a process-lifetime memo — so the memo
   * keeps the two fields it needs and nothing else.
   */
  function projectUser(u) {
    return { id: u && u.id, username: u && u.username };
  }

  /** The minimal shape of a Keycloak group this service keeps. */
  function projectGroup(g) {
    return { id: g && g.id, name: g && g.name };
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
   * Compute ONE level's holders from Keycloak.
   *
   * @param {string} repoId
   * @param {string} level
<<<<<<< HEAD
   * @param {string} [version] - the repository's access version (the
   *   cross-replica stamp); the role lookup carries it so the negative
   *   cache answers only for the version it was computed under.
   */
  async function computeLevel(repoId, level, version) {
=======
   */
  async function computeLevel(repoId, level) {
>>>>>>> origin/main
    const scope = scopeFor(repoId, level);
    const attributeUsers = await directory.usersWithAttribute(scope);
    let members;
    try {
<<<<<<< HEAD
      members = await directory.roleMembers(scope, { version });
=======
      members = await directory.roleMembers(scope);
>>>>>>> origin/main
    } catch (err) {
      // A role that was never created has no members. The 404 is not an
      // error — it is the answer ("no grant ever ran"), and the role state
      // must say so.
      if (!err || err.statusCode !== 404) throw err;
      members = { users: [], groups: [], roleExists: false };
    }
    return {
      users: (attributeUsers || []).map(projectUser),
      groups: (members.groups || []).map(projectGroup),
      role_users: (members.users || []).map(projectUser),
      role_exists: members.roleExists !== false
    };
  }

  /**
   * One level's holders — computed, or served from the memo.
   *
   * @param {string} repoId
   * @param {string} level
<<<<<<< HEAD
   * @param {string} [version] - the repository's access version. A memo
   *   entry computed under another version is stale: a grant landed (on
   *   this replica or another), so the cached answer may predate it.
   */
  async function levelValue(repoId, level, version) {
    const entry = memo.get(repoId);
    const cached = entry && entry.levels[level];
    if (cached && cached.version === version && clockNow() - cached.at < HOLDERS_TTL_MS) {
=======
   */
  async function levelValue(repoId, level) {
    const entry = memo.get(repoId);
    const cached = entry && entry.levels[level];
    if (cached && clockNow() - cached.at < HOLDERS_TTL_MS) {
>>>>>>> origin/main
      // The memo HIT is the whole point of the service: the second and third
      // asking cost NOTHING. Logged, because a silent cache is invisible to
      // whoever wonders why the answer is the same twice.
      logger.info('OKF access: holders served from the memo', {
        repo_id: repoId,
        level,
        age_ms: clockNow() - cached.at,
        users: cached.value.users.length + cached.value.role_users.length,
        groups: cached.value.groups.length
      });
      return cached.value;
    }

    const generation = generations.get(repoId) || 0;
<<<<<<< HEAD
    const value = await computeLevel(repoId, level, version);

    if ((generations.get(repoId) || 0) === generation) {
      const bucket = memo.get(repoId) || { levels: {} };
      bucket.levels[level] = { at: clockNow(), value, version };
=======
    const value = await computeLevel(repoId, level);

    if ((generations.get(repoId) || 0) === generation) {
      const bucket = memo.get(repoId) || { levels: {} };
      bucket.levels[level] = { at: clockNow(), value };
>>>>>>> origin/main
      memo.set(repoId, bucket);
      pruneExpired();
      logger.info('OKF access: holders computed', {
        repo_id: repoId,
        level,
        users: value.users.length + value.role_users.length,
        groups: value.groups.length,
        role_exists: value.role_exists
      });
    } else {
      // A grant or a revoke landed while this was in flight. Its
      // invalidation must NOT be overwritten by the answer we were computing
      // before it — so this answer is returned to THIS caller but never
      // cached: the next asking recomputes.
      logger.info('OKF access: holders computed but NOT cached — a write landed during the computation', {
        repo_id: repoId,
        level
      });
    }
    return value;
  }

  /** Drop the entries whose TTL has passed — the memo is a cache, not a store. */
  function pruneExpired() {
    const now = clockNow();
    for (const [repoId, bucket] of memo) {
      const live = Object.keys(bucket.levels).some((level) => now - bucket.levels[level].at < HOLDERS_TTL_MS);
      if (!live) memo.delete(repoId);
    }
  }

  /**
   * The holders — computed, or served from the memo.
   *
   * @param {object} repo - the repository doc (its repo_id is the scope root)
   * @param {{levels?: string[]}} [opts] - the levels to answer for (default: both)
   * @returns {Promise<{user_holders: Array, group_holders: Array, levels: Object, role_state: Object}>}
   */
  async function holdersFor(repo, opts = {}) {
    const repoId = repo.repo_id;
    if (!repoId) throw new Error('holdersFor needs a repository');
    const wanted = opts.levels && opts.levels.length ? opts.levels : LEVELS;
    const levels = {};
    const roleState = {};
<<<<<<< HEAD
    // #2498 - the repository's access version: the cross-replica stamp that
    // says "the access state moved since this answer was computed".
    const version = repo.access_version;
    for (const level of wanted) {
      const value = await levelValue(repoId, level, version);
=======
    for (const level of wanted) {
      const value = await levelValue(repoId, level);
>>>>>>> origin/main
      levels[level] = value;
      roleState[scopeFor(repoId, level)] = value.role_exists ? 'present' : 'missing';
    }

    const userRows = [];
    const groupRows = [];
    // The ATTRIBUTE holders of every level first, then the role members —
    // the order the read model had before this wave, so a holder who holds
    // ANY level by attribute is still reported as via 'user' and the rows
    // still render in the order the panel showed them.
    for (const level of LEVELS) {
      const at = levels[level];
      if (!at) continue;
      mergeLevel(userRows, groupRows, level, at.users, [], 'user');
    }
    for (const level of LEVELS) {
      const at = levels[level];
      if (!at) continue;
      // direct user-role assignments (not via attribute) count as user holders
      mergeLevel(userRows, groupRows, level, at.role_users, at.groups, 'role');
    }

    return { user_holders: userRows, group_holders: groupRows, levels, role_state: roleState };
  }

  /**
   * The holders of ONE level — the grant picker's "already has access" set.
   *
   * Only that level is computed: the picker needs the READ level, and a
   * failure in the ADMIN level must not take the picker down with it.
   *
   * @param {object} repo
   * @param {string} level
   */
  async function holdersAtLevel(repo, level) {
<<<<<<< HEAD
    // The picker feeds has_access, so it honours the same version stamp.
    const value = await levelValue(repo.repo_id, level, repo.access_version);
=======
    const value = await levelValue(repo.repo_id, level);
>>>>>>> origin/main
    return {
      users: [...(value.users || []), ...(value.role_users || [])],
      groups: value.groups || []
    };
  }

  /** A write changed the answer — drop the memo for this repository. */
  function invalidate(repoId) {
    if (repoId) {
      // The generation bump is what makes the invalidation race-safe: a
      // computation already in flight will see it and refuse to cache.
      generations.set(repoId, (generations.get(repoId) || 0) + 1);
      memo.delete(repoId);
    } else {
      memo.clear();
      generations.clear();
    }
    logger.info('OKF access: holders memo invalidated', { repo_id: repoId || 'all' });
  }

  /** Test hook: drop the memo (the TTL governs in production). */
  function _resetHoldersCache() {
    memo.clear();
    generations.clear();
  }

  return {
    holdersFor,
    holdersAtLevel,
    invalidate,
    LEVELS,
    HOLDERS_TTL_MS,
    _resetHoldersCache
  };
}

module.exports = { createAccessHolders };
