'use strict';

// Story 1.7 (ADR-okf-039 D1-D3, FR-44) — retrieval mode governance.
//
// The okf_system_config collection holds runtime-live retrieval posture as
// small keyed docs (_key='retrieval' today). Boot defaults come from env
// (config.retrieval); a stored doc overrides FIELD-BY-FIELD, so a partial doc
// is legal and the doc never has to exist (mode 'legacy' is the safe default
// and needs no row). EVERY value — env or stored — passes the read-path
<<<<<<< HEAD
// sanitizer (validators/retrieval-config-validator.js), so a garbled env var
=======
// sanitizer (src/host/http/validators/retrieval-config-validator.js), so a garbled env var
>>>>>>> origin/main
// or a hand-edited doc degrades to the safe default instead of reaching the
// read-model (code-review fix 2026-09-20: the old `mode !== 'legacy'`
// engagement check would have engaged the fan-out on ANY invalid mode).
//
// The engagement gate (ADR-039 D2): the fan-out path may run only when mode is
// explicitly 'okf_only'/'hybrid' AND at least one OKF graph is serving. The
// hybrid+zero-serving asymmetry vs okf_only is DELIBERATE: for okf_only, zero
// serving graphs is a misconfiguration signal (the operator asked for OKF-only
// grounding and gets none — warn); for hybrid, zero serving graphs is normal
// operation (the free-form corpus carries the query — no warning).
//
// Serving truth is the same predicate everywhere else in the product:
// lifecycle_state==='publish' AND ingested_at set AND not soft-deleted (the
// Ingested-lane truth — the frontend laneFor uses the same). Graph names are
// resolved through the SINGLE authority workingGraphName(repo) — versioned
// serving names OKF_<slug>_v<N> — never from a static per-repo constant and
// never from the manifest's stamped version (which can skew during a
// re-publish drain window; see okf-fanout-course-correction-2026-09-20.md
// §1.3 Trap 2). NOTE: workingGraphName reads repo.ingested_at /
// repo.lifecycle_state — the serving query's projection MUST carry both
// fields (code-review fix 2026-09-20: the KEEP once stripped them and
// production resolved every repo to the not-yet-built v{N+1} draft name).
//
<<<<<<< HEAD
// Every PUT is validated (joi — validators/retrieval-config-validator.js),
=======
// Every PUT is validated (joi — src/host/http/validators/retrieval-config-validator.js),
>>>>>>> origin/main
// written under optimistic concurrency (_rev precondition, retry-once on
// conflict), revision-bumped, and audited before→after to okf_audit_logs
// (ADR-029 spine) with repo_id='_system' (config is repo-independent).
//
// MR 4e of the hexagonal carry-over (#2711): the orchestration halves of
// services/retrieval-config-service.js over the retrieval-config-store port,
// with every I/O hand (the shared driver through the store, the authz
// facet, the ACL filter, the audit sink, the validator module, the
// graph-name facility, the env boot defaults, logger, tracing, the luxon
// clock, the TTL clock) arriving by INJECTION — the domain imports nothing
// beyond the port check. The store classifies driver errors into the
// port's string conventions (absence → null; conflict → code
// 'STORE_CONFLICT'); the legacy module is replaced by the wiring shim at
// the same path (require paths stable).

const { assertPort } = require('../port-check');
<<<<<<< HEAD
const { PORT_MEMBERS } = require('../../ports/retrieval-config-store');
=======
>>>>>>> origin/main

const DOC_KEY = 'retrieval';
const AUDIT_REPO = '_system';
// The audit action the governance write stamps (the trail the Studio card
// reads back — Story 10.7).
const CONFIG_AUDIT_ACTION = 'system.retrieval_config.update';

<<<<<<< HEAD
=======
const PORT_MEMBERS = ['fetchConfigDoc', 'saveConfigDoc', 'updateConfigDoc', 'fetchServingRows'];

>>>>>>> origin/main
/**
 * Env boot defaults → raw wire-shape (then sanitized like every other source).
 * The env object arrives injected (C3).
 */
