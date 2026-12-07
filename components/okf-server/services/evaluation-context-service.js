// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2061 phase 2 — E-1, the Evaluation Context object.
//
// An Evaluation Context is a NAMED, VERSIONED, SNAPSHOT-RESOLVED
// authorization principal. It answers one question — "which serving graphs
// does THIS principal traverse?" — and it answers it through the ONE
// authority that already answers it for a live caller:
//
//   resolveGraphSet(okfScopes, isSuperAdmin)      authz-resolver-service.js
//     ← deriveReadAuthz            scope-authz-service.js   (the single rule)
//     ← servingRepos               retrieval-config-service.js
//     ← filterServingByAcl         access-control-service.js
//
// The context resolves the SAME way, with the scope list of the UNION of the
// groups it references — which is exactly the reduction a multi-group token
// gets (a group grant is a realm role whose name is a scope string; the
// middleware folds realm role names into the caller's effective scopes).
// There is no second authority here and no hand-listed graph set: the only
// inputs are scopes and group references, and the resolved graph set is a
// SNAPSHOT of the authority's answer.
//
// The OPEN context is first-class: empty scopes + empty principal refs resolve
// as the deployment's default posture. In open mode that is every
// UNRESTRICTED serving repository (restricted ones stay fenced); in closed
// mode it is an EMPTY carrier WITH a loud warning — never a silent one.
//
// A principal that CANNOT BE READ is neither the open context nor a silent
// empty carrier: it is REFUSED. The failure mode it must never have is the
// one that reads best and means least — a context that names a group which
// cannot be resolved quietly resolving to the whole public corpus, and
// measuring it as if it had measured the group.

const nodeCrypto = require('crypto');
const dbService = require('../shared-lib/db-connection-service');
const { resolveGraphSet } = require('./authz-resolver-service');
const { deriveReadAuthz, baseWithinMode } = require('./scope-authz-service');
const { callerMayTraverseRepo } = require('./access-control-service');
const { servingRepos } = require('./retrieval-config-service');
const { parseOkfScope } = require('./scope-authz-service');
const keycloakAccess = require('./keycloak-access-service');
const { writeAudit } = require('./audit-service');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
// The ONE worker-pool implementation (new callers require it).
const { runPool } = require('./run-pool');
const { isArangoConflict } = require('./arango-errors');

const COLLECTION = 'okf_evaluation_contexts';
const SUPERADMIN_REALM_ROLE = 'tools-admin';
// The suite KINDS that can carry a context binding — minted by
// head-suite-service ('suite') and ragas-suite-service ('ragas_suite'). The
// delete guard asks THIS list (bind param), so a new suite family must be
// added here or its contexts lose their delete protection.
const SUITE_KINDS = ['suite', 'ragas_suite'];
// A Keycloak group id is an opaque uuid. A principal reference that is NOT
// uuid-shaped and does not resolve by name is a name that does not exist —
// it never becomes a path segment.
const UUID_SHAPED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An Evaluation Context is refused with this shape (the repo's error style). */
class EvalContextError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'EvalContextError';
    this.code = code;
    this.status = status;
  }
}

/**
 * The optimistic-concurrency replace (2026-11-25 review round): a carried
 * `_rev` is a PRECONDITION only when `ignoreRevs: false` is passed — the
 * arangojs default IGNORES the revision, so a bare `replace(id, doc)` let
 * the LAST writer silently win (both audits claiming the same version over
 * different membership sets). A conflict here answers 409 CONTEXT_MODIFIED
 * and the stored row stays the winner's write.
 */
async function replaceChecked(col, id, doc) {
  try {
    await col.replace(id, doc, { ignoreRevs: false });
  } catch (err) {
    if (isArangoConflict(err)) {
      throw new EvalContextError(
        'CONTEXT_MODIFIED',
        `evaluation context ${id} was modified by another writer while this change was being made; reload it and retry`,
        409
      );
    }
    throw err;
  }
}

async function ensureCollection(db) {
  const col = db.collection(COLLECTION);
  if (!(await col.exists())) {
    try {
      await col.create();
    } catch (err) {
      // 1207 = duplicate collection: another request created it first, which
      // is fine — the collection is there either way. Any other failure is
      // real and propagates.
      const code = err && (err.errorNum || err.code);
      if (Number(code) !== 1207) throw err;
    }
  }
  return col;
}

/**
 * The STORED resolution projection — ONE field list for the create, the
 * refresh and the preview (the preview's whole job is showing exactly what
 * the create would freeze; a field list that lives in three places drifts
 * to two the next time the resolution grows one).
 */
function resolvedSnapshot(resolved) {
  return {
    // The EFFECTIVE scopes — the union the authority actually resolved
    // from — not the input list. A context that names only groups has an
    // empty INPUT scope list, and storing that alone would under-report
    // the principal the snapshot was measured against.
    scopes: resolved.scopes,
    graph_names: resolved.graph_names,
    repos: resolved.repos,
    scope_mode: resolved.scope_mode,
    resolved_at: resolved.resolved_at,
    hash: resolved.hash,
    // Whether THIS resolution is the open posture. The snapshot records it
    // because the question "is this the open context?" is asked later, by a
    // gate that reads a STORED document — and an answer that lives only in
    // memory can never satisfy a stored gate.
    open_context: resolved.open_context
  };
}

/**
 * The scope list of ONE group: the realm roles it carries whose names are
 * scope strings. A group that carries `tools-admin` makes the union
 * privileged — the same reduction a multi-group token gets, where the
 * super-role rides in realm_access.roles.
 *
 * A group that CANNOT be read is reported as `failed`, never as "grants
 * nothing": the difference matters because "grants nothing" resolves to the
 * deployment's default (public) set, which is exactly the widening an
 * unreadable principal must never get.
 *
 * @param {string} ref - a Keycloak group name OR a uuid-shaped group id
 * @returns {Promise<{scopes: string[], isSuperAdmin: boolean, failed: boolean, reason?: string}>}
 */
