// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * lib/retired-route.js — the ONE declarative retirement marker of a route.
 *
 * WHY: a retired route used to be recognisable only by convention (a
 * handler identifier starting with "retired") or by an inline
 * `status(410)` in the registration statement. Both are heuristics: a
 * handler answering 410 from inside a controller body, under any other
 * name, was invisible to the smoke-route gate
 * (tests/okf-smoke-routes/check-smoke-routes.sh) and its pinned retired
 * count stayed green.
 *
 * The registration now SAYS it: `router.post('/path', gate, retired(handler))`.
 * The gate reads that call as the canonical signal, and the wrapper is the
 * runtime half of the same fact (it stamps `retired = true` on the
 * middleware it returns, so a reader at runtime sees what the source
 * reader sees).
 */

/**
 * Mark a route handler as retired (a 410 stub kept for API compatibility).
 * The handler still answers the request — the wrapper adds the declaration,
 * it does not change the answer.
 * @param {Function} handler the express handler answering 410
 * @returns {Function} the same behaviour, carrying `retired = true`
 */
function retired(handler) {
  if (typeof handler !== 'function') {
    throw new Error('retired(): expected an express handler function');
  }
  const marked = function retiredRoute(req, res, next) {
    return handler(req, res, next);
  };
  marked.retired = true;
  return marked;
}

module.exports = { retired };
