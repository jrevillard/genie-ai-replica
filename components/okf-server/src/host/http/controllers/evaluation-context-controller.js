// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2061 phase 2 — E-1, the Evaluation Context API.
//
// The WRITE surface (create / refresh) is SUPERADMIN-ONLY, and the operator
// decision says that means BOTH superadmin populations: the `tools-admin`
// realm role OR a wildcard `okf:*:*:admin` scope. A repo-scoped admin scope
// is NOT enough — a context can name any repository, so the authority to
// write one is deployment-wide.
//
// The READ surface (list / get) is open to the same population: the contexts
// are the operator-facing catalogue, and a curator CONSUMES a context by
// name, never by editing one.

const { actorFrom } = require('./actor-from.js');

/**
 * Dissolution wave D3 (#2711): a FACTORY over the composition barrel's
 * lazy accessors — deps injected, bodies verbatim.
 *
 * @param {{ evalCtxService: object, scopeAuthz: object }} deps
 * @returns {object} the context surface (requireSuperadmin, the gate
 *   factory + predicate, the seven handlers)
 */
function createEvaluationContextController({ evalCtxService, scopeAuthz }) {
  const { deriveScopeAuthz } = scopeAuthz;

  /**
   * The superadmin gate for the context write surface: the `tools-admin`
   * realm role OR a wildcard admin scope. A repo-scoped admin is NOT
   * superadmin here — a context may name ANY repository, so writing one is a
   * deployment-wide power.
   *
   * The PREDICATE is exported so the run leg asks the same question in the
   * same place: the cross-context experiment is a deployment-wide power too.
   */
  function isSuperadminCaller(req) {
    // The authority's answer (deriveScopeAuthz): the tools-admin role OR an
    // ADMIN-level wildcard is superadmin — a read wildcard is NOT (#2124).
    // This used to hand-parse the wildcard inline; two copies of "who is
    // superadmin" drift (altitude review of !1308).
    return deriveScopeAuthz(req.okfScopes, req.okfIsSuperAdmin).isSuperAdmin;
  }

  /**
   * #2342 — ONE gate factory for the superadmin authority rule (#2335
   * /simplify: four copies of the rule had drifted into four shapes — two
   * middlewares and two inline throws). The PREDICATE above decides; the
   * factory wraps the REFUSAL, and the refusal MESSAGE stays per-surface
   * (the ledger refusal speaks for the ledger, the context refusal for the
   * context UI).
   *
   *   requireSuperadminGate(handlerName, message) → express middleware —
   *     handlerName keeps the route-stack handler name the stack pins read.
   *   requireSuperadminGate.throw(req, message) → for flows that are NOT
   *     middleware: throws FORBIDDEN_SCOPE/403 when the caller is not
   *     superadmin, returns otherwise (the #2061 experiment and bind legs).
   */
  function requireSuperadminGate(handlerName, message) {
    return {
      [handlerName]: function (req, res, next) {
        if (isSuperadminCaller(req)) return next();
        return res.status(403).json({ error: 'FORBIDDEN_SCOPE', message });
      }
    }[handlerName];
  }

  requireSuperadminGate.throw = function throwUnlessSuperadmin(req, message) {
    if (isSuperadminCaller(req)) return;
    const err = new Error(message);
    err.code = 'FORBIDDEN_SCOPE';
    err.status = 403;
    throw err;
  };

  const requireSuperadmin = requireSuperadminGate(
    'requireSuperadmin',
    'an evaluation context may be created and refreshed only by a superadmin (the tools-admin role or a wildcard okf:*:*:admin scope)'
  );

  /** The service-call opts: the actor shape (the principal who did it). */
  const opts = (req) => ({ actor: actorFrom(req) });

  async function createContext(req, res, next) {
    try {
      // The service is awaited BEFORE the status is set: a refusal must
      // never leave a success status stamped on the response (the shared
      // error handler owns the refusal's status).
      const doc = await evalCtxService.createContext(req.body || {}, opts(req));
      res.status(201).json(doc);
    } catch (err) {
      next(err);
    }
  }

  async function listContexts(req, res, next) {
    try {
      const items = await evalCtxService.listContexts();
      res.status(200).json({ items });
    } catch (err) {
      next(err);
    }
  }

  async function getContext(req, res, next) {
    try {
      const doc = await evalCtxService.getContext(req.params.id);
      res.status(200).json(doc);
    } catch (err) {
      next(err);
    }
  }

  async function refreshContext(req, res, next) {
    try {
      const doc = await evalCtxService.refreshContext(req.params.id, opts(req));
      res.status(200).json(doc);
    } catch (err) {
      next(err);
    }
  }

  /**
   * #2061 phase 4 (E-5) — the composer's PREVIEW.
   *
   * The resolution a create WOULD freeze, without writing anything: a context
   * is immutable and has no delete route, so the operator must see the union
   * before it commits. The same `resolveContext` the create calls — the
   * preview and the created context cannot disagree.
   */
  async function previewContext(req, res, next) {
    try {
      const doc = await evalCtxService.previewContext(req.body || {});
      res.status(200).json(doc);
    } catch (err) {
      next(err);
    }
  }

  /**
   * #2061 phase 4 (E-5) — the composer's SOURCE: the deployment's groups,
   * each with the grants it carries and the members it holds.
   *
   * Superadmin-gated for the same reason the write surface is: a group is a
   * deployment-wide principal, and its membership is not a per-repo fact.
   */
  async function listGroups(req, res, next) {
    try {
      const q = req.query && typeof req.query.q === 'string' ? req.query.q : '';
      const items = await evalCtxService.listGroups(q);
      res.status(200).json({ items });
    } catch (err) {
      next(err);
    }
  }

  /**
   * #2061 phase-4 amendment (David, 2026-11-25): UPDATE a context — rename
   * it, add/remove its group memberships. A membership change re-resolves
   * through the one authority and bumps the version (the audit rides the
   * service).
   */
  async function updateContext(req, res, next) {
    try {
      const doc = await evalCtxService.updateContext(req.params.id, req.body || {}, opts(req));
      res.status(200).json(doc);
    } catch (err) {
      next(err);
    }
  }

  /**
   * #2061 phase-4 amendment (David, 2026-11-25): DELETE a context — refused
   * (409 CONTEXT_IN_USE, naming the suites) while any suite is bound to it.
   */
  async function deleteContext(req, res, next) {
    try {
      const doc = await evalCtxService.deleteContext(req.params.id, opts(req));
      res.status(200).json(doc);
    } catch (err) {
      next(err);
    }
  }

  return {
    requireSuperadmin,
    requireSuperadminGate,
    isSuperadminCaller,
    createContext,
    listContexts,
    getContext,
    refreshContext,
    updateContext,
    deleteContext,
    previewContext,
    listGroups
  };
}

module.exports = { createEvaluationContextController };