async function groupScopes(ref) {
  let group = null;
  try {
    if (typeof keycloakAccess.findGroupByName === 'function') {
      group = await keycloakAccess.findGroupByName(ref);
    }
    let groupId = group && group.id ? group.id : null;
    if (!groupId && UUID_SHAPED.test(ref)) {
      // The reference may be a group ID. ONLY a uuid-shaped one: anything
      // else is a name that does not exist and never reaches a URL path.
      groupId = ref;
    }
    if (!groupId) {
      return { scopes: [], isSuperAdmin: false, failed: true, reason: 'not_found' };
    }
    const roles = (await keycloakAccess.groupRealmRoles(groupId)) || [];
    const scopes = [];
    let isSuperAdmin = false;
    for (const role of roles) {
      const name = role && role.name;
      if (!name) continue;
      if (name === SUPERADMIN_REALM_ROLE) {
        isSuperAdmin = true;
        continue;
      }
      // Only GRAMMAR-VALID scopes count: a typo level grants nothing, exactly
      // as it would in a token.
      if (parseOkfScope(name)) scopes.push(name);
    }
    return { scopes, isSuperAdmin, failed: false };
  } catch (err) {
    // A group that cannot be read grants NOTHING — and the caller asked for
    // it, so it is worth saying out loud. It is NOT the same as the open
    // context: the resolution refuses rather than widening.
    logger.warn('eval_context.group_unreadable', { group_ref: ref, error: err.message });
    return { scopes: [], isSuperAdmin: false, failed: true, reason: 'unreadable' };
  }
}

/**
 * The unioned effective scope list of a context's inputs.
 *
 * An explicit scope that is not a scope string contributes NOTHING — the
 * authority ignores it, and the resolution must stay byte-identical to the
 * authority's answer for the same list. It is REPORTED, though: a typo that
 * silently granted nothing would leave the operator believing the context
 * was narrower than it is.
 *
 * @param {string[]} scopes - explicit scope strings
 * @param {string[]} principalRefs - Keycloak group names or ids
 * @returns {Promise<{scopes: string[], isSuperAdmin: boolean, unreadable: string[], invalid: string[]}>}
 */
async function effectiveScopes(scopes = [], principalRefs = []) {
  const out = new Set();
  const invalid = [];
  const unreadable = [];
  let isSuperAdmin = false;
  for (const raw of Array.isArray(scopes) ? scopes : []) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const trimmed = raw.trim();
    if (!parseOkfScope(trimmed)) {
      invalid.push(trimmed);
      continue;
    }
    out.add(trimmed);
  }
  for (const ref of Array.isArray(principalRefs) ? principalRefs : []) {
    if (typeof ref !== 'string' || !ref.trim()) continue;
    const group = await groupScopes(ref.trim());
    if (group.failed) {
      unreadable.push(ref.trim());
      continue;
    }
    for (const s of group.scopes) out.add(s);
    if (group.isSuperAdmin) isSuperAdmin = true;
  }
  return { scopes: [...out].sort(), isSuperAdmin, unreadable, invalid };
}

/**
 * The repo-set hash: sha256 over the sorted (repo_id, graph_name) pairs. The
 * graph name carries the version, so a re-publish changes the hash — which is
 * the point: two evaluations are comparable only if they saw the same set.
 */
function repoSetHash(repos) {
  const pairs = (repos || [])
    .map((r) => `${r.repo_id}:${r.graph_name}`)
    .sort()
    .join('\n');
  return nodeCrypto.createHash('sha256').update(pairs).digest('hex').slice(0, 32);
}

/**
 * The HEAD-version hash: sha256 over the sorted (repo_id, head_version)
 * pairs.
 *
 * The second comparison key, and it is not a duplicate of the repo-set hash.
 * The repo-set hash answers "did the evaluation see the same SERVING set?" —
 * the graph name carries the serving version. The head leg races the head
 * VECTOR, so two evaluations over the same serving set are still different
 * measurements when a head was re-built in between (the frontmatter changed,
 * the head was recomputed, the serving graph did not move). One key cannot
 * answer both questions, so the record carries both.
 *
 * A repository with NO head contributes `repo_id:` — the missing head is a
 * fact about the measurement, not an absence from it.
 */
function headVersionHash(repos) {
  const pairs = (repos || [])
    .map((r) => `${r.repo_id}:${r.head_version === null || r.head_version === undefined ? '' : r.head_version}`)
    .sort()
    .join('\n');
  return nodeCrypto.createHash('sha256').update(pairs).digest('hex').slice(0, 32);
}

/**
 * The head versions of the given repositories, read from the repository
 * documents (the head is stored on the repo doc — `head.version`).
 */
async function headVersionsFor(db, repoIds) {
  const ids = (repoIds || []).filter(Boolean);
  const out = new Map();
  if (!ids.length) return out;
  const cursor = await db.query(
    'FOR r IN okf_repositories FILTER r._key IN @ids ' +
      'RETURN { repo_id: r._key, head_version: r.head ? r.head.version : null }',
    { ids }
  );
  for (const row of (await cursor.all()) || []) {
    if (row && row.repo_id) out.set(row.repo_id, row.head_version === undefined ? null : row.head_version);
  }
  return out;
}

/**
 * The DECLARED repositories for a principal's authority: every repository the
 * deployment holds that the authority names — the exact scope segments in
 * closed mode, the whole (acl-admitted) set in open mode or for a privileged
 * principal — regardless of serving state and ingestion state (#2274). The
 * per-repo restriction gate applies identically to the declared set: a
 * RESTRICTED repository is declared only to a privileged or granted
 * principal, the same rule resolveGraphSet applies to serving rows.
 *
 * @param {string[]} okfScopes - the effective scopes the context resolved from
 * @param {boolean} isSuperAdmin - the principal's derived privilege
 * @returns {Promise<Array<{repo_id, name, domain, graph_name: null, serving: false}>>}
 */
