// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The scope-AUTHORITY factory — the pure grammar lives in ./scope-grammar.js;
// this module owns the env-dependent pair and injects its two effects
// (logger, env) so the domain stays C1-pure. The env is injected as the LIVE
// process.env object by the shim, so the per-call read semantics are
// preserved exactly (tests flip process.env and operators change the value
// with a container recreate — no rebuild).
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

const {
  parseOkfScope,
  LEVELS,
  LEVEL_SATISFIES,
  deriveScopeAuthz,
  baseWithinMode,
  hasAnyScopeEntry
} = require('./scope-grammar');

/**
 * @param {{logger: {warn: Function}, env: Record<string, string|undefined>}} deps
 *   env is injected LIVE (the shim passes process.env itself) — reads happen
 *   per call.
 */
function createScopeAuthz({ logger, env }) {
  // Garbage-value warning memo: warn once per DISTINCT bad value, so the
  // per-call env read cannot flood the log, and an operator who fixes one
  // typo and introduces another gets a fresh warning rather than silence.
  let _lastGarbageMode;

  /**
   * The effective scope mode, re-read per call so tests can flip the env and
   * operators change it with a container recreate (no rebuild). Only the
   * ABSENCE of the variable means the open default — a PRESENT value that is
   * empty, whitespace-only or unrecognized is EXPLICIT garbage and degrades
   * to 'closed' with a warning: a misconfigured attempt to pin the deployment
   * must not silently fail open.
   * @returns {'open'|'closed'}
   */
  function currentScopeMode() {
    const raw = (env.OKF_SCOPE_MODE ?? 'open').trim().toLowerCase();
    if (raw === 'open' || raw === 'closed') return raw;
    if (raw !== _lastGarbageMode) {
      _lastGarbageMode = raw;
      logger.warn(
        `OKF_SCOPE_MODE is ${JSON.stringify(env.OKF_SCOPE_MODE)} — expected 'open' or 'closed'. ` +
          "Degrading to 'closed' (default-deny): scopeless users lose OKF fan-out until the value is fixed."
      );
    }
    return 'closed'; // explicit garbage — restrictive, never silent-open
  }

  /**
   * THE single read-side verdict (2026-10-16 review: this rule was previously
   * hand-mirrored in resolveGraphSet, getRetrievalConfig and the scope gate —
   * three copies that could drift; it lives only here now).
   *
   * `unrestricted` answers "may this caller traverse ALL serving repos?":
   * super-role or wildcard scope (deriveScopeAuthz's authorizedRepoIds ===
   * null), or — open mode only — a token carrying NO okf scope entry at all
   * (the RAW claim list, see hasAnyScopeEntry). `scopeMode` is parsed ONCE
   * and returned with the verdict so every caller reports the same mode value
   * it decided on.
   * @param {string[]} okfScopes
   * @param {boolean} isSuperAdmin
   * @returns {{isSuperAdmin: boolean, authorizedRepoIds: Set<string>|null, scopeMode: 'open'|'closed', unrestricted: boolean}}
   */
  function deriveReadAuthz(okfScopes, isSuperAdmin) {
    const derived = deriveScopeAuthz(okfScopes, isSuperAdmin);
    const scopeMode = currentScopeMode();
    const unrestricted = derived.authorizedRepoIds === null || (scopeMode === 'open' && !hasAnyScopeEntry(okfScopes));
    return {
      isSuperAdmin: derived.isSuperAdmin,
      authorizedRepoIds: derived.authorizedRepoIds,
      scopeMode,
      unrestricted
    };
  }

  return {
    parseOkfScope,
    LEVELS,
    LEVEL_SATISFIES,
    deriveScopeAuthz,
    deriveReadAuthz,
    baseWithinMode,
    currentScopeMode,
    hasAnyScopeEntry
  };
}

module.exports = { createScopeAuthz };
