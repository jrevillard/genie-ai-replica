// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * job-registry — the ONE 202+poll job registry for the detached Studio jobs
 * (UX-4, #1514 review round: the bulk-PII job was a verbatim clone of the
 * suggest-job skeleton in frontmatter-service.js; this module is the
 * extraction so the next detached job stops copy-pasting it).
 *
 * Contract shared by every call site:
 *  - the job DOC in ArangoDB is the source of truth across replicas (#2481:
 *    with okf-server at 2 replicas a poll lands on a random pod; a Map-only
 *    registry answers 404 on the pod that did not start the job). The live
 *    object the worker mutates stays local; the worker mirrors it with
 *    settle() (debounced while running, awaited at the terminal state), and
 *    get() reads the doc.
 *  - the doc carries an owner lease (ADR agentic-017 D7 shape:
 *    {instance, at}) renewed by the registry's own heartbeat with a
 *    conditional write keyed on the owner instance. A poll that reads a
 *    'running' doc whose lease is STALE (or absent: a doc written by a build
 *    that predates the lease, or by a replica that died before its first
 *    renewal) reports it as failed ("the replica that ran this job is gone")
 *    instead of running forever. A read that fails for any other reason (the
 *    database unreachable) answers from the local Map when this replica ran
 *    the job, and otherwise rejects with JOB_STORE_UNAVAILABLE (status 503)
 *    rather than reading as "job absent" (#2787).
 *  - a registry created WITHOUT a db handle keeps the original in-memory
 *    behavior (tests, and any caller that has no store): settle() is a no-op
 *    and get() is synchronous-fast through the Map.
 *  - the cap prunes OLDEST FINISHED jobs first and never evicts a running
 *    one, so a burst of finished jobs cannot squeeze an active one out;
 *  - get() returns a SHALLOW COPY — a poller can never mutate the live entry.
 */
<<<<<<< HEAD:components/okf-server/services/job-registry.js
const nodeCrypto = require('node:crypto');
const os = require('node:os');

const { isExpectedAbsence } = require('../shared-lib/arango-absence');

const JOBS_COLLECTION = 'okf_async_jobs';

/** The job store could not be reached: the code/status pair is the envelope
 * consumers match (the error handler echoes the code, the message is fixed so
 * the driver's text - internal hosts, ports - never reaches the caller). */
class JobStoreUnavailableError extends Error {
  constructor(cause) {
    super('the job store is unreachable');
    this.name = 'JobStoreUnavailableError';
    this.code = 'JOB_STORE_UNAVAILABLE';
    this.status = 503;
    this.cause = cause;
  }
}

// The lease pair, the head-suite shape: a heartbeat/refresh every 10 s and a
// fresh window of 6 beats (a lease expiring BETWEEN two refreshes would make
// the cross-replica protection silently a no-op).
const LEASE_HEARTBEAT_MS = 10000;
const LEASE_FRESH_MS = 60000;
// The running-state mirror cadence: progress writes coalesce on a short
// debounce, independent of the 10 s lease beat (a burst of progress updates
// becomes one doc write; the lease is what the heartbeat owns).
const MIRROR_DEBOUNCE_MS = 1000;
// How long a job doc SURVIVES its last mirror write (#2832: nothing ever
// deleted them — terminal docs accumulated forever, and a dead replica's
// 'running' doc stayed behind to confuse the stale-lease reads). Every
// write stamps a numeric `expires_at` the collection's TTL index reads, so
// a live job's beats keep moving the doc out of reach of expiry while a
// dead one's doc ages out. Polls read BY ID and no surface lists past
// jobs, so a week past the last write no reader is left to answer.
const JOB_DOC_TTL_SECONDS = 7 * 24 * 60 * 60;
// The stamp both writers of the field compute — the mirror write and the
// lease renewal are ONE concept, and a renewal that stops re-stamping
// expires a live job mid-run.
const expiryStamp = () => Math.floor(Date.now() / 1000) + JOB_DOC_TTL_SECONDS;

const OWNER_INSTANCE = os.hostname() + ':' + process.pid;

// The renewal: conditional on the owner instance, exactly the D7 contract
// (renewal keyed on the claim's owner token; a renewal matching nothing means
// the lease was lost). The doc may not have landed yet (first write in
// flight) — the renewal then simply matches nothing and the next beat retries.
const LEASE_RENEW_AQL =
  'FOR d IN ' +
  JOBS_COLLECTION +
  ' FILTER d._key == @key && d.owner.instance == @instance ' +
  'UPDATE d WITH { owner: { instance: @instance, at: @at }, expires_at: @expires_at } IN ' +
  JOBS_COLLECTION;

=======
>>>>>>> origin/main:components/okf-server/src/domain/import/job-registry.js
/**
 * @param {object} opts
 * @param {string} opts.prefix  job-id prefix, one per registry (sg/bp/dd/…)
 * @param {number} [opts.cap]   max live jobs before finished ones prune (default 100)
<<<<<<< HEAD:components/okf-server/services/job-registry.js
 * @param {object|Function} [opts.db]  ArangoDB handle (or an async resolver for it);
 *   with it the job docs are the durable, cross-replica truth
 */
function createJobRegistry({ prefix, cap = 100, db = null }) {
=======
 * @param {() => string} opts.mintSuffix  the random id suffix (R1: the crypto
 *   never enters the domain — the caller injects it, truncation included)
 */
function createJobRegistry({ prefix, cap = 100, mintSuffix }) {
>>>>>>> origin/main:components/okf-server/src/domain/import/job-registry.js
  const jobs = new Map();
  const dbHandle = async () => (typeof db === 'function' ? db() : db);
  const timers = new Map(); // job_id -> pending debounce timeout
  const unmirrored = new Map(); // job_id -> retry attempts left for a failed create/terminal write
  // Per job, the tail of its write chain. Writes are whole snapshots and the
  // driver does not preserve issue order (a slow create write landing after
  // the terminal one would revert it), so one job's writes run one at a time
  // in issue order: each snapshot is applied over the previous, and the last
  // one issued is the last one applied.
  const writeChains = new Map(); // job_id -> tail promise
  let heartbeat = null;

  const nowIso = () => new Date().toISOString();

  const writeOnce = async (job) => {
    // The mirror is best-effort by design: no handle (or a partial one in a
    // unit-test mock) leaves the local Map as this pod's truth. The handle
    // resolution is caught too: its resolver rejects during an Arango outage,
    // and callers fire this floating (create, the debounce), where a rejection
    // would be unhandled and Node exits the process on those.
    const handle = await dbHandle().catch(() => null);
    if (!handle || typeof handle.collection !== 'function') return false;
    const doc = {
      ...job,
      _key: job.job_id,
      owner: { instance: OWNER_INSTANCE, at: nowIso() },
      // The expiry the TTL index reads — recomputed per write, so the doc
      // lives JOB_DOC_TTL_SECONDS past its LAST mirror write (#2832).
      expires_at: expiryStamp()
    };
    // overwriteMode update: the doc merges over the prior snapshot, so the
    // worker's whole current state lands without a read-modify-write.
    return handle
      .collection(JOBS_COLLECTION)
      .save(doc, { overwriteMode: 'update' })
      .then(() => true)
      .catch(() => false);
  };

  const writeDoc = (job) => {
    const prev = writeChains.get(job.job_id) || Promise.resolve();
    const next = prev.then(() => writeOnce(job));
    writeChains.set(
      job.job_id,
      next.catch(() => {})
    );
    return next;
  };

  // How many beats a failed create/terminal mirror is retried for: enough to
  // outlive the lease window (derived, so raising the window cannot silently
  // outgrow the retries), past which the stale-lease verdict is the honest one.
  const TERMINAL_MIRROR_RETRIES = Math.ceil(LEASE_FRESH_MS / LEASE_HEARTBEAT_MS);

  const renewLeases = async () => {
    // Every job this replica still owns renews, not only the running ones: a
    // finished job whose terminal mirror is still owed keeps a 'running' doc,
    // and its lease must stay fresh until that doc says it ended or the
    // stale-lease verdict reports a succeeded job as failed. The AQL's
    // owner.instance guard keeps the renewal safe for the rest.
    const owed = () => [...unmirrored.values()].some((left) => left > 0);
    const owned = [...jobs.values()].filter((j) => j.status === 'running' || (unmirrored.get(j.job_id) || 0) > 0);
    // The heartbeat stays armed while a terminal mirror is still owed.
    // Disarmed only when neither is left, and re-armed by the next create.
    if (!owned.length && !owed()) {
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      return;
    }
    // Re-armed here as well: a beat that ran during an outage disarmed nothing
    // (the early return above only fires on an empty set), but a heartbeat
    // cleared by an earlier beat while a retry was pending would otherwise stay
    // dark until the next create.
    armHeartbeat();
    const handle = await dbHandle().catch(() => null);
    if (!handle) return;
    if (typeof handle.query === 'function') {
      // Independent renewals, one round trip each: in parallel, a slow query
      // delays no sibling's renewal toward the stale window.
      await Promise.all(
        owned.map((job) =>
          handle
            .query(LEASE_RENEW_AQL, {
              key: job.job_id,
              instance: OWNER_INSTANCE,
              at: nowIso(),
              // The beat is what a running job has when its worker reports no
              // progress: the renewal re-stamps the TTL field, or a job
              // silent for JOB_DOC_TTL_SECONDS expires mid-run (#2832).
              expires_at: expiryStamp()
            })
            .catch(() => {})
        )
      );
    }
    // The terminal write is what tells the other replicas the job ended: a
    // failed one leaves a running doc whose owner stops beating, and the
    // stale-lease verdict would report a successfully finished job as failed.
    // A retry counts as a beat spent whatever this beat's outcome: the bound is
    // on ATTEMPTS, so a run of failures cannot extend the lease past it.
    // Infinity (a create's bound, see create()) never runs out.
    for (const [id, left] of unmirrored) {
      const job = jobs.get(id);
      // The cap pruned the job: nothing is left to mirror, and an entry kept
      // here would hold the heartbeat armed for the process lifetime. The
      // trade: a pruned job's doc never lands, so other replicas 404 it for
      // good (the same outcome as before the retry existed) — the local Map
      // is all that pod has, and healing it is not worth an eternal beat.
      if (!job) {
        unmirrored.delete(id);
        continue;
      }
      const ok = left > 0 && (await writeDoc(job));
      // Superseded while the write was queued (a terminal settle deleted or
      // reset the entry): this beat's stale count must not overwrite it, or a
      // settled job gets its retry resurrected and the heartbeat never ends.
      if (unmirrored.get(id) !== left) continue;
      if (ok) unmirrored.delete(id);
      else unmirrored.set(id, Math.max(0, left - 1));
    }
    // The last retry was just spent: disarm rather than beat on an empty set.
    if (![...jobs.values()].some((j) => j.status === 'running') && !owed()) {
      unmirrored.clear();
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
    }
  };

  const armHeartbeat = () => {
    if (!db || heartbeat) return;
    heartbeat = setInterval(() => {
      // The interval callback's rejection is nobody's to catch: a db blip in
      // the handle resolution would surface as an unhandled rejection, which
      // Node turns into process exit by default. The lease is best-effort.
      renewLeases().catch(() => {});
    }, LEASE_HEARTBEAT_MS);
    heartbeat.unref();
  };

  return {
    /** Create + register a running job. Returns the LIVE object (the caller's
     * worker writes onto it); routes hand pollers the get() copy instead. */
    create(seed = {}) {
<<<<<<< HEAD:components/okf-server/services/job-registry.js
      const id = `${prefix}${Date.now()}-${nodeCrypto.randomUUID().slice(0, 6)}`;
      const job = { job_id: id, status: 'running', started_at: nowIso(), ...seed };
=======
      const id = `${prefix}${Date.now()}-${mintSuffix()}`;
      const job = { job_id: id, status: 'running', started_at: new Date().toISOString(), ...seed };
>>>>>>> origin/main:components/okf-server/src/domain/import/job-registry.js
      jobs.set(id, job);
      if (jobs.size > cap) {
        for (const [k, v] of jobs) {
          if (jobs.size <= cap) break;
          if (v.status !== 'running') jobs.delete(k);
        }
      }
      // The first mirror write is the one that makes the job visible to the
      // OTHER replicas: a lost one is retried on the heartbeat's beats (the
      // same machinery the terminal write uses), or a poll on another replica
      // reads "no such job" for the whole run (#2789). Unbounded while the
      // job runs: with no doc there is no lease whose expiry could justify
      // giving up, and the terminal settle's own write ends the retry.
      writeDoc(job)
        .then((ok) => {
          if (!ok && db) {
            unmirrored.set(id, Infinity);
            // The write may resolve after a beat found nothing to do and
            // disarmed the interval: re-arm, or the retry sits dark.
            armHeartbeat();
          }
        })
        .catch(() => {});
      armHeartbeat();
      return job;
    },
    /** Mirror the live job to the shared doc. Debounced while running;
     * `immediate` (the terminal call, awaited by the worker) writes now. */
    settle(job, { immediate = false } = {}) {
      if (!db || !job) return Promise.resolve();
      if (immediate) {
        const t = timers.get(job.job_id);
        if (t) clearTimeout(t);
        timers.delete(job.job_id);
        const done = writeDoc(job);
        if (job.status !== 'running') {
          done
            .then((ok) => {
              // The write landed: whatever retry was armed (a create's
              // Infinity included) has nothing left to mirror. Without the
              // delete, a create-armed entry survives the successful settle
              // and beats forever once the store goes down again. Ordering is
              // safe: this write is chained behind the create's, whose arm
              // runs first.
              if (!ok) unmirrored.set(job.job_id, TERMINAL_MIRROR_RETRIES);
              else unmirrored.delete(job.job_id);
              return renewLeases();
            })
            .catch(() => {});
        }
        return done;
      }
      if (timers.has(job.job_id)) return Promise.resolve();
      const t = setTimeout(() => {
        timers.delete(job.job_id);
        writeDoc(job);
      }, MIRROR_DEBOUNCE_MS);
      if (t.unref) t.unref();
      timers.set(job.job_id, t);
      return Promise.resolve();
    },
    /** Snapshot copy, or null for an unknown id. Reads the shared doc first
     * (the second replica answers from it), the local Map in the ms window
     * before the first mirror write landed. A running doc whose owner lease
     * is stale or absent reads as failed. A store outage rejects with
     * JOB_STORE_UNAVAILABLE instead of answering null, so a caller can never
     * read "the store is down" as "no such job" (#2787). */
    async get(id) {
      const local = jobs.get(id);
      // The store unavailable is one answer however it surfaces: the resolver
      // rejects during an Arango outage (it retries, then gives up) exactly as
      // a read on an acquired handle does, and neither may read as "absent".
      let handle;
      try {
        handle = await dbHandle();
      } catch (err) {
        if (local) return { ...local };
        throw new JobStoreUnavailableError(err);
      }
      if (!handle) return local ? { ...local } : null;
      let doc = null;
      try {
        doc = await handle.collection(JOBS_COLLECTION).document(id);
      } catch (err) {
        // A genuine miss falls through to the local Map; an outage must NOT
        // read as "job absent" (the poll would answer 404 for a running job).
        // The replica that ran the job still answers from its Map; any other
        // replica has nothing to answer from, and says the store is down.
        // Strict here: only the driver's own absence (errorNum 1202/1204, or
        // the server's 'no match') counts. A bare status 404 with no errorNum
        // is a gateway/proxy answer, i.e. a fault on the way to the store.
        if (!isExpectedAbsence(err)) {
          if (local) return { ...local };
          throw new JobStoreUnavailableError(err);
        }
      }
      if (!doc) return local ? { ...local } : null;
      // The doc trails the live object between mirror beats: the local entry
      // (this pod ran the job) carries the fresher state and wins field by
      // field; the doc contributes what a second replica needs (owner lease).
      const snap = { ...doc, ...(local || {}) };
      delete snap._key;
      delete snap._id;
      delete snap._rev;
      delete snap.owner;
      delete snap.expires_at;
      // The lease verdict reads the DOC's owner (the local Map's freshness is
      // the in-flight reality on this pod, answered above by the merge). An
      // ABSENT owner on a running doc is as dead as a stale one: a doc written
      // before the lease existed, or by a replica that died before its first
      // renewal, would otherwise poll 'running' forever (nothing reaps these).
      if (!local && snap.status === 'running' && (!doc.owner || doc.owner.instance !== OWNER_INSTANCE)) {
        const at = doc.owner ? Date.parse(doc.owner.at) : NaN;
        if (Number.isNaN(at) || Date.now() - at > LEASE_FRESH_MS) {
          snap.status = 'failed';
          snap.error = 'the replica that ran this job is gone';
        }
      }
      return snap;
    }
  };
}

module.exports = { createJobRegistry, JOBS_COLLECTION, LEASE_HEARTBEAT_MS, LEASE_FRESH_MS, JOB_DOC_TTL_SECONDS };
