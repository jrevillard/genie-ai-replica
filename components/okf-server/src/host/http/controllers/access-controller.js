// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Story 6-1c — the OKF admin facility for per-repository access control,
// built for enterprise scale.
//
// Routes (repos-routes.js, admin-scoped per repo):
//   GET   /:repo_id/access             → { restricted, required_scopes,
//                                         user_holders, group_holders, configured }
//   PUT   /:repo_id/access             → { restricted: bool } — toggle the gate
//   POST  /:repo_id/access/grant       → { usernames: [..] | username, level }
//                                         — bulk PER-USER attribute grants
//   POST  /:repo_id/access/revoke      → { usernames: [..] | username }
//   POST  /:repo_id/access/grant-group → { group, level } — one operation,
//                                         any member count (role named as the
//                                         scope string, assigned to the group)
//   POST  /:repo_id/access/revoke-group → { group, level? }
//
// The toggle writes `acl.restricted` DIRECTLY on the repo doc (a serving
// maintenance write — repository-service.update() only accepts frontmatter
// patches while serving, and access restriction must work on LIVE repos).
// Enforcement (src/domain/access/scope-authz.js + acl-gate.js) reads whatever
// scope entries the token carries — attribute grants and role/group grants
// are identical to it; grants take effect at the user's next login in both
// cases.

// Carried VERBATIM from the same path @ 8531ed8f7 (dissolution wave D1, #2711):
// the handlers moved INSIDE the createAccessController factory — the six
// service requires became injected deps (the composition barrel composes
// them once per process). Joi + dbService stay module requires (a package
// and shared-lib — legal in host files); the handler bodies are verbatim.

const Joi = require('joi');
const nodeCrypto = require('node:crypto');
const dbService = require('../../../../shared-lib/db-connection-service');
// producerService is an injected factory dep (its shim rides the barrel).
// D4 (W4 story 2, 2026-11-04): the toggle propagates the restriction snapshot
// onto the repo's stamped source files (producer-service owns the doc-repo
// PATCH precedent). Best-effort — the toggle itself must not fail because a
// snapshot write did; the audit records the drift either way.

const toggleSchema = Joi.object({ restricted: Joi.boolean().required() });
const grantSchema = Joi.alternatives()
  .try(
    Joi.object({
      usernames: Joi.array().items(Joi.string().min(1)).min(1).required(),
      level: Joi.string().valid('read', 'admin').default('read')
    }),
    Joi.object({
      username: Joi.string().min(1).required(),
      level: Joi.string().valid('read', 'admin').default('read')
    }),
    // Grant-by-search: EVERY user matching the query, server-side, all pages.
    // The scale path for "100s and 1000s of users" — the picker sends the
    // query, the server walks the directory. No username list on the wire.
    Joi.object({
      query: Joi.string().min(2).max(200).required(),
      level: Joi.string().valid('read', 'admin').default('read')
    })
  )
  .required();
const revokeSchema = Joi.alternatives()
  .try(
    Joi.object({ usernames: Joi.array().items(Joi.string().min(1)).min(1).required() }),
    Joi.object({ username: Joi.string().min(1).required() })
  )
  .required();
const groupGrantSchema = Joi.object({
  group: Joi.string().min(1).required(),
  level: Joi.string().valid('read', 'admin').default('read')
});
const groupRevokeSchema = Joi.object({
  group: Joi.string().min(1).required(),
  level: Joi.string().valid('read', 'admin')
});