async function declaredRepos(okfScopes, isSuperAdmin) {
  const db = await dbService.getConnection();
  const rows = await (
    await db.query(
      'FOR r IN okf_repositories FILTER r.deleted_at == null SORT r.name ASC ' +
        "RETURN KEEP(r, ['repo_id', 'name', 'domain', 'version', 'acl'])"
    )
  ).all();
  const { authorizedRepoIds, scopeMode } = deriveReadAuthz(okfScopes, isSuperAdmin);
  // #2124: privilege is isSuperAdmin (role or ADMIN wildcard); a READ
  // wildcard keeps the unrestricted READ base (null set) without privilege.
  const privileged = isSuperAdmin;
  // The shared base-set selector — the same rule the resolver and the
  // retrieval-config view apply (scope-authz-service owns it).
  const named = baseWithinMode(authorizedRepoIds, scopeMode, rows);
  return named
    .filter((r) => callerMayTraverseRepo(r, okfScopes, privileged))
    .map((r) => ({ repo_id: r.repo_id, name: r.name, domain: r.domain || null, graph_name: null, serving: false }));
}

/**
 * RESOLVE a context's inputs into a snapshot. The authority's answer is used
 * verbatim — no recomposition.
 *
 * @param {{scopes?: string[], principal_refs?: string[]}} input
 * @returns {Promise<{scopes: string[], graph_names: string[], repos: Array, scope_mode: string, resolved_at: string, hash: string, warnings: string[], open_context: boolean, unreadable: string[], invalid: string[]}>}
 */
async function resolveContext(input = {}) {
  return withSpan('okf.evalctx.resolve', async (span) => {
    const scopes = Array.isArray(input.scopes) ? input.scopes : [];
    const principalRefs = Array.isArray(input.principal_refs) ? input.principal_refs : [];
    const { scopes: effective, isSuperAdmin, unreadable, invalid } = await effectiveScopes(scopes, principalRefs);
    const view = await resolveGraphSet({ okfScopes: effective, isSuperAdmin });

    const openContext = effective.length === 0 && principalRefs.length === 0;
    // #2274 — the DECLARED set: the repositories the authority NAMES, captured
    // regardless of serving state and ingestion state. Heads compile from
    // frontmatter alone and the routing suite is head arithmetic, so the
    // pre-launch tuning loop must bind on a deployment where nothing serves
    // yet. Serving rows win the merge (they carry the live graph name);
    // declared-unserved rows freeze with graph_name null and serving: false —
    // the marker the staleness gate and the narrowing read.
    const declaredRows = await declaredRepos(effective, isSuperAdmin);
    const declaredById = new Map(declaredRows.map((r) => [r.repo_id, r]));
    for (const r of view.repos) declaredById.delete(r.repo_id);
    const repos = [...view.repos, ...declaredById.values()];
    const warnings = [];
    if (unreadable.length) {
      // The principal could not be read. The resolution below is whatever the
      // authority answers for an empty scope list — the caller REFUSES this
      // context (createContext / refreshContext), because the open corpus is
      // never the fallback for an unreadable principal.
      warnings.push(
        `the principal reference(s) ${unreadable.join(', ')} could not be read, so the context ` +
          "resolves NOTHING that can be trusted: the deployment's public set is NOT a fallback for " +
          'a principal that could not be read. Fix the reference, or refresh once the group resolves.'
      );
    }
    if (invalid.length) {
      warnings.push(
        `the scope string(s) ${invalid.join(', ')} are not valid okf scope strings and granted ` +
          "nothing. The resolution is the authority's answer for the remaining scopes."
      );
    }
    if (effective.length === 0 && view.scope_mode === 'closed') {
      // The default posture in a default-deny deployment resolves to NOTHING.
      // That is correct, and it must be LOUD: a context that silently scored
      // an empty universe would look like a passing run.
      const message =
        'the OPEN evaluation context resolves to an EMPTY carrier: OKF_SCOPE_MODE is "closed" and the ' +
        'context names no scope and no group. Give the context a scope or a group, or run the ' +
        'evaluation in open mode.';
      warnings.push(message);
      logger.warn('eval_context.open_context_empty', { scope_mode: view.scope_mode });
    } else if (effective.length === 0 && principalRefs.length) {
      // The group resolved and carries NO scope role. What that means depends
      // on the deployment's serving set: over PUBLIC (unfenced) repositories
      // the principal traverses the public set; where every repository is
      // fenced it authorizes nothing (measured live 2026-11-25: scope_mode
      // "open", serving 13 all fenced, authorized 0). Either way the
      // operator naming a "restricted" group must hear it.
      warnings.push(
        'the referenced group(s) carry no okf scope, so this context authorizes nothing in its own ' +
          "right — it traverses only the deployment's PUBLIC (unfenced) repositories. If that is not " +
          'what you meant, the group holds no scope.'
      );
    }
    if (!openContext && repos.length === 0) {
      // Live 2026-11-25 (David's generate refusal): a FENCED context that
      // resolves to nothing is not a quiet zero — a suite minted for it is
      // refused at run time ("the evaluation context names none of them").
      // The operator learns it HERE, at compose time. MEASURED live
      // (scope_mode "open", serving 13, authorized 0): an empty scope set
      // authorizes NOTHING — the old "resolves the public set" claim was
      // wrong, and this is the honest statement for both empty causes.
      const why =
        effective.length === 0 && principalRefs.length
          ? 'the referenced group(s) carry no okf scope'
          : 'its memberships name no repository the caller can read';
      warnings.push(
        `this context resolves to NO repository: ${why}. A suite minted for it will be refused — ` +
          'grant the group access to a serving repository, then save (or Refresh).'
      );
      logger.warn('eval_context.empty_carrier', { principal_refs: principalRefs.length, scopes: effective.length });
    }

    span.setAttribute('okf.evalctx.open_context', openContext);
    span.setAttribute('okf.evalctx.graph_count', view.graph_names.length);
    return {
      scopes: effective,
      graph_names: view.graph_names,
      repos,
      scope_mode: view.scope_mode,
      resolved_at: view.generated_at,
      hash: repoSetHash(repos),
      warnings,
      open_context: openContext,
      unreadable,
      invalid
    };
  });
}

