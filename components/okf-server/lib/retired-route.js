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
 * The gate reads that call as the canonical signal.
 */

/**
 * Mark a route handler as retired (a 410 stub kept for API compatibility).
 * The handler still answers the request: the marker is the registration's
 * declaration, and nothing at runtime reads it back.
 * @param {Function} handler the express handler answering 410
 * @returns {Function} the handler itself
 */
function retired(handler) {
  if (typeof handler !== 'function') {
    throw new Error('retired(): expected an express handler function');
  }
  return handler;
}

module.exports = { retired };
