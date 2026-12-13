// The RUN LEASE — the cross-replica liveness stamp (#2482).
//
// WHY THIS EXISTS: an in-process lock dies with the process. A second
// replica (or a blue-green swap) that answers a poll, or that runs the
// boot-time sweep, holds an EMPTY lock and would reap the first replica's
// LIVE work. The lease is the cross-process answer: the owner stamps
// `liveness: {instance, at}` on the doc that owns the work, refreshes it
// with a heartbeat, and every reader SKIPS a FRESH FOREIGN lease.
//
// THE VOCABULARY (one shape, one rule, every surface):
//   liveness = { instance, at } — `instance` names the holder
//   (`hostname:pid`), `at` is the ISO-8601 stamp of the last refresh.
//   A lease is FRESH when it is younger than the freshness window and it
//   was NOT taken by this process. A lease that is ABSENT, OWN-but-not-
//   in-flight, or STALE means the work has no live holder.
//
// The rule and the primitives live HERE so every surface answers the same
// question the same way — the head-suite runs (#2373), the PII rescans and
// the RAGAS runs/explains all read this module.
//
// THE FRESHNESS WINDOW floors at two heartbeats: a lease that expires
// BETWEEN two refreshes makes the cross-process protection silently a
// no-op. The window is compared in JS (Date.parse on the ISO stamp) and,
// for the bulk AQL sweeps, as an ISO-string comparison against a cutoff
// computed here — the same rule, expressed the way the statement needs it.
'use strict';

const os = require('os');
// The DEEP import is required, not a shortcut: the barrel pulls the whole
// shared library (validator, geoip-lite) at module load, and okf-server
// does not install those.
const { parsePositiveInt } = require('../shared-lib/validation-utils');

/** This process's identity — the lease holder's name. */
const LEASE_INSTANCE = os.hostname() + ':' + process.pid;

const DEFAULT_HEARTBEAT_MS = 10000;
const DEFAULT_FRESH_MS = 60000;

/**
 * The heartbeat period — how often the owner refreshes its lease.
 * @param {number} [overrideMs] - the surface's own period (kept for the
 *   head-suite knobs, which predate this module).
 */
function leaseHeartbeatMs(overrideMs) {
  if (Number.isFinite(overrideMs) && overrideMs > 0) return Math.max(1, Math.floor(overrideMs));
  const configured = parsePositiveInt(process.env.OKF_LEASE_HEARTBEAT_MS, DEFAULT_HEARTBEAT_MS);
  // A period of ZERO is not a period: it would make the holder refresh on
  // every tick of the event loop (a query per millisecond, on every
  // surface) and collapse the freshness window with it — every peer would
  // read every live lease as stale and reap the live work. A knob that
  // cannot be read as a period falls back to the default.
  return configured > 0 ? Math.max(1, configured) : DEFAULT_HEARTBEAT_MS;
}

/**
 * The freshness window — how long a lease still protects its holder.
 * @param {number} [overrideMs] - the surface's own window.
 * @param {number} [heartbeatOverrideMs] - the surface's own heartbeat. The
 *   window floors at two of ITS beats: a lease that expires BETWEEN two
 *   refreshes makes the cross-process protection silently a no-op, so the
 *   floor must be computed against the heartbeat that will renew it — not
 *   against another surface's.
 */
function leaseFreshMs(overrideMs, heartbeatOverrideMs) {
  const heartbeat = leaseHeartbeatMs(heartbeatOverrideMs);
  const configured =
    Number.isFinite(overrideMs) && overrideMs > 0
      ? Math.floor(overrideMs)
      : parsePositiveInt(process.env.OKF_LEASE_FRESH_MS, DEFAULT_FRESH_MS);
  // A window of ZERO is not a window: it falls back to the default, and the
  // floor below is the last word either way.
  return Math.max(2 * heartbeat, configured > 0 ? configured : DEFAULT_FRESH_MS);
}

/** The stamp a holder writes on the doc it owns. */
function leaseStamp() {
  return { instance: LEASE_INSTANCE, at: new Date().toISOString() };
}