/** The input shape: a name is required; scopes and group refs are lists.
 *  `requireName: false` is the PREVIEW's shape — an operator composes the
 *  memberships BEFORE naming the thing they are composing. */
function validateInput(payload = {}, { requireName = true } = {}) {
  const name = typeof payload.name === 'string' ? payload.name.trim() : '';
  if (!name && requireName) {
    throw new EvalContextError('VALIDATION_ERROR', 'an evaluation context needs a name', 400);
  }
  if (name.length > 80) {
    throw new EvalContextError('VALIDATION_ERROR', 'the name is longer than 80 characters', 400);
  }
  const scopes = (Array.isArray(payload.scopes) ? payload.scopes : []).filter((s) => typeof s === 'string' && s.trim());
  const principalRefs = (Array.isArray(payload.principal_refs) ? payload.principal_refs : []).filter(
    (r) => typeof r === 'string' && r.trim()
  );
  return {
    name,
    scopes,
    principal_refs: principalRefs,
    tenant: typeof payload.tenant === 'string' && payload.tenant.trim() ? payload.tenant.trim() : null,
    filters: Array.isArray(payload.filters) ? payload.filters : []
  };
}

/**
 * CREATE a context: resolve, freeze the snapshot, audit. Superadmin-gated at
 * the route; the service is the shape's only writer.
 */
async function createContext(payload = {}, opts = {}) {
  const input = validateInput(payload);
  const resolved = await resolveContext(input);
  if (resolved.unreadable.length) {
    // REFUSE, rather than store a context that measures the public corpus
    // under a principal's name.
    throw new EvalContextError(
      'PRINCIPAL_UNREADABLE',
      `the principal reference(s) ${resolved.unreadable.join(', ')} could not be read, so the context ` +
        "cannot be resolved. The deployment's public set is not a fallback for a principal that " +
        'could not be read.',
      422
    );
  }
  const warnings = [...resolved.warnings];
  if (input.filters.length) {
    // The resolver's output is the AUTHORITY's, byte-identical to
    // resolveGraphSet — so it cannot also apply a filter. An inert field
    // would be a promise the resolution does not keep; say so out loud, ON
    // THE WIRE as well as in the log.
    warnings.push(
      `the ${input.filters.length} filter(s) were NOT applied: the resolution is the authority's ` +
        'answer for the scope list, and it applies no filter. The filters are stored as given.'
    );
    logger.warn('eval_context.filters_not_applied', { name: input.name, filters: input.filters.length });
  }
  const db = await dbService.getConnection();
  const col = await ensureCollection(db);
  const now = new Date().toISOString();
  const doc = {
    _key: `ec-${nodeCrypto.randomUUID()}`,
    name: input.name,
    scopes: input.scopes,
    principal_refs: input.principal_refs,
    tenant: input.tenant,
    filters: input.filters,
    resolved: resolvedSnapshot(resolved),
    warnings,
    version: 1,
    // The snapshot is immutable: the ONLY way to change what a context
    // resolves to is a refresh, which bumps the version and is audited.
    immutable: true,
    created_at: now,
    created_by: (opts.actor && opts.actor.user_id) || 'system',
    approved_by: (opts.actor && opts.actor.user_id) || null
  };
  await col.save(doc);
  await writeAudit({
    action: 'eval_context.create',
    actor: doc.created_by,
    repo_id: null,
    details: {
      context_id: doc._key,
      name: doc.name,
      version: doc.version,
      scopes: doc.resolved.scopes.length,
      principal_refs: doc.principal_refs.length,
      graph_count: doc.resolved.graph_names.length,
      hash: doc.resolved.hash
    }
  });
  return doc;
}

/**
 * PREVIEW a composition: the resolution the create WOULD freeze, without
 * writing anything.
 *
 * WHY it exists: a context is IMMUTABLE and there is no DELETE route — a
 * membership an operator got wrong would be a permanent, undeletable
 * document. So the composer must be able to SEE the union (the scopes it
 * would hold, the repositories it would reach, the warnings) BEFORE it
 * commits to a name. The resolution is the SAME `resolveContext` the create
 * calls, so the preview and the created context cannot disagree.
 */
async function previewContext(payload = {}) {
  const input = validateInput(payload, { requireName: false });
  const resolved = await resolveContext(input);
  return {
    name: input.name,
    scopes: input.scopes,
    principal_refs: input.principal_refs,
    resolved: {
      scopes: resolved.scopes,
      graph_names: resolved.graph_names,
      repos: resolved.repos,
      scope_mode: resolved.scope_mode,
      resolved_at: resolved.resolved_at,
      hash: resolved.hash,
      open_context: resolved.open_context
    },
    warnings: resolved.warnings,
    unreadable: resolved.unreadable,
    invalid: resolved.invalid
  };
}

/**
 * The deployment's GROUPS, each with the GRANTS it carries and the MEMBERS
 * it holds — the composer's source of truth.
 *
 * A membership is a group; the group carries realm roles whose names are
 * scope strings; the union of those is the principal the context resolves.
 * The composer shows the operator exactly that: which grants a membership
 * brings, and whose view it is. `privileged` says the membership carries
 * `tools-admin` — the union would then be a superadmin union, which the
 * resolution honours, so the composer must not hide it.
 */
