// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Story 6.1b — the SINGLE okf-scope authority. One pure function, three
// consumers: the read-side graph-set resolver (authz-resolver-service), the
// retrieval-config per-caller serving view, and the write-side callerAuthz
// (repository-controller). Lives in its own module so the resolver and the
// retrieval-config service can both import it without a require cycle.
// The scope GRAMMAR (parseOkfScope + levels) lives HERE too — require-scope
// imports it from this module, so the dependency points one way
// (middleware → authority); until the 2026-10-16 review the grammar lived in
// the middleware, forcing a load-order-dependent lazy require the other way.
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
//
// DEFAULT-OPEN (product decision 2026-10-16, David): OKF_SCOPE_MODE governs
// the READ side only — 'open' (the default when unset) means a caller whose
// scopes grant NOTHING (no wildcard, no exact repo parsed) is authorized for
// ALL serving repos: once a repo is ingested and published, every regular
// user's query can reach it. 'closed' restores the Story-6.1 ADR-okf-025
// default-deny behavior (nothing granted = nothing authorized). Any
// successfully-granted scope remains authoritative — scopes RESTRICT, their
// absence no longer disables. The WRITE side (repository-controller
// callerAuthz + requireRepoScope) is NEVER opened by this flag: write access
// is always the closed scope list. The okf_scopes claim MAPPER already ships
// (configs/keycloak/genie-realm.yaml — user-attribute protocol mapper on the
// genie-app + okf-server clients; the admin wildcard is provisioned through
// it, and a hand-set okf_scopes user attribute lands in tokens today); what
// does NOT exist yet is the grant/revoke FACILITY, so in practice every
// non-superadmin user is scopeless and open (tracked as sprint item
// 6-1c-repo-access-control-admin-keycloak).

const { logger } = require('../shared-lib/logger');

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

// Garbage-value warning memo: warn once per DISTINCT bad value, so the
// per-call env read cannot flood the log, and an operator who fixes one typo
// and introduces another gets a fresh warning rather than silence.
let _lastGarbageMode;

/**
 * The effective scope mode, re-read per call so tests can flip the env and
 * operators change it with a container recreate (no rebuild). Only the
 * ABSENCE of the variable means the open default — a PRESENT value that is
 * empty, whitespace-only or unrecognized is EXPLICIT garbage and degrades to
 * 'closed' with a warning: a misconfigured attempt to pin the deployment
 * must not silently fail open.
 * @returns {'open'|'closed'}
 */
function currentScopeMode() {
  const raw = (process.env.OKF_SCOPE_MODE ?? 'open').trim().toLowerCase();
  if (raw === 'open' || raw === 'closed') return raw;
  if (raw !== _lastGarbageMode) {
    _lastGarbageMode = raw;
    logger.warn(
      `OKF_SCOPE_MODE is ${JSON.stringify(process.env.OKF_SCOPE_MODE)} — expected 'open' or 'closed'. ` +
        "Degrading to 'closed' (default-deny): scopeless users lose OKF fan-out until the value is fixed."
    );
  }
  return 'closed'; // explicit garbage — restrictive, never silent-open
}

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

/**
 * THE single read-side verdict (2026-10-16 review: this rule was previously
 * hand-mirrored in resolveGraphSet, getRetrievalConfig and the scope gate —
 * three copies that could drift; it lives only here now).
 *
 * `unrestricted` answers "may this caller traverse ALL serving repos?":
 * super-role or wildcard scope (deriveScopeAuthz's authorizedRepoIds ===
 * null), or — open mode only — a token carrying NO okf scope entry at all
 * (the RAW claim list, see hasAnyScopeEntry). `scopeMode` is parsed ONCE and
 * returned with the verdict so every caller reports the same mode value it
 * decided on.
 * @param {string[]} okfScopes
 * @param {boolean} isSuperAdmin
 * @returns {{isSuperAdmin: boolean, authorizedRepoIds: Set<string>|null, scopeMode: 'open'|'closed', unrestricted: boolean}}
 */
function deriveReadAuthz(okfScopes, isSuperAdmin) {
  const derived = deriveScopeAuthz(okfScopes, isSuperAdmin);
  const scopeMode = currentScopeMode();
  const unrestricted = derived.authorizedRepoIds === null || (scopeMode === 'open' && !hasAnyScopeEntry(okfScopes));
  return { isSuperAdmin: derived.isSuperAdmin, authorizedRepoIds: derived.authorizedRepoIds, scopeMode, unrestricted };
}

module.exports = {
  parseOkfScope,
  LEVELS,
  LEVEL_SATISFIES,
  deriveScopeAuthz,
  deriveReadAuthz,
  baseWithinMode,
  currentScopeMode,
  hasAnyScopeEntry
};