function createAccessController({
  keycloakAccess,
  holdersService,
  scopeAuthz,
  aclGate,
  auditService,
  producerService,
  logger
}) {
  const { deriveScopeAuthz, parseOkfScope } = scopeAuthz;
  const { callerMayTraverseRepo } = aclGate;
  const { writeAudit } = auditService;
  class AccessError extends Error {
    constructor(code, message, status) {
      super(message);
      this.code = code;
      this.status = status;
    }
  }

  function validate(schema, body) {
    const { value, error } = schema.validate(body || {});
    if (error) {
      throw new AccessError('VALIDATION_ERROR', error.details.map((d) => d.message).join('; '), 400);
    }
    return value;
  }

  /** Normalize {username} | {usernames[]} → string[] with a stable order. */
  function usernameList(body) {
    return body.usernames || [body.username];
  }

  /**
   * The 6-1c restricted fence for the access-panel reads (code review of
   * !1308, #2124): the routes sit behind requireRepoScope's RAW scope check,
   * which admits a read-level wildcard at the middleware layer and never
   * consults the repo's own restriction. The panel's read model — a
   * restricted repo's posture AND its holder lists — must not serve what the
   * serving reads refuse: the same callerMayTraverseRepo verdict the card
   * path applies, with derived privilege (isSuperAdmin — a read wildcard is
   * NOT privileged). An exact-repo grant reads the panel as before
   * (level-blind at the repo level, the documented ruling); a fenced caller
   * gets the anti-enumeration 404, same envelope as the serving reads.
   */
  function assertRepoReadableForPanel(req, repo) {
    const { isSuperAdmin } = deriveScopeAuthz(req.okfScopes, req.okfIsSuperAdmin);
    if (callerMayTraverseRepo(repo, req.okfScopes, isSuperAdmin)) return;
    // Same denial contract as the serving fence (repository-controller's
    // assertRepoReadableByCaller): the refusal is an authz denial and is
    // audited, then denied with the anti-enumeration 404. Best-effort write —
    // an audit outage must not turn a 404 into a 500.
    writeAudit({
      action: 'authz.denied.repo',
      actor: (req.user && req.user.sub) || null,
      repo_id: repo.repo_id,
      source_ip: req.ip
    }).catch(() => {
      /* best-effort */
    });
    throw new AccessError('REPO_NOT_FOUND', `Repository ${repo.repo_id} not found`, 404);
  }

  async function loadRepo(repoId) {
    const db = await dbService.getConnection();
    let doc;
    try {
      doc = await db.collection('okf_repositories').document(repoId);
    } catch (err) {
      if (err && (err.code === 404 || err.errorNum === 1202 || err.errorNum === 1204)) {
        throw new AccessError('REPO_NOT_FOUND', `Repository ${repoId} not found`, 404);
      }
      throw err;
    }
    if (doc.deleted_at) {
      throw new AccessError('REPO_NOT_FOUND', `Repository ${repoId} not found`, 404);
    }
    return doc;
  }

  async function audit(action, req, repoId, details) {
    try {
      await writeAudit({
        action,
        actor: (req.user && req.user.sub) || null,
        actor_name: (req.user && (req.user.preferred_username || req.user.name)) || null,
        repo_id: repoId,
        details
      });
    } catch (err) {
      logger.warn('OKF access: audit write failed', { action, error: err.message });
    }
  }

  /**
   * Bump the repository's ACCESS VERSION - the cross-replica stamp of the
   * access state (#2498).
   *
   * The Studio's caches (the holders memo, the negative role cache) live in
   * the process that computed them. A grant served by THIS replica left the
   * other replica's caches untouched, so its panel kept showing the state
   * before the grant. The version is the shared fact both sides read: the
   * write bumps it, and every cache entry computed under an older version
   * answers nothing.
   *
   * It is written AFTER the Keycloak write: the version says "the access
   * state at this version is in Keycloak", never "a change is on its way".
   */
  async function bumpAccessVersion(repoId) {
    const db = await dbService.getConnection();
    await db
      .collection('okf_repositories')
      .update(repoId, { access_version: nodeCrypto.randomUUID() })
      .catch((err) => {
        // A failed stamp does not fail the grant: the write to Keycloak
        // already landed, and the caches still expire on their TTL.
        logger.warn('OKF access: access version bump failed', { repo_id: repoId, error: err.message });
      });
  }

  function requireConfigured() {
    if (!keycloakAccess.isConfigured()) {
      throw new AccessError(
        'ACCESS_CONTROL_UNCONFIGURED',
        'Grant/revoke requires Keycloak credentials (KC_OKF_ACCESS_CLIENT_SECRET) on okf-server',
        503
      );
    }
  }

  /**
   * The holders of a repository — computed ONCE and shared (#2192).
   *
   * The panel's read, the summary and the two pickers' searches all ask the
   * same question; the memo means the second and third asking cost NOTHING
   * (measured 2026-11-26: the panel's mount fired ~12 Keycloak admin calls,
   * every one of them for an answer the first call had already bought).
   */
  async function holdersFor(repo, configured) {
    if (!configured) {
      return { user_holders: [], group_holders: [], role_state: {} };
    }
    const holders = await holdersService.holdersFor(repo);
    return {
      user_holders: holders.user_holders,
      group_holders: holders.group_holders,
      role_state: holders.role_state
    };
  }

  /** GET /:repo_id/access — the panel's read model, computed SERVER-SIDE. */
  async function getAccess(req, res, next) {
    try {
      const repo = await loadRepo(req.params.repo_id);
      assertRepoReadableForPanel(req, repo);
      const configured = keycloakAccess.isConfigured();
      const holders = await holdersFor(repo, configured);
      res.status(200).json({
        repo_id: repo.repo_id,
        restricted: Boolean(repo.acl && repo.acl.restricted),
        required_scopes: (repo.acl && repo.acl.required_scopes) || [],
        user_holders: holders.user_holders,
        group_holders: holders.group_holders,
        role_state: holders.role_state,
        configured
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /:repo_id/access/summary — the panel's ONE read (#2192).
   *
   * The same facts as GET /access, named for the panel: who holds the
   * access (users, groups) and the ROLE STATE — which of this repository's
   * two scope roles exist yet. The role state is why the panel's mount used
   * to cost a dozen Keycloak calls: for a repository with no grant yet
   * every one of them 404s.
   */
  async function getAccessSummary(req, res, next) {
    try {
      const repo = await loadRepo(req.params.repo_id);
      assertRepoReadableForPanel(req, repo);
      const configured = keycloakAccess.isConfigured();
      const holders = await holdersFor(repo, configured);
      res.status(200).json({
        repo_id: repo.repo_id,
        restricted: Boolean(repo.acl && repo.acl.restricted),
        required_scopes: (repo.acl && repo.acl.required_scopes) || [],
        users: holders.user_holders,
        groups: holders.group_holders,
        role_state: holders.role_state,
        configured
      });
    } catch (err) {
      next(err);
    }
  }

  /** GET /:repo_id/access/users?q= — the grant picker's USER SEARCH.
   * Server-side Keycloak search (username/email/name); each result is marked
   * with whether the user already holds this repo's query access, so the
   * picker can check them off. Admin-scoped: the panel lives in the editor,
   * which regular users never reach. */
  async function getAccessUsers(req, res, next) {
    try {
      requireConfigured();
      const repo = await loadRepo(req.params.repo_id);
      const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 200) : '';
      // Current query-access holders: attribute grants + direct role grants.
      // #2192 — read from the SHARED holders (the memo), not from a fresh
      // pair of Keycloak lookups.
      const readHolders = await holdersService.holdersAtLevel(repo, 'read');
      const holderIds = new Set(readHolders.users.map((u) => u.id));
      const users = await keycloakAccess.searchUsers(q, 50);
      // Match count for the "select all N matching" action (grant-by-search).
      // Only for a non-empty query — an empty search is the whole realm, and
      // realm-wide grants go through groups, not through this panel.
      const total_matching = q ? await keycloakAccess.countUsers(q) : null;
      res.status(200).json({
        repo_id: repo.repo_id,
        q,
        total_matching,
        users: users.map((u) => ({ ...u, has_access: holderIds.has(u.id) }))
      });
    } catch (err) {
      next(err);
    }
  }

  /** GET /:repo_id/access/groups?q= — the group combobox's search. Server-side
   * Keycloak group search; each result marked with whether the group already
   * holds this repo's query access. */
  async function getAccessGroups(req, res, next) {
    try {
      requireConfigured();
      const repo = await loadRepo(req.params.repo_id);
      const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 200) : '';
      const groups = await keycloakAccess.searchGroups(q, 50);
      // #2192 — the holder names come from the SHARED holders (the memo).
      const readHolders = await holdersService.holdersAtLevel(repo, 'read');
      const holderNames = new Set(readHolders.groups.map((g) => g.name));
      res.status(200).json({
        repo_id: repo.repo_id,
        q,
        groups: groups.map((g) => ({ ...g, has_access: holderNames.has(g.name) }))
      });
    } catch (err) {
      next(err);
    }
  }

  /** PUT /:repo_id/access — toggle the restriction gate (works while serving). */
  async function putAccess(req, res, next) {
    try {
      const { restricted } = validate(toggleSchema, req.body);
      const repo = await loadRepo(req.params.repo_id);
      const db = await dbService.getConnection();
      const acl = { ...(repo.acl || {}), restricted };
      await db.collection('okf_repositories').update(repo.repo_id, { acl, updated_at: new Date().toISOString() });
      // D4 (W4 story 2): re-stamp the repo's source files so doc-repo's serve
      // paths refuse (or re-admit) them WITHOUT a runtime okf-server round-trip.
      // Best-effort + audited — a propagation failure leaves a stale snapshot
      // (named drift risk of the snapshot mechanism), so it must be visible.
      let propagation = null;
      try {
        propagation = await producerService.propagateRestrictedToSources(repo.repo_id, restricted);
      } catch (err) {
        propagation = { repo_id: repo.repo_id, restricted, error: err.message };
        logger.warn('okf_restricted propagation crashed (non-fatal)', { repo_id: repo.repo_id, error: err.message });
      }
      await audit('repo.access.restrict', req, repo.repo_id, {
        restricted,
        // Review fix (2026-11-07): the crash path builds {error} but the count
        // projection dropped it — the audit row then showed bare zeros,
        // indistinguishable from a repo with no source files. Carry the error
        // and an explicit total in the AUDIT row (the response keeps its
        // count-only shape) so crash-induced drift is visible where the drift
        // is supposed to be audited.
        propagation: propagation && {
          patched: (propagation.patched || []).length,
          failed: (propagation.failed || []).length,
          gone: (propagation.gone || []).length,
          total: propagation.total ?? null,
          error: propagation.error || undefined
        }
      });
      res.status(200).json({
        ok: true,
        repo_id: repo.repo_id,
        restricted,
        propagation: propagation && {
          patched: (propagation.patched || []).length,
          failed: (propagation.failed || []).length,
          gone: (propagation.gone || []).length,
          total: propagation.total
        }
      });
    } catch (err) {
      next(err);
    }
  }

  /** POST /:repo_id/access/grant — bulk per-user attribute grants.
   * Three shapes: {usernames[]} (picker checkboxes), {username} (back-compat),
   * {query} (grant-by-search: every directory user matching the query — the
   * scale path; the server walks all result pages itself). */
  async function grantAccess(req, res, next) {
    try {
      const body = validate(grantSchema, req.body);
      const { level } = body;
      requireConfigured();
      const repo = await loadRepo(req.params.repo_id);
      const scope = `okf:t:${repo.repo_id}:${level}`;

      if (body.query) {
        // Grant-by-search: users come FROM the directory (no missing entries
        // possible), granted with a small worker pool so 1000 users ≈ seconds,
        // not minutes. setUserScopes is idempotent for users already holding
        // the scope (the scope is appended to their EXISTING set).
        const users = await keycloakAccess.usersMatching(body.query);
        let granted = 0;
        const failures = [];
        const queue = [...users];
        async function worker() {
          for (;;) {
            const user = queue.shift();
            if (!user) return;
            try {
              const nextScopes = [...keycloakAccess.userScopes(user), scope];
              await keycloakAccess.setUserScopes(user, nextScopes);
              granted += 1;
            } catch {
              failures.push(user.username);
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(5, users.length) }, worker));
        holdersService.invalidate(repo.repo_id); // the holders changed
        await bumpAccessVersion(repo.repo_id); // ... and every other replica (#2498)
        await audit('repo.access.grant', req, repo.repo_id, {
          query: body.query,
          matched: users.length,
          granted,
          failed: failures,
          level,
          scope
        });
        res.status(200).json({ ok: granted > 0, query: body.query, matched: users.length, granted, failed: failures });
        return;
      }

      const usernames = usernameList(body);
      const granted = [];
      const missing = [];
      for (const username of usernames) {
        const user = await keycloakAccess.findUserByUsername(username);
        if (!user) {
          missing.push(username);
          continue;
        }
        const nextScopes = [...keycloakAccess.userScopes(user), scope];
        await keycloakAccess.setUserScopes(user, nextScopes);
        granted.push(username);
      }
      holdersService.invalidate(repo.repo_id); // the holders changed
      await bumpAccessVersion(repo.repo_id); // ... and every other replica (#2498)
      await audit('repo.access.grant', req, repo.repo_id, { usernames: granted, missing, level, scope });
      res.status(missing.length && !granted.length ? 404 : 200).json({
        ok: granted.length > 0,
        granted,
        missing,
        level
      });
    } catch (err) {
      next(err);
    }
  }

  /** POST /:repo_id/access/revoke — strip this repo's attribute scopes from users. */
  async function revokeAccess(req, res, next) {
    try {
      const usernames = usernameList(validate(revokeSchema, req.body));
      requireConfigured();
      const repo = await loadRepo(req.params.repo_id);
      const revoked = [];
      const missing = [];
      for (const username of usernames) {
        const user = await keycloakAccess.findUserByUsername(username);
        if (!user) {
          missing.push(username);
          continue;
        }
        const kept = keycloakAccess.userScopes(user).filter((s) => {
          const p = parseOkfScope(s);
          return !(p && p.repo === repo.repo_id);
        });
        await keycloakAccess.setUserScopes(user, kept);
        revoked.push(username);
      }
      holdersService.invalidate(repo.repo_id); // the holders changed
      await bumpAccessVersion(repo.repo_id); // ... and every other replica (#2498)
      await audit('repo.access.revoke', req, repo.repo_id, { usernames: revoked, missing });
      res.status(missing.length && !revoked.length ? 404 : 200).json({ ok: revoked.length > 0, revoked, missing });
    } catch (err) {
      next(err);
    }
  }

  /** POST /:repo_id/access/grant-group — one grant, any member count. */
  async function grantGroupAccess(req, res, next) {
    try {
      const { group, level } = validate(groupGrantSchema, req.body);
      requireConfigured();
      const repo = await loadRepo(req.params.repo_id);
      const scope = `okf:t:${repo.repo_id}:${level}`;
      const role = await keycloakAccess.ensureRole(scope);
      const grp = await keycloakAccess.ensureGroup(group);
      await keycloakAccess.setGroupRole(grp, role, true);
      holdersService.invalidate(repo.repo_id); // the holders changed
      await bumpAccessVersion(repo.repo_id); // ... and every other replica (#2498)
      await audit('repo.access.grant_group', req, repo.repo_id, { group, level, scope });
      res.status(200).json({ ok: true, group, level, scope, note: 'effective at each member next login' });
    } catch (err) {
      // Field bug (2026-10-17): a Keycloak 403 on role create surfaced as a
      // bare 500. The overwhelmingly likely cause is the service account
      // missing its realm-management grants — say so instead of a stack trace.
      if (err && err.statusCode === 502 && /role|group/i.test(err.message || '')) {
        return next(
          new AccessError(
            'KEYCLOAK_FORBIDDEN',
            'Keycloak refused the role/group operation — the okf-server service account is probably missing ' +
              'realm-management grants (manage-realm, manage-roles, manage-groups). See ' +
              'configs/keycloak/genie-realm.yaml, service-account-genie-proxy-client.',
            502
          )
        );
      }
      next(err);
    }
  }

  /** POST /:repo_id/access/revoke-group — remove the role from the group. */
  async function revokeGroupAccess(req, res, next) {
    try {
      const { group, level } = validate(groupRevokeSchema, req.body);
      requireConfigured();
      const repo = await loadRepo(req.params.repo_id);
      const levels = level ? [level] : ['read', 'admin'];
      const removed = [];
      for (const lv of levels) {
        const scope = `okf:t:${repo.repo_id}:${lv}`;
        let role;
        try {
          role = await keycloakAccess.ensureRole(scope);
        } catch (err) {
          if (err.statusCode === 404) continue;
          throw err;
        }
        const grp = await keycloakAccess.findGroupByName(group);
        if (!grp) continue;
        await keycloakAccess.setGroupRole(grp, role, false);
        removed.push(lv);
      }
      holdersService.invalidate(repo.repo_id); // the holders changed
      await bumpAccessVersion(repo.repo_id); // ... and every other replica (#2498)
      await audit('repo.access.revoke_group', req, repo.repo_id, { group, levels: removed });
      res.status(200).json({ ok: removed.length > 0, group, removed });
    } catch (err) {
      next(err);
    }
  }
  return {
    getAccess,
    getAccessSummary,
    getAccessUsers,
    getAccessGroups,
    putAccess,
    grantAccess,
    revokeAccess,
    grantGroupAccess,
    revokeGroupAccess,
    AccessError
  };
}

module.exports = createAccessController;