async function listGroups(term = '') {
  const groups = await keycloakAccess.searchGroups(term, 100);
  // Per-group enrichment is TWO Keycloak round-trips (roles + members); a
  // serial loop over a ~100-group realm is ~200 sequential calls, each with
  // its own timeout. runPool (the one implementation) keeps the fan-out
  // polite without serializing it, and preserves result positions. The
  // composer renders COUNTS, not member names, so the members cross the
  // boundary as `member_count` (+ the truncation flag), never as arrays.
  return runPool(groups || [], 8, async (g) => {
    // The two reads are independent — overlap them rather than paying the
    // members read's latency after the roles read's.
    const [rolesOrError, membersOrError] = await Promise.all([
      keycloakAccess.groupRealmRoles(g.id).catch((err) => {
        logger.warn('eval_context.group_grants_unreadable', { group: g.name, error: err.message });
        return null;
      }),
      keycloakAccess.groupMembers(g.id).catch((err) => {
        // A group whose members cannot be read is still a membership an
        // operator may compose — it is the GRANTS that decide what it reaches.
        logger.warn('eval_context.group_members_unreadable', { group: g.name, error: err.message });
        return null;
      })
    ]);
    const grants = [];
    let privileged = false;
    for (const role of rolesOrError || []) {
      const name = role && role.name;
      if (!name) continue;
      if (name === SUPERADMIN_REALM_ROLE) {
        privileged = true;
        continue;
      }
      // Only GRAMMAR-VALID scopes count: a typo level grants nothing,
      // exactly as it would in a token.
      if (parseOkfScope(name)) grants.push(name);
    }
    const raw = membersOrError;
    const memberNames = ((raw && raw.members) || []).map((u) => u.username).filter(Boolean);
    return {
      id: g.id,
      name: g.name,
      grants: grants.sort(),
      privileged,
      member_count: memberNames.length,
      members_truncated: Boolean(raw && raw.truncated)
    };
  });
}

/** READ one context. */
async function getContext(id) {
  const db = await dbService.getConnection();
  const col = await ensureCollection(db);
  let doc;
  try {
    doc = await col.document(id);
  } catch (err) {
    if (err && (err.code === 404 || err.errorNum === 1202 || err.errorNum === 1204)) {
      throw new EvalContextError('CONTEXT_NOT_FOUND', `evaluation context ${id} not found`, 404);
    }
    throw err;
  }
  if (!doc) {
    throw new EvalContextError('CONTEXT_NOT_FOUND', `evaluation context ${id} not found`, 404);
  }
  return doc;
}

/**
 * The CATALOGUE projection — the carrier's repository IDS, added to the
 * document (#2201).
 *
 * The reach facts expose only a COUNT (the binding badge says "13
 * repositories"); the RAGAS picker needs the IDS — it derives its default
 * selection from the carrier and says "this repository is not in this
 * context's carrier" on a row. A catalogue that carried only a count would
 * leave the panel to guess.
 *
 * The projection is ADDITIVE: the STORED document is untouched (the
 * carrier's rows stay the authority — `carrierOf` reads them), and a
 * document with no resolution at all answers with an EMPTY list rather
 * than undefined, which the picker would read as "unknown".
 *
 * @param {object} doc
 * @returns {object}
 */
function withCarrierIds(doc) {
  const resolved = (doc && doc.resolved) || {};
  const rows = Array.isArray(resolved.repos) ? resolved.repos : [];
  const ids =
    Array.isArray(resolved.repo_ids) && resolved.repo_ids.length
      ? resolved.repo_ids
      : rows.map((r) => r && r.repo_id).filter(Boolean);
  return { ...doc, resolved: { ...resolved, repo_ids: ids } };
}

/** LIST the contexts (newest first). */
async function listContexts() {
  const db = await dbService.getConnection();
  await ensureCollection(db);
  // `@@collection` is a COLLECTION-NAME bind parameter: the engine reads its
  // value under the key `@collection` — the sigil stays in the key. The key
  // `collection` leaves the placeholder empty and the engine refuses the
  // whole query ("no value specified for declared bind parameter
  // '@collection'") — measured live on 2026-11-22, which answered HTTP 500
  // on this endpoint while every unit test was green.
  const cursor = await db.query('FOR c IN @@collection SORT c.created_at DESC RETURN c', {
    '@collection': COLLECTION
  });
  const rows = await cursor.all();
  return (rows || []).map(withCarrierIds);
}

/**
 * REFRESH a context: re-resolve, bump the version, audit. The snapshot is
 * never silently stale — a run that recorded version N stays readable, and
 * the refresh is a new version, not an edit.
 */
async function refreshContext(id, opts = {}) {
  const doc = await getContext(id);
  const resolved = await resolveContext({ scopes: doc.scopes, principal_refs: doc.principal_refs });
  if (resolved.unreadable.length) {
    // The refresh FAILS and the stored snapshot stands: a context whose
    // principal became unreadable must not silently re-resolve to the
    // public corpus, and it must not lose its version history either.
    throw new EvalContextError(
      'PRINCIPAL_UNREADABLE',
      `the principal reference(s) ${resolved.unreadable.join(', ')} could not be read, so the context ` +
        "could not be refreshed. Its stored snapshot stands; the deployment's public set is not a " +
        'fallback for a principal that could not be read.',
      422
    );
  }
  const next = {
    ...doc,
    resolved: resolvedSnapshot(resolved),
    warnings: resolved.warnings,
    version: (doc.version || 1) + 1,
    refreshed_at: new Date().toISOString(),
    refreshed_by: (opts.actor && opts.actor.user_id) || 'system'
  };
  delete next._id;
  // `_rev` STAYS and the replace is `replaceChecked` — two concurrent
  // refreshes cannot silently clobber each other; the loser gets 409
  // CONTEXT_MODIFIED instead of an overwritten snapshot.
  const db = await dbService.getConnection();
  const col = await ensureCollection(db);
  await replaceChecked(col, id, next);
  await writeAudit({
    action: 'eval_context.refresh',
    actor: next.refreshed_by,
    repo_id: null,
    details: {
      context_id: id,
      version: next.version,
      graph_count: next.resolved.graph_names.length,
      hash: next.resolved.hash
    }
  });
  return next;
}

