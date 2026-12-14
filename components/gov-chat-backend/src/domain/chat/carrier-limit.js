/**
 * The fan-out carrier cap (#2081 F5a) as a pure decision.
 *
 * The carrier handed to chatqna (`authorized_graph_names` /
 * `sticky_graph_names`) is bounded so a crawl-scale deployment authorized for
 * thousands of graphs cannot hand an unbounded payload downstream. The
 * default is generous; an operator pins a smaller number via
 * `OKF_CARRIER_MAX_GRAPHS`.
 *
 * The env is read by the caller (the host service) and the raw value is passed
 * in: this module stays pure and free of any platform dependency, so it can be
 * unit-tested without mutating the process environment. The one-shot pin log
 * also lives in the caller.
 */

const CARRIER_MAX_GRAPHS_DEFAULT = 4096;

/**
 * Resolve the carrier cap from a raw environment value.
 *
 * Strict digits-only pre-check: a typo like "100abc" falls back to the default
 * rather than prefix-parsing as 100 — the Python siblings (`int()`) take the
 * default on the same value, and the three layers must not silently run
 * different caps on one deployment. A value below 1 is also rejected.
 *
 * @param {string|undefined} raw - the raw `OKF_CARRIER_MAX_GRAPHS` value
 * @returns {number} the cap, always >= 1
 */
function resolveCarrierLimit(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!/^\d+$/.test(trimmed)) return CARRIER_MAX_GRAPHS_DEFAULT;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : CARRIER_MAX_GRAPHS_DEFAULT;
}

module.exports = { resolveCarrierLimit, CARRIER_MAX_GRAPHS_DEFAULT };