function envDefaultsRaw(retrievalEnv) {
  return {
    mode: retrievalEnv.mode,
    max_fanout_graphs: retrievalEnv.maxFanoutGraphs,
    spine_max_hops: retrievalEnv.spineMaxHops,
    extracted_hop_cap: retrievalEnv.extractedHopCap,
    candidate_cap_per_graph: retrievalEnv.candidateCapPerGraph,
    candidate_cap_global: retrievalEnv.candidateCapGlobal
  };
}

/**
 * The effective config for a stored row (or none): env defaults sanitized,
 * overlaid field-by-field with the SANITIZED stored values. Source is reported
 * so operators can tell "row deleted, running on env" from "governed row".
 * @param {object|null} stored — the raw stored doc (null = no governed row)
 * @returns {{config: object, source: 'database'|'env-defaults', stored: object|null}}
 */
function mergeEffective(validator, retrievalEnv, stored) {
  const env = validator.sanitizeConfigShape(envDefaultsRaw(retrievalEnv));
  if (!stored) {
    return {
      config: { ...env, revision: 0, updated_at: null, updated_by: null },
      source: 'env-defaults',
      stored: null
    };
  }
  const raw = {};
  for (const key of Object.keys(env)) raw[key] = stored[key];
  return {
    config: {
      ...env,
      ...validator.sanitizeConfigShape(raw), // sanitized stored values win per-field
      revision: typeof stored.revision === 'number' ? stored.revision : 0,
      updated_at: stored.updated_at || null,
      updated_by: stored.updated_by || null
    },
    source: 'database',
    stored
  };
}