/**
 * UPDATE a context (David, 2026-11-25): an operator can rename one and
 * add/remove its group memberships. A membership change is a RE-RESOLVE —
 * the same `resolveContext` the create and the refresh call — and the
 * unreadable-membership rule applies unchanged: an update that names a
 * principal that cannot be read is REFUSED (422) and the stored snapshot
 * stands, because falling back to the public corpus is the silent widening
 * this whole surface exists to prevent. Every update bumps the version:
 * runs recorded against version N stay comparable with version N.
 */
async function updateContext(id, payload = {}, opts = {}) {
  const doc = await getContext(id);
  const next = { ...doc };
  if (payload.name !== undefined) {
    // ONE rule, ONE code: the create's own validator owns the name contract
    // (non-empty string, ≤80 characters) — a rename is not a second,
    // drifting copy of it.
    validateInput({ name: payload.name });
    next.name = payload.name.trim();
  }
  if (payload.principal_refs !== undefined) {
    if (!Array.isArray(payload.principal_refs) || payload.principal_refs.some((r) => typeof r !== 'string')) {
      throw new EvalContextError('INVALID_REFS', 'principal_refs must be an array of group names', 400);
    }
    next.principal_refs = payload.principal_refs;
  }
  // ALWAYS re-resolve on save (live 2026-11-25, David's generate refusal):
  // a context created BEFORE its group was granted the repository kept its
  // empty snapshot through an unchanged-refs save — while the edit banner
  // promised "saving re-resolves the union". The effective refs (the
  // payload's, else the stored ones) resolve through the one authority with
  // the CURRENT grants, every time.
  const reResolved = await resolveContext({ scopes: doc.scopes, principal_refs: next.principal_refs });
  if (reResolved.unreadable.length) {
    throw new EvalContextError(
      'PRINCIPAL_UNREADABLE',
      `the principal reference(s) ${reResolved.unreadable.join(', ')} could not be read, so the context ` +
        "could not be updated. Its stored snapshot stands; the deployment's public set is not a " +
        'fallback for a principal that could not be read.',
      422
    );
  }
  next.resolved = resolvedSnapshot(reResolved);
  next.warnings = reResolved.warnings;
  next.version = (doc.version || 1) + 1;
  next.updated_at = new Date().toISOString();
  next.updated_by = (opts.actor && opts.actor.user_id) || 'system';
  delete next._id;
  // `_rev` stays and the replace is `replaceChecked`: two concurrent updates
  // cannot silently clobber each other — the loser gets 409 CONTEXT_MODIFIED
  // and the stored row is exactly the winner's write. getContext(id) ensured
  // the collection THIS request; the write only needs the handle.
  const db = await dbService.getConnection();
  const col = db.collection(COLLECTION);
  await replaceChecked(col, id, next);
  await writeAudit({
    action: 'eval_context.update',
    actor: next.updated_by,
    repo_id: null,
    details: {
      context_id: id,
      version: next.version,
      name: next.name,
      principal_refs: next.principal_refs.length,
      graph_count: next.resolved.graph_names.length
    }
  });
  return next;
}

/**
 * DELETE a context (David, 2026-11-25) — REFUSED while any test suite is
 * bound to it: a suite minted FOR a context carries the context's id, and
 * deleting the principal out from under it would leave runs whose pairing
 * can never be re-explained. The refusal NAMES the bound suites so the
 * operator can see exactly what holds the context in place. Historical
 * RUNS are unaffected in either case — they froze their own carriers.
 */
async function deleteContext(id, opts = {}) {
  const doc = await getContext(id);
  // getContext(id) ensured the context collection; the guard reads the RUNS
  // collection and the remove goes straight through its handle.
  const db = await dbService.getConnection();
  const bound = await (
    await db.query(
      'FOR d IN okf_head_test_runs FILTER d.payload && d.payload.context && d.payload.context.id == @id ' +
        'FILTER d.kind IN @kinds ' +
        'SORT d.created_at DESC LIMIT 50 RETURN KEEP(d, ["_key", "kind", "suite_key", "name"])',
      { id, kinds: SUITE_KINDS }
    )
  ).all();
  if (bound.length) {
    const names = bound.map((s) => s.name || s.suite_key || s._key);
    const err = new EvalContextError(
      'CONTEXT_IN_USE',
      `evaluation context ${doc.name || id} is bound to ${bound.length} test suite(s): ${names.join(', ')}. ` +
        'Delete or re-mint those suites first.',
      409
    );
    err.details = { suites: bound };
    throw err;
  }
  await db.collection(COLLECTION).remove(id);
  await writeAudit({
    action: 'eval_context.delete',
    actor: (opts.actor && opts.actor.user_id) || 'system',
    repo_id: null,
    details: { context_id: id, name: doc.name, version: doc.version }
  });
  return { deleted: true, context_id: id };
}

/**
 * The CARRIER a request asks to be evaluated against: a context's STORED
 * snapshot, never a fresh resolution. The snapshot is the contract — a run
 * recorded against version N stays comparable with the run recorded against
 * version N, and CI resolves from snapshots with no Keycloak at all.
 *
 * NOT EXPORTED: an ungated read of the context document is exactly the
 * side-door the carrier boundary closes. `carrierFor` is the only way in.
 *
 * @param {string} contextId
 * @returns {Promise<{context: {id, version, hash, name}, repo_ids: string[], graph_names: string[], repos: Array}>}
 */
