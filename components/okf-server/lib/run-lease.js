// The RUN LEASE — the cross-replica liveness stamp (#2482).
//
// WHY THIS EXISTS: an in-process lock dies with the process. A second
// replica (or a blue-green swap) that answers a poll, or that runs the
// boot-time sweep, holds an EMPTY lock and would reap the first replica's
// LIVE work. The lease is the cross-process answer: the owner stamps
// `liveness: {instance, at}` on the doc that owns the work, refreshes it
// with a heartbeat, and every reader SKIPS a FRESH FOREIGN lease.
//
// THE VOCABULARY (one SHAPE, every surface):
//   liveness = { instance, at } — `instance` names the holder
//   (`hostname:pid`), `at` is the ISO-8601 stamp of the last refresh.
//   A lease is FRESH when it is younger than the freshness window and it
//   was NOT taken by this process.
//
// The shape and the primitives live HERE so every surface answers the same
// question the same way — the head-suite runs (#2373), the PII rescans and
// the RAGAS runs/explains all read this module.
//
// THE RULES ARE NAMED, because they are NOT interchangeable:
//   - the READER's rule (`isLeaseFresh`): a FRESH FOREIGN lease means
//     "wait" — another replica still holds the work;
//   - the REAPER's rule (`leaseReapPredicate`): a lease NOBODY holds —
//     absent, incomplete, or stale — may be reaped. The sweep reaps on
//     this one, and it runs rarely and only while the process is idle;
//   - the READ PATH's rule (`isLeaseStale`): only a lease that names a
//     holder and an instant, and that instant is AGED, says the holder
//     stopped renewing it. An ABSENT lease says nothing about a holder's
//     fate (a replica's run can be unleased while it runs — #2605), so a
//     read never reaps on an absent lease: it would kill live work.
//
// THE FRESHNESS WINDOW floors at two heartbeats: a lease that expires
// BETWEEN two refreshes makes the cross-process protection silently a
// no-op. The window is compared as an ISO-STRING comparison against a
// cutoff computed here — the same rule in JS and in the statements, so a
// reader never decides what a statement would refuse. (`isLeaseFresh` is
// the one exception: it has no statement counterpart, so it reads the
// stamp with Date.parse.)
//
// THE CARRIERS: a lease rides a FIELD of a doc. Two carriers are in this
// service — the run-borne one (a run document's `liveness`) and the
// slot-borne one (the conversion slot's `conversion_liveness`, a SIBLING of
// the repository doc's conversion record). The vocabulary is generic —
// every statement and every predicate below is PARAMETERISED by the field
// and by the doc variable the statement binds — so the second carrier is
// no longer a second family of hand-written statements (issue #2625).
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
 * The lease CARRIERS — the fields a lease rides on, per surface.
 *
 * The vocabulary is generic (a lease may ride any field), but the carriers
 * this service knows are NAMED here: the writer of a lease and the reader
 * that strips it cannot drift on the field's name (issue #2625).
 */
const LEASE_FIELD = {
  // the RUN-borne lease — the head-suite runs, the PII rescans, the RAGAS
  // runs/explains: a lease ON the run document.
  RUN: 'liveness',
  // the SLOT-borne lease — the conversion slot: a lease on the REPOSITORY
  // document, as a SIBLING of the conversion record (the record's writers
  // REPLACE it wholesale, so a lease inside it would be dropped).
  CONVERSION: 'conversion_liveness'
};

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
 * Is this lease STALE — its holder named it and then stopped renewing it?
 *
 * The READ PATH's rule, and the one its statement re-checks
 * (`leaseStalePredicate`): the lease names a holder and an instant, and
 * that instant is older than the freshness window. The holder's identity
 * is irrelevant — a container restarted in place keeps its hostname:pid,
 * so the AGE is what says whether the holder is alive.
 *
 * An ABSENT lease is NOT stale: a missing lease does not say the holder
 * died. A peer replica's run can be unleased — the lease of the run that
 * held the slot is released while the peer's run continues (#2605) — and a
 * lease that cannot be aged (no holder, no instant) says nothing about a
 * holder's fate either. Those records are the SWEEP's, not the read
 * path's.
 *
 * THE COMPARISON IS THE STATEMENT'S: the stamp is compared with the ISO
 * cutoff as a STRING, exactly as `leaseStalePredicate` compares it in the
 * statement. The two are ONE rule: a reader that aged a stamp the
 * statement would not (an exotic shape, a timezone offset) would issue a
 * write the statement refuses, on every read.
 *
 * THE STRING ORDER IS THE CHRONOLOGICAL ORDER because every writer emits
 * `new Date().toISOString()` — UTC, a `Z` suffix, millisecond precision.
 * A stamp in another shape (an offset, another precision) would sort
 * wrongly; nothing in this service writes one, and the reader and the
 * statement would age it the SAME wrong way — so it is the writer's
 * contract, not the reader's, that keeps the string order right.
 *
 * @param {{instance?: string, at?: string}} [liveness] - the lease stamp
 * @param {number} freshMs - the freshness window
 * @returns {boolean} true when the lease names a holder that stopped renewing
 */
