// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// okf-scope.js — the ONE implementation of the okf scope grammar
// `okf:{tenant}:{repo}:{read|admin}`, shared by the okf-server (the
// enforcement side) and the BFF (which derives its authz cache key from
// the caller's scopes). A second copy of this grammar drifted once
// already: the BFF's copy missed the realm-role source and keyed
// role-granted callers as scope-less.
'use strict';

// Frozen: the barrel re-exports this array, and this module's parsers (plus
// every importer) close over it - a consumer that mutated it would widen the
// grammar for them while okf-server's scope-grammar.js keeps its own copy and
// stays strict.
const LEVELS = Object.freeze(['read', 'admin']);

/**
 * Parse one `okf:{tenant}:{repo}:{read|admin}` scope string.
 * Level MUST be a grammar level — anything else (a typo like 'write') is
 * not a scope and grants nothing.
 * @param {string} scope
 * @returns {{tenant: string, repo: string, level: 'read'|'admin'}|null}
 */
function parseOkfScope(scope) {
  if (typeof scope !== 'string') return null;
  const parts = scope.split(':');
  if (parts.length !== 4 || parts[0] !== 'okf') return null;
  if (!LEVELS.includes(parts[3])) return null;
  return { tenant: parts[1], repo: parts[2], level: parts[3] };
}

/**
 * Extract every okf scope from a verified JWT payload.
 * Sources, in order: the `okf_scopes` claim (array or space-separated
 * string, array elements split too), the standard `scope` claim
 * (space-separated), then realm ROLE NAMES that ARE scope strings (a role
 * assigned directly or inherited from a group lands in
 * `realm_access.roles`). Only `okf:`-prefixed string entries are kept;
 * duplicates removed, order preserved.
 * @param {object} payload - the verified JWT payload
 * @returns {string[]}
 */
function parseOkfScopes(payload) {
  const out = [];
  const seen = new Set();
  const push = (entry) => {
    if (typeof entry === 'string' && entry.startsWith('okf:') && !seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  };
  const p = payload || {};
  if (Array.isArray(p.okf_scopes)) {
    p.okf_scopes.forEach((el) => {
      if (typeof el === 'string') el.split(/\s+/).forEach(push);
      else push(el);
    });
  } else if (typeof p.okf_scopes === 'string') {
    p.okf_scopes.split(/\s+/).forEach(push);
  }
  if (typeof p.scope === 'string') {
    p.scope.split(/\s+/).forEach(push);
  }
  if (p.realm_access && Array.isArray(p.realm_access.roles)) {
    p.realm_access.roles.forEach(push);
  }
  return out;
}

module.exports = { LEVELS, parseOkfScope, parseOkfScopes };