async function carrierOf(contextId) {
  const doc = await getContext(contextId);
  const resolved = doc.resolved || {};
  return {
    context: {
      id: doc._key,
      name: doc.name,
      version: doc.version,
      hash: resolved.hash || null
    },
    repo_ids: (resolved.repos || []).map((r) => r.repo_id),
    graph_names: resolved.graph_names || [],
    // The frozen serving ROWS (repo_id + name + domain + graph_name — the
    // projection resolveGraphSet makes; it does NOT carry `acl`, the per-repo
    // gate having already been applied when the snapshot was resolved).
    repos: resolved.repos || []
  };
}

/**
 * The STALENESS gate: the snapshot froze the serving graph NAMES, and a
 * re-publish renames the serving graph (promoteGraph: `OKF_x_v1` ->
 * `OKF_x_v2`). A frozen name that is no longer the live name for that
 * repository names a corpus that does not exist — the retriever answers a
 * missing graph with an empty result, so the run would be scored over
 * nothing, or over a PARTLY stale corpus (the fail-open case: 13 of 14
 * repositories re-published, the run completes and the record lists 14
 * graph names while 13 corpora were measured).
 *
 * So the carrier is REFUSED, in total, with the remedy. The live name comes
 * from `servingRepos()` — the SAME derivation the snapshot was built from —
 * and the comparison is per REPOSITORY, never per name: a graph name is
 * slug-derived, so a freed name can be re-minted by another repository and
 * a name-only comparison would silently match the wrong corpus.
 *
 * A repository that no longer serves at all (retracted) is stale too.
 *
 * Two honest caveats. The serving set is memoized for 30s, so the check can
 * lag a publish by up to that long — the refusal is fail-closed, never
 * fail-open. And the version is bumped at MINT while the rename happens at
 * SETTLE, so a publish in progress also reads as stale; the message names
 * the live name so the operator can tell the two apart, and it does NOT
 * claim that a refresh is the only remedy.
 *
 * @param {{context: object, repos: Array}} carrier
 */
async function assertCarrierCurrent(carrier, allowed = null, { isSuperAdmin = false } = {}) {
  const rows = Array.isArray(carrier.repos) ? carrier.repos : [];
  if (!rows.length) return; // nothing frozen to check
  const serving = await servingRepos();
  const live = new Map(serving.map((r) => [r.repo_id, r.graph_name]));
  const stale = [];
  for (const row of rows) {
    const liveName = live.get(row.repo_id);
    if (isSuperAdmin) {
      // #2274 — for the superadmin the DECLARED set is measurable regardless
      // of serving state: a repository that serves nothing has no corpus to
      // be stale about (the head is the measurement; RAGAS skips on the
      // empty pool). Only a RENAMED serving graph is stale — the corpus
      // moved, and measuring it would score a corpus the context never
      // froze.
      if (liveName && liveName !== row.graph_name) {
        stale.push({
          repo_id: row.repo_id,
          repo: row.name || row.repo_id,
          frozen: row.graph_name || null,
          live: liveName
        });
      }
    } else if (row.serving === false) {
      // #2274 — a row DECLARED unserved at resolve time is not stale: there
      // is nothing for it to be stale about, and it drops out of every
      // repo-scoped caller's measured set at the narrowing. A row WITHOUT
      // the marker whose repository stopped serving is still a retraction —
      // the corpus vanished, and the refusal below stands.
      continue;
    } else if (!liveName) {
      stale.push({
        repo_id: row.repo_id,
        repo: row.name || row.repo_id,
        frozen: row.graph_name || null,
        live: null
      });
    } else if (liveName !== row.graph_name) {
      stale.push({
        repo_id: row.repo_id,
        repo: row.name || row.repo_id,
        frozen: row.graph_name || null,
        live: liveName
      });
    }
  }
  if (!stale.length) return;
  // The refusal NAMES what is stale — but only what this caller may
  // traverse. A repository outside their reach is counted, never named: the
  // check still sees it (the context's hash covers the FULL frozen set), but
  // a caller must not learn the identity, or the live graph name, of a
  // repository they cannot read.
  const lines = [];
  let withheld = 0;
  for (const s of stale) {
    if (allowed && !allowed.has(s.repo_id)) {
      withheld += 1;
      continue;
    }
    lines.push(
      s.live
        ? `  repository "${s.repo}" now serves ${s.live}, but the context froze ${s.frozen}.`
        : `  repository "${s.repo}" no longer serves anything, but the context froze ${s.frozen}.`
    );
  }
  if (withheld) {
    lines.push(`  ${withheld} further repository(ies) this caller may not traverse are also stale (names withheld).`);
  }
  throw new EvalContextError(
    'EVAL_CONTEXT_STALE',
    `the evaluation context "${carrier.context.name}" (version ${carrier.context.version}) names serving ` +
      `graphs that are no longer current:\n${lines.join('\n')}\n` +
      'Refresh the evaluation context (POST /api/okf/eval-contexts/' +
      `${carrier.context.id}/refresh) to measure the current corpus — ask a superadmin to refresh it. ` +
      'A publish in progress also reads this way.',
    409
  );
}

/**
 * The carrier as THIS CALLER may measure it.
 *
 * The catalogue is superadmin-gated because "a context names the
 * repositories a PRINCIPAL traverses" — but the carrier is read on the RUN
 * routes, which are repo-scoped-admin, and the run RECORDS are read-scoped.
 * So the carrier is filtered through the CALLER's own authority, resolved
 * the same way a live caller's is: `resolveGraphSet` (mode + scope + acl,
 * one rule). A superadmin's carrier stands; a repo-scoped admin's carrier is
 * narrowed to what that admin may traverse; an empty intersection is
 * REFUSED rather than answered with the deployment.
 *
 * The snapshot is not rewritten — the stored context still says what it
 * resolved. This is the CARRIER, i.e. what this caller's run measures.
 *
 * ORDER: the staleness gate runs over the carrier's FROZEN rows, BEFORE the
 * narrowing. Narrowing first would drop the repositories this caller may not
 * traverse, and the check would never see a stale one — and the context's
 * hash (over the full frozen set) would no longer describe the measured set.
 *
 * @param {string} contextId
 * @param {{okfScopes?: string[], isSuperAdmin?: boolean}} caller
 */
