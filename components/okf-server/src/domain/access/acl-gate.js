// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Story 6-1c — per-repository access restriction, the READ-side second gate.
// (Carried verbatim from services/access-control-service.js when the logic
// moved into the hexagon; the module is PURE — it consumes only the scope
// grammar.)
//
// The repo doc carries `acl.required_scopes` (stamped at creation with a
// domain-admin scope) and — as of this story — `acl.restricted` (boolean,
// absent/false on every historical repo). Only a RESTRICTED repo consults the
// scope gate on the read path; an unrestricted repo follows the deployment's
// OKF_SCOPE_MODE rule untouched (default-open keeps working for every repo
// that was never explicitly restricted — enforcing the stamped scopes blindly
// would have locked scopeless users out of ALL repos, since every repo doc
// carries the stamp).
//
// A caller may traverse a RESTRICTED repo when they are privileged
// (superadmin: the tools-admin role or an ADMIN wildcard — #2124) OR hold
// ANY grammar-valid scope naming this repo (read level is enough to read
// THAT repo; a wildcard `*` counts only at admin level) OR hold a scope
// that satisfies one of the repo's declared required_scopes (the hand-set
// path — an operator who stamped okf:t:{domain}:admin on a user's
// attribute).
//
// Grant/REVOKE (the admin facility) lives in keycloak-access-service: it
// writes okf:{tenant}:{repo_id}:{level} entries into a user's okf_scopes
// attribute, which the realm's existing protocol mapper ships in their JWT.

const { parseOkfScope, LEVEL_SATISFIES } = require('./scope-grammar');

/**
 * Does a holder scope satisfy a required scope? Tenant segment ignored
 * (consistent with the rest of the 6.1 surface); `*` repo covers any target.
 */
function scopeSatisfies(holder, required) {
  if (!holder) return false;
  // #2124: a wildcard `*` holder crosses the restricted fence at ADMIN
  // level only — a read wildcard satisfies no required_scopes entry, or the
  // hand-set path would re-open the fence the direct `*` bypass closed.
  // Exact-repo holders keep the documented level-blind path (read level is
  // enough to read THAT repo); an admin wildcard satisfies any required
  // level (admin implies read).
  if (holder.repo === '*') return holder.level === 'admin';
  return holder.repo === required.repo && LEVEL_SATISFIES[required.level || 'read'](holder.level);
}

/**
 * THE per-repo read gate.
 * @param {{repo_id: string, acl?: {restricted?: boolean, required_scopes?: string[]}}} repo
 *        a SERVING row (lifecycle already verified by the caller).
 * @param {string[]} okfScopes the RAW claim list from the caller's token.
 * @param {boolean} privileged DERIVED privilege only — the tools-admin role
 *        or an ADMIN wildcard (deriveScopeAuthz's isSuperAdmin; a READ
 *        wildcard is NOT privileged, #2124). NOT the open-mode
 *        "unrestricted" verdict: a default-open scopeless caller reaches
 *        every UNRESTRICTED repo but is fenced OUT of restricted ones until
 *        granted — that is the entire purpose of this facility. Confusing
 *        the two flags was caught by the integration test (a scopeless
 *        caller traversed a restricted repo).
 * @returns {boolean} may this caller traverse this repo?
 */
function callerMayTraverseRepo(repo, okfScopes, privileged) {
  const acl = repo && repo.acl;
  if (!acl || !acl.restricted) return true; // never restricted → no second gate
  if (privileged) return true; // superadmin (role or ADMIN wildcard)
  const holders = (Array.isArray(okfScopes) ? okfScopes : []).map(parseOkfScope).filter(Boolean);
  // #2124: the wildcard `*` is admin-level only here — a READ wildcard
  // must not cross the restricted fence (an exact-repo grant stays
  // level-blind: read level is enough to read THAT repo).
  if (holders.some((h) => (h.repo === '*' && h.level === 'admin') || h.repo === repo.repo_id)) return true;
  const required = (Array.isArray(acl.required_scopes) ? acl.required_scopes : []).map(parseOkfScope).filter(Boolean);
  return holders.some((h) => required.some((r) => scopeSatisfies(h, r)));
}

/**
 * Filter a serving set through the per-repo gate. Applied AFTER the
 * mode/scope-list filter in resolveGraphSet and getRetrievalConfig — the two
 * read views must apply it identically or the carrier and the engaged gate
 * diverge (same invariant as the mode rule itself).
 */
function filterServingByAcl(servingRows, okfScopes, privileged) {
  return servingRows.filter((r) => callerMayTraverseRepo(r, okfScopes, privileged));
}

module.exports = { callerMayTraverseRepo, filterServingByAcl, scopeSatisfies };