function createRetrievalConfig(deps) {
  const {
    store,
    authz,
    filterServingByAcl,
    audit,
    validator,
    workingGraphName,
    retrievalEnv,
    logger,
    withSpan,
    nowIso,
    // a WRAPPER, not the Date.now reference: the capture happens at build()
    // time (first member access) and jest.setSystemTime would never move a
    // captured reference — resolve at CALL time (the through-shim TTL test
    // caught this).
    clockNow = () => Date.now()
  } = deps;
  assertPort(store, 'retrieval-config-store', PORT_MEMBERS);

  /**
   * The effective config (fresh from the store). A not-found doc is the
   * DESIGNED default path (env defaults); a genuine storage failure surfaces.
   */
  async function getEffectiveConfig() {
    const stored = await store.fetchConfigDoc(DOC_KEY);
    return mergeEffective(validator, retrievalEnv, stored);
  }

  // Serving repos: lifecycle truth (publish + ingested_at + not tombstoned),
  // each with its CURRENT serving graph name via the workingGraphName authority.
  // These are the only repos a fan-out leg may traverse.
  //
  // MEMOIZED ≤30s (ADR-039 D3's skew bound, shared with the authz resolver —
  // one cached query, two consumers). The cache bounds re-publish skew: a graph
  // that retires/reappears mid-window is tolerated by the retriever (zero-hit),
  // never stale-served past 30s. `fresh` bypasses for tests; `_resetServingCache`
  // is the test hook.
  //
  // PROJECTION CONTRACT: the KEEP must carry lifecycle_state + ingested_at —
  // workingGraphName branches on them (see module header).
  const SERVING_TTL_MS = 30_000;
  let _servingCache = { at: 0, rows: null };

  async function servingRepos(opts = {}) {
    if (!opts.fresh && _servingCache.rows && clockNow() - _servingCache.at < SERVING_TTL_MS) {
      return _servingCache.rows;
    }
    const rows = await store.fetchServingRows();
    const serving = rows.map((r) => ({ ...r, graph_name: workingGraphName(r) }));
    _servingCache = { at: clockNow(), rows: serving };
    return serving;
  }

  /** Test hook: drop the serving-set memo (no production caller — TTL governs). */
  function _resetServingCache() {
    _servingCache = { at: 0, rows: null };
  }

  /**
   * The read-model the chat path and the Studio card consume (Story 1.7 AC,
   * refined by code review 2026-09-20): the effective CONFIG is global
   * governance posture, but the SERVING VIEW is per-caller — superadmin sees
   * every serving repo, a scoped caller sees exactly their intersection
   * (zero-hit by construction, mirroring /authz/graphs), and a scopeless
   * caller sees none — UNLESS OKF_SCOPE_MODE is open (the default since
   * 2026-10-16): scopes RESTRICT, their absence no longer disables, so a
   * caller whose scopes grant nothing sees every serving repo. `engaged` is
   * therefore the CALLER's ADR-039 D2 gate: mode ∈ {okf_only, hybrid} AND ≥1
   * graph serving FOR THIS CALLER.
   * @param {{okfScopes?: string[], isSuperAdmin?: boolean}} [caller]
   */
  async function getRetrievalConfig(caller = {}) {
    return withSpan('okf.retrieval_config.get', async (span) => {
      const { isSuperAdmin, authorizedRepoIds, scopeMode } = authz.deriveReadAuthz(
        caller.okfScopes,
        caller.isSuperAdmin
      );
      const { config: cfg, source } = await getEffectiveConfig();
      // DEFAULT-OPEN exposure control (2026-10-16): the GET is reachable by
      // scopeless callers now, and `updated_by` is the governing admin's
      // Keycloak sub — identity metadata the chat path has no use for. It
      // stays visible ONLY to the tools-admin super-role: the check is
      // DELIBERATELY the RAW caller flag, not deriveScopeAuthz's
      // wildcard-equivalent — a wildcard steward token is reach-equivalent to
      // an admin but is not the admin identity (pinned by test).
      if (!caller.isSuperAdmin) {
        cfg.updated_by = null;
      }
      const allServing = await servingRepos();
      // BASE SET (David's rule, 2026-10-16 — grants sit ON TOP of the public
      // repos, they never remove them): OPEN mode bases every caller on ALL
      // serving repos and lets the 6-1c restriction gate decide the restricted
      // ones; CLOSED mode keeps the Story-6.1 exact list. Privileged callers
      // (role or ADMIN wildcard — isSuperAdmin) get everything in both modes;
      // a READ wildcard (#2124) keeps the unrestricted READ base but never the
      // privilege. Mirrored EXACTLY in
      // resolveGraphSet — this serving view and the carrier can never disagree
      // about what a caller may reach.
      const privileged = isSuperAdmin;
      const base = authz.baseWithinMode(authorizedRepoIds, scopeMode, allServing);
      const serving = filterServingByAcl(base, caller.okfScopes, privileged);
      const servingCount = serving.length;
      // WHITELIST, not negation: only a known non-legacy mode engages (a
      // corrupted mode value can never switch the fan-out on).
      const engaged = (cfg.mode === 'okf_only' || cfg.mode === 'hybrid') && servingCount >= 1;
      const warnings = [];
      if (cfg.mode === 'okf_only' && servingCount === 0) {
        warnings.push('okf_only with zero serving graphs — OKF contribution is zero (ADR-039 D2)');
      }
      // hybrid + zero serving: deliberately NO warning — normal free-form-only
      // operation (see module header).
      span.setAttribute('okf.retrieval.mode', cfg.mode);
      span.setAttribute('okf.retrieval.serving_count', servingCount);
      span.setAttribute('okf.retrieval.engaged', engaged);
      logger.info('Retrieval config resolved', { mode: cfg.mode, source, serving_count: servingCount, engaged });
      return {
        config: cfg,
        source,
        scope_mode: scopeMode,
        // Story 10.7 (#995): the VALIDATION bounds travel with the read-model
        // so the Studio card's inputs are bounded by the SERVER's own limits
<<<<<<< HEAD
        // (validators/retrieval-config-validator.js) — never a second copy of
=======
        // (src/host/http/validators/retrieval-config-validator.js) — never a second copy of
>>>>>>> origin/main
        // the numbers in the frontend.
        limits: validator.LIMITS,
        modes: validator.MODES,
        serving_graph_count: servingCount,
        serving_repo_ids: serving.map((r) => r.repo_id),
        serving_graphs: serving.map((r) => ({ repo_id: r.repo_id, graph_name: r.graph_name, domain: r.domain })),
        engaged,
        warnings
      };
    });
  }

  /**
   * The governance trail for the retrieval config (Story 10.7, #995): the
   * before→after audit rows the PUT path writes, newest first. The rows live
   * under the '_system' pseudo-repo; the action filter is what distinguishes
   * them from unrelated system audits.
   */
  async function listConfigAudit({ limit = 50 } = {}) {
    return withSpan('okf.retrieval_config.audit', async (span) => {
      const rows = await audit.listAuditLogsByAction(CONFIG_AUDIT_ACTION, { limit });
      span.setAttribute('okf.retrieval.audit_rows', rows.length);
      return rows;
    });
  }

  /**
   * PUT path: validate (joi) → optimistic write (read → _rev-preconditioned
   * update; create on first-ever PUT; ONE retry on a concurrent-write conflict)
   * → revision bump → audit before→after. The stored row is self-describing
   * (env defaults are baked in at write time); `details` also carries the raw
   * prior STORED row + its source so an auditor can tell governed fields from
   * baked-env ones.
   * @param {object} body  raw request body
   * @param {{sub: string, name?: string}} actor
   * @param {string} [source_ip]
   */
  async function putRetrievalConfig(body, actor, source_ip) {
    return withSpan('okf.retrieval_config.put', async (span) => {
      const patch = validator.validateRetrievalConfigPatch(body);

      let lastErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const stored = await store.fetchConfigDoc(DOC_KEY);
        const {
          config: before,
          source: beforeSource,
          stored: beforeStored
        } = mergeEffective(validator, retrievalEnv, stored);
        const next = {
          ...before,
          ...patch,
          revision: (typeof before.revision === 'number' ? before.revision : 0) + 1,
          updated_at: nowIso(),
          updated_by: actor ? actor.sub : null
        };
        try {
          if (stored) {
            await store.updateConfigDoc(DOC_KEY, next, stored._rev);
          } else {
            await store.saveConfigDoc(DOC_KEY, next);
          }
          const changed = Object.keys(patch).filter((k) => before[k] !== next[k]);
          const description =
            'Retrieval config updated: ' +
            (changed.length
              ? changed.map((k) => `${k}: ${JSON.stringify(before[k])} → ${JSON.stringify(next[k])}`).join('; ')
              : 'no effective change') +
            ` (revision ${next.revision})`;
          // AUDIT (ADR-029): governance change with before→after + the prior
          // raw STORED row and its source (an auditor must be able to tell a
          // governed prior value from a baked-env one). Best-effort by contract
          // (writeAudit never throws).
          await audit.writeAudit({
            actor: actor ? actor.sub : null,
            actor_name: actor ? actor.name : null,
            action: CONFIG_AUDIT_ACTION,
            repo_id: AUDIT_REPO,
            description,
            details: { before, after: next, patch, before_source: beforeSource, before_stored: beforeStored },
            source_ip: source_ip || null
          });
          span.setAttribute('okf.retrieval.revision', next.revision);
          span.setAttribute('okf.retrieval.mode', next.mode);
          logger.info('Retrieval config updated', { revision: next.revision, patch, actor: actor ? actor.sub : null });
          return next;
        } catch (err) {
          if (err && err.code === 'STORE_CONFLICT' && attempt === 0) {
            lastErr = err; // a concurrent steward won the race — re-read and retry once
            continue;
          }
          throw err;
        }
      }
      throw lastErr; // unreachable (both attempts either return or throw) — safety net
    });
  }

  return {
    getEffectiveConfig,
    getRetrievalConfig,
    listConfigAudit,
    servingRepos,
    putRetrievalConfig,
    _resetServingCache,
    SERVING_TTL_MS,
    mergeEffective: (stored) => mergeEffective(validator, retrievalEnv, stored),
    MODES: validator.MODES,
    LIMITS: validator.LIMITS,
    DOC_KEY,
    AUDIT_REPO
  };
}

module.exports = { createRetrievalConfig };