async function carrierFor(contextId, caller = {}) {
  const carrier = await carrierOf(contextId);
  return narrowCarrier(carrier, caller);
}

/**
 * Narrow a FROZEN carrier to what this caller may measure — the staleness
 * gate, then the authority, then the intersection (refused when empty).
 *
 * The one rule, shared: `carrierFor` and `bindingFor` must never disagree
 * about what a caller may measure.
 */
async function narrowCarrier(carrier, caller = {}, authority = null) {
  const okfScopes = Array.isArray(caller.okfScopes) ? caller.okfScopes : [];
  const isSuperAdmin = !!caller.isSuperAdmin;
  const view = authority || (await resolveGraphSet({ okfScopes, isSuperAdmin }));
  const allowed = new Set((view.repos || []).map((r) => r.repo_id));
  // The staleness gate runs over the carrier's FROZEN rows — BEFORE the
  // narrowing, because narrowing first would drop the repositories this
  // caller may not traverse and the check would never see a stale one. The
  // CALLER'S AUTHORITY is resolved first so the gate can WITHHOLD what is
  // outside their reach: the check still sees it, the refusal does not
  // describe it.
  // #2274 — the superadmin may see everything (the superadmin powers), so
  // the staleness refusal never withholds a name from them.
  await assertCarrierCurrent(carrier, isSuperAdmin ? null : allowed, { isSuperAdmin });
  let rows;
  if (isSuperAdmin) {
    // #2274 — the superadmin's carrier is the context's DECLARED set: every
    // frozen row, REGARDLESS OF SERVING STATE AND INGESTION STATE. The
    // pre-launch tuning loop (author head → run suite → read verdict → tune
    // → re-run) binds before any corpus lands; a repo-scoped caller's
    // traversal rules are unchanged below.
    rows = (carrier.repos || []).slice();
  } else {
    rows = (carrier.repos || []).filter((r) => allowed.has(r.repo_id));
  }
  if (!rows.length) {
    throw new EvalContextError(
      'CARRIER_NOT_TRAVERSABLE',
      isSuperAdmin
        ? 'the evaluation context declares no repository, so there is nothing to measure'
        : allowed.size
          ? `this caller may traverse ${allowed.size} serving repository(ies) and the evaluation context ` +
            'names none of them, so the run would measure nothing this caller may read'
          : 'this caller may traverse no serving repository, so the evaluation context measures ' +
            'nothing it can read',
      403,
      // #2275 — the evaluated sets travel with the refusal: the response is
      // the pairing VERDICT the UI renders, not a bare message.
      { allowed_serving_count: allowed.size, carrier_named_count: (carrier.repos || []).length }
    );
  }
  return {
    ...carrier,
    repo_ids: rows.map((r) => r.repo_id),
    graph_names: rows.map((r) => r.graph_name).filter(Boolean),
    repos: rows,
    // The MEASURED set's own hash — over the repositories this caller may
    // actually measure. The context's own hash is over its FULL frozen set,
    // so the two are DIFFERENT populations after a narrowing, and the record
    // carries both under names that say which is which.
    measured_hash: repoSetHash(rows)
  };
}

/**
 * The BINDING: what a suite minted for this context measures, what it does
 * NOT measure, and the two keys two runs must share to be comparable.
 *
 * Three parts, and the middle one is the load-bearing:
 *
 *   repos    — the MEASURED set (the carrier, narrowed to this caller) with
 *              the head versions the head leg races;
 *   out_set  — the EXCLUDED set: what this caller may read but the context
 *              does NOT name. These are the abstention probes' source — a
 *              query about a repository the evaluated group cannot traverse
 *              must not be routed to the repository under test. It is empty
 *              for a caller who may not read those repositories (a
 *              repo-scoped admin), because a probe that leaks a repository
 *              the caller cannot see is worse than no probe;
 *   the keys — repo_set_hash (the serving set) and head_version_hash (the
 *              head vectors), both over the measured set.
 *
 * @param {string} contextId
 * @param {{okfScopes?: string[], isSuperAdmin?: boolean}} caller
 * @returns {Promise<{context: object, carrier: object, repos: Array, out_set: Array, repo_set_hash: string, head_version_hash: string}>}
 */
async function bindingFor(contextId, caller = {}) {
  const frozen = await carrierOf(contextId);
  const okfScopes = Array.isArray(caller.okfScopes) ? caller.okfScopes : [];
  const isSuperAdmin = !!caller.isSuperAdmin;
  const authority = await resolveGraphSet({ okfScopes, isSuperAdmin });
  const carrier = await narrowCarrier(frozen, caller, authority);

  const frozenIds = new Set(frozen.repo_ids || []);
  const outSet = (authority.repos || []).filter((r) => !frozenIds.has(r.repo_id));

  const db = await dbService.getConnection();
  const versions = await headVersionsFor(db, carrier.repo_ids);
  const repos = (carrier.repos || []).map((r) => ({
    ...r,
    head_version: versions.has(r.repo_id) ? versions.get(r.repo_id) : null
  }));

  return {
    context: carrier.context,
    carrier,
    repos,
    out_set: outSet,
    repo_set_hash: repoSetHash(repos),
    head_version_hash: headVersionHash(repos)
  };
}

module.exports = {
  COLLECTION,
  EvalContextError,
  resolveContext,
  effectiveScopes,
  repoSetHash,
  headVersionHash,
  createContext,
  previewContext,
  listGroups,
  getContext,
  listContexts,
  refreshContext,
  updateContext,
  deleteContext,
  carrierFor,
  bindingFor
};