function isLeaseStale(liveness, freshMs) {
  // The `== null` shape, not a falsy test: the statement states
  // `field.instance != null && field.at != null`, and the reader must
  // refuse exactly what the statement refuses.
  if (!liveness || liveness.instance == null || liveness.at == null) return false;
  // A window that cannot be read is not a window: `new Date(NaN)` would
  // throw, and a throw inside a repository read would be a 500.
  const window = Number.isFinite(freshMs) && freshMs > 0 ? freshMs : leaseFreshMs();
  return liveness.at <= leaseStaleBefore(window);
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
 * @param {string} [field] - the field the lease rides on
 */
function leaseRefreshAql(collection, field = LEASE_FIELD.RUN) {
  return (
    'FOR d IN ' +
    collection +
    ' FILTER d._key == @key && ' +
    leaseOwnPredicate('d', field) +
    ' UPDATE d WITH { ' +
    field +
    ': { instance: @instance, at: @at } } IN ' +
    collection
  );
}

/**
 * The AQL that RELEASES a doc-borne lease (the same own-instance
 * predicate).
 *
 * @param {string} collection - the collection the leased doc lives in
 * @param {string} [field] - the field the lease rides on
 */
function leaseReleaseAql(collection, field = LEASE_FIELD.RUN) {
  return (
    'FOR d IN ' +
    collection +
    ' FILTER d._key == @key && ' +
    leaseOwnPredicate('d', field) +
    ' UPDATE d WITH { ' +
    field +
    ': null } IN ' +
    collection
  );
}

/**
 * The TAKE-OVER predicate: a lease this process may CLAIM — absent,
 * incomplete (no holder or no instant), its own, or stale. The claim is
 * what a SLOT-shaped lease needs (a slot is taken, not merely refreshed);
 * the run-borne lease never takes over, it only refreshes its own.
 *
 * @param {string} docVar - the AQL variable the document is bound to
 * @param {string} field - the field the lease rides on
 * @returns {string} the predicate, WITHOUT the FILTER keyword
 */
function leaseTakeoverPredicate(docVar, field) {
  return (
    `${docVar}.${field} == null || ${docVar}.${field}.at == null || ` +
    `${docVar}.${field}.instance == null || ${docVar}.${field}.instance == @instance || ` +
    `${docVar}.${field}.at <= @staleBefore`
  );
}

/**
 * The REAP predicate: a lease NOBODY holds — absent, incomplete, or stale.
 * A fresh lease is left alone, whoever holds it: the AGE decides, not the
 * holder's identity.
 *
 * @param {string} docVar - the AQL variable the document is bound to
 * @param {string} field - the field the lease rides on
 * @returns {string} the predicate, WITHOUT the FILTER keyword
 */
function leaseReapPredicate(docVar, field) {
  return (
    `${docVar}.${field} == null || ${docVar}.${field}.at == null || ` +
    `${docVar}.${field}.instance == null || ${docVar}.${field}.at <= @staleBefore`
  );
}

/**
 * The OWN predicate: only THIS process's lease. A finishing run must not
 * erase the lease of the replica that took over from it.
 *
 * @param {string} docVar - the AQL variable the document is bound to
 * @param {string} field - the field the lease rides on
 * @returns {string} the predicate, WITHOUT the FILTER keyword
 */
function leaseOwnPredicate(docVar, field) {
  return `${docVar}.${field} != null && ${docVar}.${field}.instance == @instance`;
}

/**
 * The STALE predicate — the READ PATH's rule, in the statement's shape: the
 * lease names a holder and an instant, and that instant is older than the
 * cutoff. An ABSENT lease is NOT stale: it says nothing about a holder's
 * fate (a replica's run can be unleased while it runs — #2605), so a read
 * never reaps on an absent lease — it would kill live work.
 *
 * @param {string} docVar - the AQL variable the document is bound to
 * @param {string} field - the field the lease rides on
 * @returns {string} the predicate, WITHOUT the FILTER keyword
 */
function leaseStalePredicate(docVar, field) {
  return (
    `${docVar}.${field} != null && ${docVar}.${field}.instance != null && ` +
    `${docVar}.${field}.at != null && ${docVar}.${field}.at <= @staleBefore`
  );
}

/**
 * The AQL that CLAIMS a doc-borne lease — the slot-shaped statement: it
 * takes the lease over when the previous holder's lease is gone (absent,
 * incomplete or stale) and refreshes it when it is already ours.
 *
 * The doc is addressed by its repository id (`@repo_id` — the repository
 * document's key IS its repo_id).
 *
 * @param {string} collection - the collection the leased doc lives in
 * @param {string} field - the field the lease rides on
 */
function leaseClaimAql(collection, field) {
  return (
    'LET doc = DOCUMENT(' +
    collection +
    ', @repo_id)\n' +
    'FILTER doc != null\n' +
    'FILTER ' +
    leaseTakeoverPredicate('doc', field) +
    '\n' +
    'UPDATE doc WITH { ' +
    field +
    ': { instance: @instance, at: @at } } IN ' +
    collection
  );
}

/**
 * The AQL that RENEWES the leases of the documents this process holds —
 * the same take-over predicate as the claim, over a set of documents.
 *
 * @param {string} collection - the collection the leased docs live in
 * @param {string} field - the field the lease rides on
 */
function leaseRenewAql(collection, field) {
  return (
    'FOR r IN ' +
    collection +
    '\n' +
    'FILTER r._key IN @repos\n' +
    'FILTER ' +
    leaseTakeoverPredicate('r', field) +
    '\n' +
    'UPDATE r WITH { ' +
    field +
    ': { instance: @instance, at: @at } } IN ' +
    collection
  );
}

/**
 * The AQL that RELEASES a doc-borne lease addressed by its id — the
 * doc-addressed sibling of `leaseReleaseAql` (which addresses the doc by
 * its key).
 *
 * @param {string} collection - the collection the leased doc lives in
 * @param {string} field - the field the lease rides on
 */
function leaseDocReleaseAql(collection, field) {
  return (
    'LET doc = DOCUMENT(' +
    collection +
    ', @repo_id)\n' +
    'FILTER doc != null\n' +
    'FILTER ' +
    leaseOwnPredicate('doc', field) +
    '\n' +
    'UPDATE doc WITH { ' +
    field +
    ': null } IN ' +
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
 * @param {string} [field] - the field the lease rides on
 * @returns {object} the document without its lease
 */
function stripLease(doc, field = LEASE_FIELD.RUN) {
  if (!doc || typeof doc !== 'object' || !(field in doc)) return doc;
  const copy = { ...doc };
  delete copy[field];
  return copy;
}

module.exports = {
  LEASE_INSTANCE,
  LEASE_FIELD,
  leaseHeartbeatMs,
  leaseFreshMs,
  leaseStamp,
  isLeaseFresh,
  isLeaseStale,
  leaseStaleBefore,
  leaseTakeoverPredicate,
  leaseReapPredicate,
  leaseOwnPredicate,
  leaseStalePredicate,
  leaseRefreshAql,
  leaseReleaseAql,
  leaseClaimAql,
  leaseRenewAql,
  leaseDocReleaseAql,
  startLeaseHeartbeat,
  stripLease
};