/**
 * Is this lease a FRESH FOREIGN one — another process still holding the
 * work? The caller must then SKIP the doc, not reap it.
 *
 * @param {{instance?: string, at?: string}} [liveness] - the lease stamp
 * @param {number} freshMs - the freshness window
 */
function isLeaseFresh(liveness, freshMs) {
  if (!liveness || !liveness.instance) return false;
  // OUR OWN lease is not a cross-process signal: the in-process lock (the
  // surface's own in-flight map) is the authority for it.
  if (liveness.instance === LEASE_INSTANCE) return false;
  const at = Date.parse(liveness.at);
  if (Number.isNaN(at)) return false; // fail-safe toward cleanup
  return Date.now() - at < freshMs;
}

/**
 * The ISO cutoff a bulk AQL sweep compares against: a lease older than
 * this protects nobody. ISO-8601 stamps of the same shape compare
 * lexicographically in chronological order, so the statement can filter on
 * `liveness.at < @staleBefore` without a date function.
 *
 * @param {number} freshMs - the freshness window
 */
function leaseStaleBefore(freshMs) {
  return new Date(Date.now() - freshMs).toISOString();
}

/**
 * The AQL that REFRESHES a doc-borne lease, with the own-instance
 * predicate: a finishing run must not erase the lease of the replica that
 * took over from it, and a stalled run must not stamp a foreign holder.
 *
 * @param {string} collection - the collection the leased doc lives in
 */
function leaseRefreshAql(collection) {
  return (
    'FOR d IN ' +
    collection +
    ' FILTER d._key == @key && d.liveness != null && d.liveness.instance == @instance ' +
    'UPDATE d WITH { liveness: { instance: @instance, at: @at } } IN ' +
    collection
  );
}

/**
 * The AQL that RELEASES a doc-borne lease (the same own-instance
 * predicate).
 *
 * @param {string} collection - the collection the leased doc lives in
 */
function leaseReleaseAql(collection) {
  return (
    'FOR d IN ' +
    collection +
    ' FILTER d._key == @key && d.liveness != null && d.liveness.instance == @instance ' +
    'UPDATE d WITH { liveness: null } IN ' +
    collection
  );
}

/**
 * One unref-ed interval per in-flight run: the heartbeat that keeps the
 * lease fresh. Unreachable DB: the refresh is fire-and-forget — the
 * staleness window, not the transport, decides liveness.
 *
 * @param {object} db - the ArangoDB connection
 * @param {string} collection - the collection the leased doc lives in
 * @param {string} key - the leased doc's key
 * @param {number} [heartbeatMs] - the surface's own period
 * @returns {() => void} the release callback (stops the beat, clears the
 *   lease)
 */
function startLeaseHeartbeat(db, collection, key, heartbeatMs) {
  const refreshAql = leaseRefreshAql(collection);
  const releaseAql = leaseReleaseAql(collection);
  const timer = setInterval(() => {
    db.query(refreshAql, { key, instance: LEASE_INSTANCE, at: new Date().toISOString() }).catch(() => {});
  }, leaseHeartbeatMs(heartbeatMs));
  timer.unref();
  return () => {
    clearInterval(timer);
    db.query(releaseAql, { key, instance: LEASE_INSTANCE }).catch(() => {});
  };
}

/**
 * The document without its lease stamp.
 *
 * The lease names the instance that holds the work (`hostname:pid`) — the
 * service's own liveness signal. The instance id has no business leaving
 * the host (the topic-links lease's rule, verbatim), so every response
 * that carries the raw document passes through here.
 *
 * @param {object} [doc] - the document
 * @returns {object} the document without its lease
 */
function stripLease(doc) {
  if (!doc || typeof doc !== 'object' || !('liveness' in doc)) return doc;
  const copy = { ...doc };
  delete copy.liveness;
  return copy;
}

module.exports = {
  LEASE_INSTANCE,
  leaseHeartbeatMs,
  leaseFreshMs,
  leaseStamp,
  isLeaseFresh,
  leaseStaleBefore,
  leaseRefreshAql,
  leaseReleaseAql,
  startLeaseHeartbeat,
  stripLease
};
