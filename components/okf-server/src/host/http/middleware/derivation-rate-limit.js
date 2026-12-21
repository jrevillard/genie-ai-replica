// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The AUTHORIZATION DERIVATION's own budget (#2629).
//
// The surface rate limit (index.js) EXEMPTS the derivation
// (GET /api/okf/authz/graphs): in-cluster every caller shares ONE bucket
// (the proxy's address), so a derivation-shaped budget keyed on the client
// IP turned a fleet-scale run into REFUSED RUNS — the consumer fails
// closed (#2486). The exemption left the derivation with no ceiling at
// all: a caller holding a valid token could drive the per-call JWT
// verification and the resolver's work without a limit.
//
// THIS limiter is the ceiling the exemption needs, and it is deliberately
// NOT a second IP-keyed bucket:
//
// - It is mounted AFTER the authentication (route middleware on the
//   derivation route, okf-routes.js), so it counts only AUTHENTICATED
//   derivation spend. A request with no (or a malformed) bearer costs the
//   auth gate a plain 401 — no crypto, no resolver — and never spends the
//   budget: a tokenless flood cannot starve legitimate callers (the
//   global review of #2629's MR caught the pre-auth mount spending on
//   those free requests).
// - It keys on the VERIFIED SUBJECT (req.user.sub, req.ip only as a
//   defensive fallback), so every caller carries its own ceiling: the
//   fleet's aggregate allowance scales with its callers — the exact
//   property the shared IP bucket lacks and #2486 died of. Derivation
//   traffic is once per agent run, so a legitimate caller sits orders of
//   magnitude under the ceiling; a caller driving ~22 requests per second
//   sustained is abusing the resolver and is capped alone, its peers
//   untouched.
// - For the derivation's own shape, its store is disjoint from the
//   surface limit's by construction: the surface limit skips exactly
//   those requests. (A body-carrying GET on the path is NOT the
//   derivation's shape and is counted by BOTH — it is bounded in each
//   store, never exempt.)
//
// OKF_AUTHZ_RATE_LIMIT_MAX sizes it (requests per 15 minutes, default
// 20000). Any value that reduces numerically to 0 (0, 00, 0.0) DISABLES
// the budget — express-rate-limit 7 refuses a 0 limit, so "off" is this
// pass-through, never a passed 0 — and an invalid value falls back to the
// default, never to disabled. The MEASURED ceiling is the ADR agentic-018
// T13 venue run's to take (scripts/acceptance/probe_okf_authz_qps.py,
// which must run with the budget disabled); the default only has to bound
// abuse without shaping a legitimate run.
//
// NAMED residual, unchanged by this file: the derivation-shaped requests
// the auth gate REFUSES with a bearer present still pay a JWT
// verification each, and the surface limit's exemption (#2486) leaves
// that work unbounded here. It is the exemption's own pre-existing
// exposure, not this budget's — counting refused spend would hand the
// tokenless flood a starvation lever again.
const rateLimit = require('express-rate-limit');
const { parsePositiveInt } = require('../../../../shared-lib/validation-utils');

const DERIVATION_PATH = '/api/okf/authz/graphs';
const DERIVATION_PATH_SLASH = `${DERIVATION_PATH}/`;

/** The derivation budget default: requests per caller per 15 minutes. */
const DERIVATION_BUDGET_DEFAULT = 20000;

/**
 * Is this request the authorization derivation?
 *
 * The surface limit's exemption is narrow on purpose. The JSON body reader
 * is mounted BEFORE the authentication, so a body on an unbounded path
 * costs a full read and parse before the 401 — an unbounded path that
 * accepts a body is a free denial of service. The derivation is a
 * bodyless GET, so the exemption covers exactly that: never a request
 * that carries a body, and never another method.
 */
function isDerivationRequest(req) {
  if (req.method !== 'GET') return false;
  if (req.path !== DERIVATION_PATH && req.path !== DERIVATION_PATH_SLASH) return false;
  if (req.headers['transfer-encoding']) return false;
  const length = Number(req.headers['content-length'] || 0);
  return !(length > 0);
}

const rawDerivationMax = (process.env.OKF_AUTHZ_RATE_LIMIT_MAX ?? '').trim();
const derivationUnlimited = rawDerivationMax !== '' && Number(rawDerivationMax) === 0;

/** The derivation's own ceiling, mounted on the route AFTER the authentication. */
const derivationRateLimit = derivationUnlimited
  ? (req, res, next) => next()
  : rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: parsePositiveInt(rawDerivationMax, DERIVATION_BUDGET_DEFAULT, { min: 1 }),
      keyGenerator: (req) => req.user?.sub || req.ip
    });

module.exports = { derivationRateLimit, isDerivationRequest };
