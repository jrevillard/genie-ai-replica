// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The okf-scope GRAMMAR and the pure derivation algebra — the single authority
// (Story 6.1b; carried verbatim from services/scope-authz-service.js when the
// logic moved into the hexagon). Pure: no I/O, no env, no logger. The
// env-dependent pair (currentScopeMode / deriveReadAuthz) lives in the
// factory in ./scope-authz.js.
//
// Semantics (the original inline callerAuthz hardening preserved; #2124
// 2026-12-07 narrowed the wildcard): `tools-admin` ⇒ superadmin; a
// grammar-valid scope whose repo segment is `*` is level-aware — an ADMIN
// wildcard (`okf:*:*:admin`) ⇒ superadmin, a READ wildcard
// (`okf:*:*:read`) ⇒ unrestricted READ (authorizedRepoIds null) but NOT
// superadmin (no restricted traversal, no steward class); exact repo
// segments accumulate; the LEVEL must be grammar-valid ('read'|'admin') —
// typo levels grant nothing; the tenant segment is currently ignored
// (6.1 consistency).

const LEVELS = ['read', 'admin'];

/** Parse `okf:{tenant}:{repo}:{read|admin}` → {tenant, repo, level} | null.
 * Level MUST be a grammar level — anything else (typos like 'write') is not a
 * scope and grants nothing. */
function parseOkfScope(scope) {
  if (typeof scope !== 'string') return null;
  const parts = scope.split(':');
  if (parts.length !== 4 || parts[0] !== 'okf') return null;
  if (!LEVELS.includes(parts[3])) return null;
  return { tenant: parts[1], repo: parts[2], level: parts[3] };
}

const LEVEL_SATISFIES = {
  read: (level) => level === 'read' || level === 'admin',
  admin: (level) => level === 'admin'
};

/**
 * The wildcard's LEVEL is what it grants (#2124, 2026-12-07). The old
 * level-blind `wildcard` flag made a READ wildcard byte-identical to the
 * admin wildcard, and every `authorizedRepoIds === null` consumer treated
 * it as superadmin — privilege escalation through a scope nobody's tooling
 * was supposed to mint. Now: admin wildcard ⇒ isSuperAdmin (unchanged);
 * read wildcard ⇒ unrestricted READ base (null set) with isSuperAdmin
 * false — the restricted fence, the steward class and the write surface
 * all key on isSuperAdmin, so a read wildcard never crosses them.
 * @param {string[]} okfScopes
 * @param {boolean} isSuperAdmin
 * @returns {{isSuperAdmin: boolean, authorizedRepoIds: Set<string>|null}} null = unrestricted (read wildcard OR superadmin)
 */
function deriveScopeAuthz(okfScopes, isSuperAdmin) {
  if (isSuperAdmin) return { isSuperAdmin: true, authorizedRepoIds: null };
  const scopes = Array.isArray(okfScopes) ? okfScopes : [];
  const repos = new Set();
  let wildcardAdmin = false;
  let wildcardRead = false;
  for (const scope of scopes) {
    const p = parseOkfScope(scope);
    if (!p) continue; // malformed or typo level — grants nothing
    if (p.repo === '*') {
      if (p.level === 'admin') wildcardAdmin = true;
      else wildcardRead = true;
    } else if (p.repo) repos.add(p.repo);
  }
  if (wildcardAdmin) return { isSuperAdmin: true, authorizedRepoIds: null };
  if (wildcardRead) return { isSuperAdmin: false, authorizedRepoIds: null };
  return { isSuperAdmin: false, authorizedRepoIds: repos };
}

/**
 * The BASE-SET selector shared by the three read views (resolver,
 * retrieval-config, evaluation-context): which universe does this caller's
 * base come from? Open mode bases EVERY caller on all rows (grants add on
 * top, they never remove); closed mode keeps the Story-6.1 exact list; the
 * null set (superadmin OR a read wildcard — unrestricted READ) sees all rows
 * in both modes, with the restricted fence applied by the caller afterwards.
 * ONE copy — the 2026-10-16 review collapsed the read-side rule into this
 * module for exactly this reason; the wildcard era hand-mirrored its base
 * predicate again (code review of !1308) and this selector re-collapses it.
 * NOT the same question as deriveReadAuthz's `unrestricted` (which folds in
 * open-mode scopelessness) — do not substitute that flag here.
 * @param {Set<string>|null} authorizedRepoIds
 * @param {'open'|'closed'} scopeMode
 * @param {Array<{repo_id: string}>} rows
 */
function baseWithinMode(authorizedRepoIds, scopeMode, rows) {
  return scopeMode === 'open' || authorizedRepoIds === null
    ? rows
    : rows.filter((r) => authorizedRepoIds.has(r.repo_id));
}

/**
 * The DEFAULT-OPEN test for the read side: does this caller hold ANY okf
 * scope entry in its token? Tested against the RAW claim list, never the
 * derived set — a caller scoped to a repo that is not currently serving has
 * a non-empty derived set and must NOT fall open, and a token whose okf
 * entries are all MALFORMED counts as "scoped" (the operator intended a
 * restriction; closed is its visible symptom, not a silent fall-open).
 * @param {string[]} okfScopes
 */
function hasAnyScopeEntry(okfScopes) {
  return Array.isArray(okfScopes) && okfScopes.length > 0;
}

module.exports = {
  parseOkfScope,
  LEVELS,
  LEVEL_SATISFIES,
  deriveScopeAuthz,
  baseWithinMode,
  hasAnyScopeEntry
};
