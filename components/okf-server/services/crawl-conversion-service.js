/**
 * crawl-conversion-service — server-side, streaming crawl→OKF conversion jobs.
 *
 * WHY THIS EXISTS (David, 2026-09-01/02)
 * --------------------------------------
 * The original design did the conversion IN THE BROWSER: download the crawled
 * .md, split client-side, POST concept batches. That architecture caps out
 * far below the 10 GB requirement — browser memory, main-thread freezes
 * (the "whole UI locks up" complaint), Kong's 60s route read_timeout killing
 * slow batches (live: a 109 MB wikipedia crawl died after 15 concepts), and
 * the tab having to stay open for the whole run.
 *
 * NOW: the frontend only TRIGGERS the conversion (POST returns 202
 * immediately — no long-running request behind the gateway). This service
 * streams the RAW file from doc-repo (/api/files/:id/download) line-by-line
 * (never fully in RAM → 10 GB works),
 * splits on `## Source:` markers, sanitizes, batches and imports IN-PROCESS
 * (no HTTP hop), and writes live progress onto the repo document
 * (`repo.conversion`), which the frontend polls with short requests.
 *
 * The same crawl file can be converted multiple times — each run gets its
 * own repo (unique-name loop lives in the controller now, server-side) and
 * therefore its own conversion record: full traceability.
 *
 * MEMORY BOUNDS: one PAGE in memory at a time + one ≤4 MiB batch. The
 * 10 GB source never materializes. Mode A (whole crawl = one concept) is
 * inherently RAM- and body-bound: it is guarded to files that fit one
 * request (≈45 MB) with a clear error pointing at mode B.
 */

const readline = require('readline');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isArangoNotFound } = require('./arango-errors');
const runLease = require('../lib/run-lease');
const config = require('../config');
const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { authedAxios } = require('./service-token');
const { ingestRepoConcepts, buildMegaConcept } = require('./ingest-service');
const { withSpan } = require('../shared-lib/tracing');
const { slugify: slugSSOT } = require('./slug');
const { fetchDocMeta, docRepoFileFields } = require('./doc-repo-client');

const COLLECTION = 'okf_repositories';

/**
 * The ARM collection — one doc per stranded conversion, keyed by repo_id.
 *
 * okf-server runs with replicas>=2, so a strand raised by one pod must be
 * closable by another: an in-process flag died with the pod that raised it
 * and the repository then waited for a restart that might never come
 * (issue #2525). The doc is the shared truth; the in-process map in this
 * service is only the fallback for an arm whose database write failed.
 */
const ARM_COLLECTION = 'okf_conversion_arms';

/**
 * DB access — the DEPLOYED shared-lib (root shared/lib, copied to
 * /app/shared-lib by the Dockerfile) exposes getConnection(name), NOT getDb.
 * Resolve PER CALL: the shared-lib health-checks and recreates connections
 * itself, and a long-lived cached handle goes stale when its cleanup routine
 * drops idle connections mid-conversion (live: "No connection found for
 * default" killed a batch after a 21-minute PII-slow flush).
 */
async function getDb() {
  return dbService.getConnection('default');
}
/** DEBUG LOGGING (David, 2026-09-02): OKF_CONVERSION_DEBUG=1 turns on
 * fine-grained per-page/per-flush tracing. Values are embedded IN THE
 * MESSAGE STRING — winston strips structured metadata in this deployment
 * (long-standing gotcha), so msg-only is what actually reaches the logs. */
const DEBUG = process.env.OKF_CONVERSION_DEBUG === '1';
function dlog(msg) {
  if (DEBUG) logger.info(`[conv:debug] ${msg}`);
}
/** Serialized-bytes budget per import flush (mirrors the old client logic). */
const BATCH_BYTES = 4 * 1024 * 1024;
/** Concept count per flush — the import service caps ONE request at 200; the
 * in-process call still funnels through the 200-cap helper, so respect it. */
const BATCH_CONCEPTS = 200;
/** Progress patch cadence while accumulating a page (bytes). */
const PROGRESS_BYTES = 8 * 1024 * 1024;
/** Progress patch cadence during the split loop (pages). */
const PROGRESS_PAGES = 50;
/** Mode A ceiling: the whole file must fit ONE import payload (50mb chain). */
const MODE_A_SOURCE_LIMIT_BYTES = 45 * 1024 * 1024;
/** Per-file source cap (the deployment knob, authoritative here). */
const DEFAULT_MAX_CRAWL_SOURCE_MB = 10240;
/** Max conversions running at once (heavy jobs). */
const MAX_CONCURRENT = Math.max(1, parseInt(process.env.OKF_MAX_CONCURRENT_CONVERSIONS || '2', 10) || 2);

/**
 * TERMINAL conversion states — a conversion in ANY OTHER state is, by definition,
 * stranded after a restart, because the in-process runner that would advance it
 * died with the process.
 *
 * TERMINAL-BASED ON PURPOSE (2026-10-12). This sweep used to enumerate the ACTIVE
 * states — ['queued', 'downloading', 'splitting', 'adding'] — and the DOCUMENT
 * import path writes four more that were never added to it: 'converting',
 * 'cross-linking', 'classifying' and 'linking-topics'
 * (producer-service.js:434,561,572,620,640). An okf-server restart during any of
 * those left the repository non-terminal FOREVER: this sweep is the only thing
 * that resolves an interrupted conversion, and it did not match. The monthly
 * image rebuild guarantees the trigger, so this was a scheduled occurrence, not
 * an edge case.
 *
 * Enumerating ACTIVE states means the list must be edited every time a writer
 * adds one, and NOTHING enforces that — which is exactly how four were missed.
 * Enumerating TERMINAL states means a new intermediate status is swept the day it
 * is written, with no edit here at all.
 *
 * The invariant is enforced from the writers' side by
 * __tests__/conversion-terminal-states.test.js, which reads every writer's source
 * and asserts the two sets stay disjoint and complete.
 */
const TERMINAL_STATES = ['done', 'failed'];

/** repo_id → the in-flight conversion's COMPLETION promise (in-process
 * registry). This is the SHARED registry: the documents importer registers
 * its conversion here too (producer-service re-exports this same Map as
 * `producer.live`), so ONE repo is converted at a time whichever path
 * started it (the two paths write the same repo.conversion record — an
 * ArangoDB UPDATE merges into it, so both paths' fields end up in one slot —
 * so running both on one repo leaves a record describing neither run).
 *
 * The RESERVATION is the guard — it is claimed synchronously, before the
 * awaited stages below, so a second start for the same repo cannot slip
 * through a check-then-set window (issue #1684). */
const live = new Map();
/** Simple FIFO semaphore so heavy conversions don't stampede the DB/LLM. */
const waiting = [];
let running = 0;
let swept = false;
/**
 * The strands THIS process armed — a run whose terminal record could not be
 * written. armKey -> { repo_id, started_at, patch, replace }.
 *
 * The DURABLE copy lives in the database (okf_conversion_arms): an arm raised
 * on one pod must be closable by any other pod's sweep (#2525). This map
 * holds ONLY the arms whose database write failed — the database is usually
 * WHY the close failed, and a persisted arm is already in the durable copy.
 */
const armedStrands = new Map();

/**
 * The identity of an armed strand: the repository AND the run that owns it.
 * The run's token is part of the key because the ownership it protects is
 * the run's, not the repository's: two strands on ONE repository (the zip
 * path takes no reservation, so two runs can share a slot) are two different
 * strands and must not overwrite each other.
 */
function armKey(repoId, startedAt) {
  return `${repoId}:${startedAt}`;
}

/**
 * Claim the shared conversion slot for a repo SYNCHRONOUSLY — the guard's
 * check and its claim are one atomic step (no await between them), so the
 * awaited stages that follow (the queued patch, the source stamping) cannot
 * be slipped through by a second start, which imported the corpus twice
 * (issue #1684). Returns the settle callback the caller hands to
 * releaseConversion when the run ends — or, on a failed start that never
 * began a run, the start's own catch does. Throws 409 CONVERSION_IN_FLIGHT
 * when the repo is already claimed. BOTH converting paths claim through this
 * one implementation — a diverging copy is how the documents path lost its
 * trim gate (#1699) and its guard window (#1684) in the first place.
 */
function reserveConversion(repoId) {
  if (live.has(repoId)) {
    const e = new Error('a conversion is already running for this repository — wait for it to finish');
    e.code = 'CONVERSION_IN_FLIGHT';
    e.status = 409;
    throw e;
  }
  let settle;
  const inFlight = new Promise((resolve) => {
    settle = resolve;
  });
  live.set(repoId, inFlight);
  // #2482 — the lease: the claim is what makes this process the owner of
  // the conversion record, and the lease is how a peer replica learns it.
  stampConversionLease(repoId);
  ensureLeaseHeartbeat();
  return settle;
}

/**
 * Release a claimed conversion slot: the registry's value settles BEFORE the
 * entry goes, so the map and its value never disagree — awaiting
 * live.get(repoId) still waits for the run (the registry's contract).
 */
function releaseConversion(repoId, settle) {
  settle();
  live.delete(repoId);
  // #2482 — the lease ends with the claim: a record nobody converts any
  // more must not stay protected.
  releaseConversionLease(repoId);
  stopLeaseHeartbeatIfIdle();
}

// #2482 — the cross-replica lease on a running conversion (the head-suite
// shape, from the shared vocabulary in lib/run-lease.js).
//
// THE CARRIER: the conversion record lives INSIDE the repo doc
// (`repo.conversion`), and the documents path writes that object
// wholesale — a lease inside it would be dropped by the next write of
// that path. The lease therefore rides the repo doc as a SIBLING of the
// record (`repo.conversion_liveness`), which every writer of the record
// leaves alone.
//
// THE SCOPE: the lease is the CONVERSION SLOT's, not a run's — one field
// on the repo doc, so it carries ONE holder. The slot is single-tenant
// WITHIN a process: the crawl and the documents path take the
// reservation, and the zip path takes none (#2533). ACROSS replicas the
// reservation does not travel — a second claim is not refused, only
// unleased (its stamp is refused while the peer's lease is fresh), and it
// runs unprotected until the peer's run ends (#2605). Either way the lease
// protects the SLOT, so a run that ends must not clear the protection a
// sibling run still needs.
//
// THE RULE: the boot sweep reaps a non-terminal record only when it
// carries no lease or a STALE foreign one. A record whose lease is fresh
// belongs to a live holder and is left alone.
const LEASE_HEARTBEAT_MS = runLease.leaseHeartbeatMs();
const LEASE_FRESH_MS = runLease.leaseFreshMs();
/** The carrier the conversion slot's lease rides on (the vocabulary's
 * name for it — the writer and the reader of the lease cannot drift). */
const CONVERSION_LEASE_FIELD = runLease.LEASE_FIELD.CONVERSION;

/** The repositories this process is converting: the reservation registry
 * (the crawl and documents paths) plus the zip imports (which take no
 * reservation). */
function leasedRepoIds() {
  const ids = new Set(live.keys());
  for (const handle of zipRuns) {
    if (handle && handle.repo_id) ids.add(handle.repo_id);
  }
  return [...ids];
}

/**
 * The lease write chains, ONE PER REPOSITORY (#2633).
 *
 * WHY PER REPOSITORY: the chain was PROCESS-GLOBAL, so one slow or hung
 * write (an Arango write-write conflict, a query running to the client's
 * 60 s request timeout) suspended the renewal of EVERY lease in the pod —
 * not just that repository's. With the shipped defaults (a 10 s beat, a
 * 60 s window) a stall that begins just after a refresh lets the leases
 * expire, and a peer replica reaps live work — the failure the lease
 * exists to prevent.
 *
 * THE ORDERING IS KEPT, PER REPOSITORY: a repository's stamp, release and
 * renewal keep their order (a release that landed BEFORE the stamp would
 * leave a FRESH lease behind on a record nobody converts any more, and a
 * renewal that landed after the release would renew the lease the release
 * had just cleared). Another repository's stuck write no longer holds
 * them.
 */
const leaseWriteChains = new Map();

/**
 * Queue a lease write behind the ones already issued FOR THAT REPOSITORY.
 * @param {string} repoId - the repository the write belongs to
 * @param {Function} write - the write to run (it may reject: the chain
 *   carries on either way)
 * @returns {Promise} resolved when the write settled
 */
function queueLeaseWrite(repoId, write) {
  const previous = leaseWriteChains.get(repoId) || Promise.resolve();
  const next = previous.then(write).catch(() => {});
  leaseWriteChains.set(repoId, next);
  // The entry leaves when the chain settles and nothing queued behind it:
  // a repository nobody converts leaves no chain behind.
  next.then(() => {
    if (leaseWriteChains.get(repoId) === next) leaseWriteChains.delete(repoId);
  });
  return next;
}

/**
 * Stamp (or refresh) the lease of a repository this process is
 * converting. A FOREIGN lease is never overwritten: it belongs to a peer
 * that may hold the same repository (the zip path takes no reservation).
 * Fire-and-forget: a failed stamp costs the peer its protection, and the
 * run repairs itself — the damage is a transient false 'failed' on the
 * card, not a lost run.
 */
function stampConversionLease(repoId) {
  if (!repoId) return;
  queueLeaseWrite(repoId, () =>
    getDb()
      .then((db) =>
        db.query(runLease.leaseClaimAql(COLLECTION, CONVERSION_LEASE_FIELD), {
          repo_id: repoId,
          instance: runLease.LEASE_INSTANCE,
          at: new Date().toISOString(),
          staleBefore: runLease.leaseStaleBefore(LEASE_FRESH_MS)
        })
      )
      .catch((err) => logger.warn('Conversion lease stamp failed (non-fatal)', { repo_id: repoId, error: err.message }))
  );
}

/**
 * Clear the lease of a repository this process just finished converting.
 *
 * The lease is the SLOT's (see the carrier note above), so it may protect
 * a run this process still holds: the zip path takes no reservation and
 * shares the slot with the crawl and the documents path (#2533). Clearing
 * it while a sibling run lives would strip that run's protection, and a
 * peer's sweep could then reap live work — so the lease stays (the
 * heartbeat keeps it fresh) until this process holds no run on that
 * repository any more.
 */
function releaseConversionLease(repoId) {
  if (!repoId) return;
  if (leasedRepoIds().includes(repoId)) return; // a sibling run still holds the slot
  // Queued behind the stamp: the release must not land before it (see the
  // chain's note above).
  queueLeaseWrite(repoId, () =>
    getDb()
      .then((db) =>
        db.query(runLease.leaseDocReleaseAql(COLLECTION, CONVERSION_LEASE_FIELD), {
          repo_id: repoId,
          instance: runLease.LEASE_INSTANCE
        })
      )
      .catch((err) =>
        logger.warn('Conversion lease release failed (non-fatal)', { repo_id: repoId, error: err.message })
      )
  );
}

let leaseTimer = null;

/**
 * The repositories whose renewal is already QUEUED. A second renewal for
 * the same repository would stamp the same lease again: the pending one
 * stamps the CURRENT instant when it lands, so the beat that follows it
 * has nothing to add. Without this, a repository whose write is stuck
 * accumulates one pending renewal per beat — a burst of writes on a
 * repository whose lease has meanwhile expired.
 */
const renewalPending = new Set();

/** Start the lease heartbeat (one per process, while conversions run). */
function ensureLeaseHeartbeat() {
  if (leaseTimer) return;
  leaseTimer = setInterval(() => {
    // ONE renewal per repository, on THAT repository's chain: the renewal
    // is ordered behind its own writes and behind nothing else (#2633).
    for (const repoId of leasedRepoIds()) {
      if (renewalPending.has(repoId)) continue;
      renewalPending.add(repoId);
      queueLeaseWrite(repoId, () =>
        getDb()
          .then((db) =>
            db.query(runLease.leaseRenewAql(COLLECTION, CONVERSION_LEASE_FIELD), {
              repos: [repoId],
              instance: runLease.LEASE_INSTANCE,
              at: new Date().toISOString(),
              staleBefore: runLease.leaseStaleBefore(LEASE_FRESH_MS)
            })
          )
          .catch(() => {})
      ).then(() => renewalPending.delete(repoId));
    }
  }, LEASE_HEARTBEAT_MS);
  leaseTimer.unref();
}

/** Stop the heartbeat when no conversion runs here any more. */
function stopLeaseHeartbeatIfIdle() {
  if (leaseTimer && leasedRepoIds().length === 0) {
    clearInterval(leaseTimer);
    leaseTimer = null;
  }
}

/**
 * The zip imports in flight in THIS process. The zip path takes no
 * conversion reservation (#2523) — the import endpoint gates only on the
 * repository's existence and writability — so the whole-collection sweep's
 * idle gate, which reads the reservation registry, cannot see it. This is
 * the registry it CAN see: without it, a wholesale re-run (#2520's retry of
 * a failed boot sweep) would flip a live import's record to failed mid-run.
 *
 * ONE HANDLE PER IMPORT, and the handle IS the release: the registry holds
 * the handles, so a release removes exactly the import that took it. A
 * repeated release (the record's close AND the caller's catch) is a no-op,
 * and a release without a matching begin cannot steal another import's
 * entry. A counter could not promise either: the clamp at zero DELETES the
 * entry, which under a concurrent import on the same repository (allowed —
 * the zip path takes no reservation) would blind the gate for both.
 */
const zipRuns = new Set();
function beginZipRun(repo_id) {
  // The handle IS the release: a token, unique per import. It carries the
  // repository so the lease heartbeat knows which record this import owns
  // (the zip path takes no reservation).
  const handle = { repo_id: repo_id || null };
  zipRuns.add(handle);
  stampConversionLease(handle.repo_id);
  ensureLeaseHeartbeat();
  return handle;
}
function endZipRun(handle) {
  if (handle) {
    zipRuns.delete(handle);
    releaseConversionLease(handle.repo_id);
    stopLeaseHeartbeatIfIdle();
  }
}

/** Resolve the per-file cap in bytes (OKF_MAX_CRAWL_SOURCE_MB, 10 GB default). */
function maxSourceBytesFromEnv() {
  const parsed = parseInt(process.env.OKF_MAX_CRAWL_SOURCE_MB || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed * 1024 * 1024 : DEFAULT_MAX_CRAWL_SOURCE_MB * 1024 * 1024;
}

/**
 * Close a conversion record ONLY while it is still the run that owns it.
 *
 * The conversion slot is SHARED: the crawl path, the documents path and the
 * zip path all write into it, and the zip path takes no reservation. A blind
 * write destroys whichever writer owns the slot now.
 *
 * The ownership predicate is the run's `started_at` — the token every write of
 * a run carries — so the close lands on THIS run's record and on nothing
 * else: a live conversion in the same slot (a zip import's 'adding', a
 * concurrent start's 'queued') carries another token and survives (#2523).
 *
 * There is deliberately NO terminal exclusion: a boot sweep on ANOTHER
 * replica merges 'failed' into a record this run still owns (its token is
 * untouched — #2482's cross-pod hazard), and the run must be able to record
 * its true outcome over that flip. The token is the only guard; a second
 * close of an already-closed strand rewrites the same outcome.
 *
 * @param {string} repoId
 * @param {string} startedAt the token of the run that owns the record
 * @param {object} patch the record to write
 * @param {boolean} [replace] replace the conversion object instead of merging into it
 * @returns {Promise<boolean>} true when the record was written
 */
async function closeConversionOwned(repoId, startedAt, patch, replace = false) {
  const db = await getDb();
  const cursor = await db.query(
    `LET doc = DOCUMENT(${COLLECTION}, @repo_id)
     FILTER doc != null
     FILTER doc.conversion != null && doc.conversion.started_at == @startedAt
     UPDATE doc WITH { conversion: @patch, updated_at: @now } IN ${COLLECTION}
     OPTIONS { mergeObjects: @mergeObjects }
     RETURN 1`,
    {
      repo_id: repoId,
      startedAt,
      patch,
      now: new Date().toISOString(),
      mergeObjects: !replace
    }
  );
  const rows = await cursor.all();
  return !!(rows && rows.length);
}

/**
 * The DURABLE terminal close — ONE attempt, ONE retry, and, when the write
 * fails twice, the strand is ARMED so that a sweep closes it.
 *
 * A keep-soft write is what leaves a repository stranded: the run is over,
 * the record still reads 'running', and nothing else would ever close it
 * (issue #2524). The arm carries the record to write, so the strand closes
 * with the truth (the run's own failure) instead of a generic message.
 *
 * @param {string} repoId
 * @param {string} startedAt the token of the run that owns the record
 * @param {object} patch the record to write
 * @param {object} [opts]
 * @param {boolean} [opts.replace] replace the conversion object instead of merging into it
 * @returns {Promise<{written: boolean, armed: boolean}>} `written` — the
 *   record was written; `armed` — the write failed twice and the strand was
 *   armed (the caller's log must not read "not this run's" for an outage).
 */
async function closeConversionDurably(repoId, startedAt, patch, { replace = false } = {}) {
  try {
    return { written: await closeConversionOwned(repoId, startedAt, patch, replace), armed: false };
  } catch (err) {
    logger.warn('Conversion close failed once — retrying', { repo_id: repoId, error: err.message });
    try {
      return { written: await closeConversionOwned(repoId, startedAt, patch, replace), armed: false };
    } catch (retryErr) {
      logger.error('Conversion close failed twice — the strand is armed for a sweep to close', {
        repo_id: repoId,
        first_error: err.message,
        retry_error: retryErr.message
      });
      await armInterruptedSweep(repoId, startedAt, patch, replace);
      return { written: false, armed: true };
    }
  }
}

/**
 * Arm a strand: the run's terminal record could not be written, so a sweep
 * must close it.
 *
 * The arm is persisted in the DATABASE — one doc per repository — because
 * okf-server runs with replicas>=2 and an in-process arm died with the pod
 * that raised it: the strand then survived until a restart that might never
 * come (#2525). The database copy is what makes ANY replica's next sweep
 * close it; the in-process map is the fallback for an arm whose database
 * write failed.
 *
 * @param {string} repoId
 * @param {string} startedAt the token of the run that owns the record
 * @param {object} patch the record to write when the strand is closed
 * @param {boolean} [replace] replace the conversion object instead of merging into it
 */
async function armInterruptedSweep(repoId, startedAt, patch, replace = false) {
  const arm = { repo_id: repoId, started_at: startedAt, patch, replace: !!replace };
  const key = armKey(repoId, startedAt);
  const persisted = await persistArm(key, arm);
  // Only an arm the DATABASE refused stays in this process: a persisted arm
  // is already in the durable copy every replica's sweep reads.
  if (!persisted) armedStrands.set(key, arm);
}

/** Write the arm's database copy. Best-effort: the in-process map holds the
 * strand when the database is unreachable. */
async function persistArm(key, arm) {
  const save = async () => {
    const db = await getDb();
    await db.collection(ARM_COLLECTION).save(
      {
        _key: key,
        repo_id: arm.repo_id,
        started_at: arm.started_at,
        patch: arm.patch,
        replace: arm.replace,
        at: new Date().toISOString()
      },
      { overwriteMode: 'update' }
    );
  };
  try {
    await save();
    return true;
  } catch (err) {
    // One retry for a transient write failure (the schema itself is demanded
    // at boot - a missing collection never reaches here).
    try {
      await save();
      return true;
    } catch (retryErr) {
      logger.warn('Conversion arm could not be persisted — this process holds the strand', {
        repo_id: arm.repo_id,
        error: retryErr.message,
        first_error: err.message
      });
      return false;
    }
  }
}

/** The armed strands of EVERY replica — the database is the shared truth. */
async function readArms() {
  const read = async () => {
    const db = await getDb();
    const cursor = await db.query('FOR a IN @@arms RETURN a', { '@arms': ARM_COLLECTION });
    return cursor.all();
  };
  try {
    const rows = await read();
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    try {
      const rows = await read();
      return Array.isArray(rows) ? rows : [];
    } catch (retryErr) {
      logger.warn('Conversion arms could not be read (non-fatal)', {
        error: retryErr.message,
        first_error: err.message
      });
      return [];
    }
  }
}

/** Drop a consumed arm. A missing arm is not an error (another replica may
 * have consumed it first). */
async function removeArm(key) {
  try {
    const db = await getDb();
    await db.collection(ARM_COLLECTION).remove(key);
  } catch (err) {
    if (!isArangoNotFound(err)) {
      logger.warn('Conversion arm could not be removed (non-fatal)', { arm_key: key, error: err.message });
    }
  }
}

/**
 * Close ONE armed strand and consume its arm.
 *
 * The close is OWNERSHIP-scoped: it lands only on the record that still
 * carries the armed run's token, so a live conversion in the same slot (a
 * zip import's 'adding', a concurrent start's 'queued') survives (#2523).
 */
async function closeOneArm(key, arm) {
  try {
    await closeConversionOwned(arm.repo_id, arm.started_at, arm.patch, arm.replace === true);
  } catch (err) {
    // The database is still down: the strand stays armed and the next
    // sweep retries it.
    logger.warn('Armed conversion close failed (non-fatal) — the strand stays armed', {
      repo_id: arm.repo_id,
      error: err.message
    });
    return;
  }
  // Closed — or the record is no longer this run's, so there was nothing
  // to close. Either way the arm has done its job.
  armedStrands.delete(key);
  await removeArm(key);
}

/**
 * Close the strands the conversion paths armed — a run whose terminal record
 * could not be written.
 *
 * The arms are read from the DATABASE, so a strand armed by ANY replica is
 * closed here (#2525). The close is OWNERSHIP-scoped: it lands only on the
 * record that still carries the armed run's token, so a live conversion in
 * the same slot (a zip import's 'adding', a concurrent start's 'queued')
 * survives (#2523).
 */
async function closeArmedStrands() {
  // This process's UNPERSISTED arms first, persisted again: a strand armed
  // while the database was down becomes visible to the other replicas. An
  // arm that persists now leaves this map — the durable copy carries it.
  for (const [key, arm] of armedStrands) {
    const persisted = await persistArm(key, arm);
    if (persisted) armedStrands.delete(key);
  }
  const arms = new Map(armedStrands);
  for (const arm of await readArms()) {
    if (arm && arm.repo_id && arm._key) arms.set(arm._key, arm);
  }
  // The strands are independent: each close lands on its own run's record.
  await Promise.all([...arms].map(([key, arm]) => closeOneArm(key, arm)));
}

/**
 * The ONE log line for a terminal close that landed on a record this run no
 * longer owns — the slot moved on (the zip path takes no reservation, so a
 * converting run can take it: #2533). The outcome is then in the log, not
 * on the repository card. Every converting path logs the same signal.
 *
 * @param {string} repoId
 * @param {string} path the converting path ('Crawl', 'Documents', 'Zip')
 * @param {string} outcome what the log carries ('the run's outcome', 'the failure', ...)
 */
function warnForeignClose(repoId, path, outcome) {
  logger.warn(
    `${path} conversion record is no longer this run's — ${outcome} is in this log, not on the repository card`,
    { repo_id: repoId }
  );
}

/**
 * Sweep the stranded conversions: the ones a run ARMED (its terminal record
 * could not be written) and the ones a restart INTERRUPTED (a whole-
 * collection sweep, at boot).
 *
 * The armed strands are closed first: they carry the run's own failure, so
 * they close with the truth — the whole-collection form below would close
 * them with the generic "interrupted" message instead.
 *
 * The whole-collection form is safe only while NO conversion runs in this
 * process: every non-terminal record then has no live worker here. A
 * mid-process re-run over every repository could flip a concurrent
 * conversion's live record to failed — the boot-time argument does not hold
 * later. It is also ONE-SHOT: a sweep that FAILED must not consume the
 * latch, or the stranded repositories wait for the next restart (#2520).
 *
 * The record the whole-collection form writes is the ONE failed-record
 * vocabulary (failedConversionRecord): status, stage, error, code and
 * `summary: null` — a failed record carries no result, so the previous
 * run's counts must not survive beside the failure. The sweep is ONE AQL
 * statement, so it carries that vocabulary as a BOUND payload (@failure —
 * `interruptedRecord`) instead of spelling the fields out in the statement.
 */
async function sweepInterruptedOnce() {
  await closeArmedStrands();
  if (swept) return;
  // A whole-collection re-run is unsafe while a conversion runs HERE — the
  // reservation registry sees the crawl and documents paths, zipRuns sees
  // the zip path (it takes no reservation). ANOTHER replica's live run is
  // safe too: #2482's lease on the conversion slot rides the repo doc
  // beside the record, and the statement below skips every record whose
  // lease is FRESH (a live holder) — the ISO stamps compare
  // lexicographically, so no date function is needed.
  if (live.size > 0 || zipRuns.size > 0) return;
  swept = true;
  try {
    await sweepStrands();
  } catch (err) {
    // The latch must NOT be consumed by a sweep that did not run: the strands
    // are still there, and the NEXT start retries it (#2520). Before this, a
    // failed boot sweep consumed the one-shot latch and the stranded
    // repositories stayed stranded until the next restart.
    swept = false;
    logger.warn('Conversion sweep failed (non-fatal) — the next start retries it', { error: err.message });
  } finally {
    // The RE-SWEEP is armed whatever the boot sweep did. It is the only
    // mechanism that closes a strand whose holder died LATER, and a boot
    // sweep that failed (the database was down when this pod started) must
    // not leave the pod without it: a quiet pod starts no conversion, so
    // the 'next start retries it' path would never come.
    scheduleStrandResweep();
  }
}

/**
 * The INTERRUPTED-record vocabulary — the record a stranded conversion is
 * closed with. ONE vocabulary, TWO writers: the sweep (the whole
 * collection) and the read-path self-heal (the record a read found). They
 * say the same thing about the same event, so they say it in ONE place.
 *
 * The record is the file's OWN failed-record vocabulary (failedConversionRecord)
 * with the interruption as its cause: the same fields, so a failure the
 * sweep writes and a failure the heal writes are one shape — a field
 * added to the vocabulary reaches both.
 *
 * @returns {object} the failure record
 */
function interruptedRecord() {
  return failedConversionRecord(
    new Error('interrupted — the holder stopped renewing its lease (a restart or a crash) — start the conversion again')
  );
}

/**
 * The STRANDED-close statement — the AQL that closes a conversion record
 * whose holder is gone. ONE statement, TWO lease rules: the sweep reaps
 * on the broader rule (a lease NOBODY holds) and the read-path self-heal
 * on its own (a lease that names a holder and an instant, aged). The
 * records they may touch and the payload they write are the same, so they
 * are stated ONCE and only the lease rule differs.
 *
 * @param {string[]} leaseClauses - the FILTER lines that state the lease
 *   rule (the sweep's own, or the read path's)
 * @returns {string} the AQL
 */
function closeStrandedAql(leaseClauses) {
  return `
      FOR r IN ${COLLECTION}
        FILTER r.conversion != null
          && r.conversion.status != null
          && r.conversion.status NOT IN @terminal
        ${leaseClauses.join('\n        ')}
        UPDATE r WITH { conversion: MERGE(r.conversion, @failure) } IN ${COLLECTION}
    `;
}

/**
 * The strands sweep itself: every non-terminal record whose lease is NOT
 * fresh. It is safe at any time — a live peer's record carries a fresh
 * lease and is skipped, and so does this process's own run.
 */
async function sweepStrands() {
  const db = await getDb();
  await db.query(closeStrandedAql([`FILTER ${runLease.leaseReapPredicate('r', CONVERSION_LEASE_FIELD)}`]), {
    terminal: TERMINAL_STATES,
    staleBefore: runLease.leaseStaleBefore(LEASE_FRESH_MS),
    failure: interruptedRecord()
  });
}

/**
 * When the last read-path heal pass ran (0 = never). The heal is a
 * write over the whole collection, so it is bounded to one pass per
 * freshness window per process.
 */
let lastHealAt = 0;

/**
 * The READ-PATH self-heal (#2554) — close the conversion records whose
 * holder stopped renewing its lease.
 *
 * WHY IT EXISTS: a pod that dies mid-run leaves a conversion record
 * non-terminal. The sweep closes it — but on its own tick, and only while
 * this process holds no conversion at all — so the Studio's Building card
 * can sit on a conversion that no worker owns for a whole freshness window,
 * and on a busy pod for as long as that conversion runs.
 *
 * IT IS SELF-SUFFICIENT (#2554's second review): it does NOT read the
 * documents the caller's read returned. The route that carries the
 * dashboard's poll answers 304 BEFORE the body is produced (the
 * catalogue's marker is the validator), and a stranded record changes
 * nothing — so the marker stays fresh, the poll answers 304, and a heal
 * that rode the body would never run on the poll that matters.
 *
 * IT IS BOUNDED: the close is a WRITE over the whole collection, so a
 * pass that SUCCEEDS runs at most once per freshness window per process.
 * A read that lands inside the window leaves the strand where it is and a
 * later read (or the sweep) closes it — the strand is at least a freshness
 * window old already, so the card flips within one more window. A pass
 * that FAILS releases the window, so an unhealthy database is retried on
 * the next read rather than being waited out.
 *
 * THE RULE (the read path's own rule — it differs from the sweep's by the
 * absent-lease case):
 *   - the record is NOT terminal (a terminal record is a finished run);
 *   - this process does NOT hold the repository — the sweep's own gate,
 *     per record: a live run here is never reaped;
 *   - the lease names a holder that STOPPED RENEWING it: the lease is
 *     present and older than the freshness window;
 *   - the lease's LAST RENEWAL is not older than the record's own run
 *     start: the lease's instant is not older than the record's
 *     `started_at`. A lease frozen BEFORE that belongs to an EARLIER
 *     period of the slot — the run that owns the record took the record
 *     after it, so the lease it would be judged by is not its own — and
 *     closing it would kill a run the lease says nothing about. Such a
 *     record is left to the sweep, whose rule is broader.
 *
 * WHAT THE LAST CLAUSE DOES NOT PROVE: it does not prove that the lease
 * belongs to the run that owns the record. The lease carries the holder
 * and the instant of its last RENEWAL — not a run token — and the record
 * carries the run's `started_at` but no holder. So a live run that was
 * refused the slot (#2605) can sit under a foreign lease, and the read
 * path cannot tell that lease from the run's own: the residual is filed
 * as #2700. The sweep, which reaps on a broader rule, has the same
 * exposure — the read path is narrower (a present, aged lease only) and
 * rarer (once per window), not a new class of harm.
 *
 * A lease that is FRESH — this process's or a peer's — belongs to a live
 * holder, and the record is left alone. So is a record whose lease is
 * ABSENT: a missing lease does not say the holder died (a peer replica's
 * run can be unleased — the slot's lease was released while the peer's run
 * continued, #2605), and a read that closed such a record would kill a
 * conversion that is really running. The sweep reaps those, as it did
 * before — it runs rarely and only while this process is idle.
 *
 * THE OUTCOME is the sweep's own: the record is merged with the SAME
 * failure vocabulary (`interruptedRecord`), in the SAME shape (one MERGE,
 * one payload) — the two writers write one record.
 */
async function healStrandedConversions() {
  // The window guard: one pass per freshness window per process. The
  // stamp is taken BEFORE the write, so two concurrent reads do not both
  // run the pass; a failed pass releases it, so the next read retries.
  const now = Date.now();
  if (lastHealAt && now - lastHealAt < LEASE_FRESH_MS) return;
  lastHealAt = now;
  try {
    // The connection is taken INSIDE the guard's try: a database that
    // cannot be reached must release the window too, or the heal would
    // stay silent for a whole window over a transient outage.
    const db = await getDb();
    await db.query(
      closeStrandedAql([
        'FILTER r._key NOT IN @held',
        `FILTER ${runLease.leaseStalePredicate('r', CONVERSION_LEASE_FIELD)} && r.${CONVERSION_LEASE_FIELD}.at >= r.conversion.started_at`
      ]),
      {
        terminal: TERMINAL_STATES,
        staleBefore: runLease.leaseStaleBefore(LEASE_FRESH_MS),
        // The repositories THIS process converts: a live run here is never
        // reaped, whatever its lease says (the sweep's own gate).
        held: leasedRepoIds(),
        failure: interruptedRecord()
      }
    );
  } catch (err) {
    // A write that fails leaves the strand where it is: the next read
    // tries again, and the sweep closes it in the meantime.
    lastHealAt = 0;
    logger.warn('Stranded conversion close failed (non-fatal) — the next read retries it', { error: err.message });
  }
}

let resweepTimer = null;

/**
 * The RE-SWEEP: the boot sweep SKIPS a record whose lease is fresh (a peer
 * replica holds it). A holder that dies leaves that record stranded — the
 * conversion path has no poll-side reap, so nothing else would ever close
 * it. The strands are swept AGAIN once the freshness window has passed: a
 * lease that was fresh then is stale now.
 */
function scheduleStrandResweep() {
  if (resweepTimer) return;
  resweepTimer = setTimeout(() => {
    resweepTimer = null;
    // The same idle gate as the boot sweep: a conversion whose lease stamp
    // failed is not protected by a lease. The gate DEFERS the sweep, it
    // never consumes it: a busy process would otherwise lose the re-sweep
    // for good and the strands it skipped would never close.
    if (live.size > 0 || zipRuns.size > 0) {
      scheduleStrandResweep();
      return;
    }
    closeArmedStrands()
      .then(() => sweepStrands())
      .then(() => scheduleStrandResweep())
      .catch((err) => {
        logger.warn('Conversion strand re-sweep failed (non-fatal)', { error: err.message });
        scheduleStrandResweep();
      });
  }, LEASE_FRESH_MS);
  resweepTimer.unref();
}

/**
 * Patch `conversion` fields on the repo doc. Keep-soft: progress writes are
 * best-effort — a failed progress patch must never kill the conversion.
 */
async function patchConversion(repoId, patch) {
  try {
    const db = await getDb();
    await db.query(
      `
      LET doc = DOCUMENT(${COLLECTION}, @repo_id)
      FILTER doc != null
      UPDATE doc WITH { conversion: MERGE(IS_NULL(doc.conversion) ? {} : doc.conversion, @patch) } IN ${COLLECTION}
    `,
      { repo_id: repoId, patch: { ...patch, updated_at: new Date().toISOString() } }
    );
  } catch (err) {
    logger.warn('Conversion progress patch failed (non-fatal)', { repo_id: repoId, error: err.message });
  }
}

/**
 * Baseline F-1 (security review, 2026-11-15): the crawl-seed url is
 * CALLER-SUPPLIED and the editor renders `source_document.url` as a raw
 * `:href` anchor — a `javascript:` (or any non-http) scheme stamped here
 * would be a stored-XSS payload against every steward who opens the repo.
 * Only a lowercase http(s) URL may ever be stamped; anything else is
 * stripped to null so the stored value cannot carry an executable scheme.
 * CASE-SENSITIVE on purpose: the frontend's isExternalUrl render gate is
 * case-sensitive too (startsWith 'http://'/'https://'), and two gates that
 * disagreed on case would let the stamp admit what the render then demotes
 * to plain text — one allow-list, one casing.
 */
function safeSourceUrl(url) {
  const s = typeof url === 'string' ? url.trim() : '';
  return /^https?:\/\//.test(s) ? s : null;
}

/**
 * SOURCE PROVENANCE (David, 2026-09-02): a repo created from a doc-repo
 * document must SHOW that document in the editor — stamp its details on the
 * repo doc at conversion start (fail-soft: a lookup failure leaves the id
 * only, never blocks the conversion). The editor renders
 * `repo.source_document` as the "Source document" panel.
 */
async function stampSourceDocument(repoId, { file_id, url, crawl_job_id }) {
  try {
    // Shared doc-repo metadata fetch + envelope unwrap ({file} | {data: {file}}
    // | {data}) — the previous two-shape unwrap silently degraded {data:
    // {file}} to id-only stamping (issue #1686: one fetch, one unwrap, shared
    // with the importer and the SOURCES-BUSY gate).
    const f = await fetchDocMeta(file_id);
    // One SHARED coercion for both consumers below (#1743): the stamp's
    // fields AND the size this returns (the cap/mode-A guard + progress
    // total for the run — job.source_size) must agree with the importer's.
    const fields = docRepoFileFields(f);
    const db = await getDb();
    // The metadata size doubles as the cap/mode-A guard + progress total
    // (/download streams chunked with no content-length).
    await db.query(
      `LET doc = DOCUMENT(${COLLECTION}, @repo_id)
       FILTER doc != null
       UPDATE doc WITH {
         source_document: {
           kind: 'crawl',
           file_id: @file_id,
           file_name: @file_name,
           size_bytes: @size_bytes,
           file_type: @file_type,
           uploaded_date: @uploaded_date,
           url: @url,
           crawl_job_id: @crawl_job_id,
           generated_at: @generated_at
         },
         updated_at: @generated_at
       } IN ${COLLECTION}`,
      {
        repo_id: repoId,
        file_id,
        ...fields,
        url: safeSourceUrl(url),
        crawl_job_id: crawl_job_id || null,
        generated_at: new Date().toISOString()
      }
    );
    return { file_name: fields.file_name, size_bytes: fields.size_bytes };
  } catch (err) {
    logger.warn('Source-document stamp failed (non-fatal)', { repo_id: repoId, file_id, error: err.message });
    return null;
  }
}

/** FIFO semaphore slot acquisition. */
function acquireSlot() {
  return new Promise((resolve) => {
    if (running < MAX_CONCURRENT) {
      running += 1;
      resolve();
    } else {
      waiting.push(resolve);
    }
  });
}

function releaseSlot() {
  running -= 1;
  const next = waiting.shift();
  if (next) {
    running += 1;
    next();
  }
}

/**
 * Port of the frontend sanitizer (crawlerToOkfService.sanitizeConceptBody):
 * external images → plain links (the editor CSP is img-src 'self' data:),
 * multi-line "card" links unwrapped. Runs server-side now so the 10 GB
 * source never touches a browser.
 */
function sanitizeCrawlBody(body) {
  if (!body) return body;
  let out = String(body);
  // Alt text may contain ESCAPED brackets (wiki: "Naturalis \[2013\]") — a
  // plain [^\]]* class stops at the escaped bracket and silently leaves the
  // image as raw markdown (live: 7 pages in an 840-page crawl). Escaped
  // pairs are consumed atomically; emitted link text is unescaped.
  out = out.replace(/!\[((?:[^\\\]]|\\.)*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, alt, url) => {
    const text = (alt || '').replace(/\\(.)/g, '$1').trim() || 'image';
    return `[${text}](${url})`;
  });
  out = out.replace(/\[\s*\n+((?:[^\\\]]|\\.)*)\s*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, innerRaw, url) => {
    const inner = innerRaw.replace(/\\(.)/g, '$1');
    const lines = inner
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) return `[link](${url})`;
    const head = lines[0].replace(/^#+\s*/, '');
    const rest = lines.slice(1);
    const linkLine = `[${head}](${url})`;
    return rest.length > 0 ? `${linkLine}\n\n${rest.join('\n\n')}` : head ? linkLine : `[link](${url})`;
  });
  return out;
}

/** Open a streaming read of the crawled markdown from doc-repo. */
async function openSourceStream(fileId) {
  // /download streams the RAW file (express sendFile). /view would return a
  // JSON envelope with the file base64-encoded — markers would never match.
  const res = await authedAxios.get(`${config.documentRepository.url}/api/files/${fileId}/download`, {
    responseType: 'stream',
    // Idle-timeout only: a 10 GB download is legitimately slow, but a
    // stalled stream must fail. axios applies `timeout` between bytes.
    timeout: 120000,
    maxContentLength: Infinity,
    maxBodyLength: Infinity
  });
  return res;
}

/**
 * Stream-split the temp file into crawled pages, invoking onPage({url, body})
 * for every non-empty page. The SINGLE shared split implementation — the
 * cross-link map pass and the rewrite+import pass see IDENTICAL pages
 * (David: "we cannot afford any problems with splitting").
 */
async function iteratePages(tmpPath, onPage) {
  const rl = readline.createInterface({ input: fs.createReadStream(tmpPath), crlfDelay: Infinity });
  let current = null; // { url, lines: [] }
  const closePage = async () => {
    if (!current) return;
    const pageUrl = current.url || '';
    let body = current.lines.join('\n');
    current = null;
    body = body.replace(/^---\s*\n/, '');
    body = body
      .split('\n')
      .filter((line) => line.trim() !== '---')
      .join('\n')
      .trim();
    if (!body) return;
    await onPage({ url: pageUrl, body });
  };
  for await (const line of rl) {
    const marker = line.match(/^## Source:\s*(.*?)\s*$/);
    if (marker) {
      await closePage();
      current = { url: marker[1].trim(), lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  await closePage();
}

/**
 * Normalize a crawl URL to the cross-link map key (scheme/www/fragment/
 * trailing-slash insensitive) so links like
 * https://www.x.example/p/#sec still resolve to the crawled page.
 */
function crawlUrlKey(u) {
  try {
    const x = new URL(u);
    return (x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/+$/, '')).toLowerCase();
  } catch {
    return String(u).trim().toLowerCase();
  }
}

/**
 * Rewrite markdown links pointing at OTHER crawled pages into
 * concept-relative links (./path.md). Out-of-crawl links stay absolute —
 * and are NOT link material (David's rule 3: true externals stay plain
 * markdown, no link entries). When `collected` is passed, every RESOLVED
 * cross-link is recorded there as { target, label } (anchor text) EXCLUDING
 * self-references — the author-graph source the converter writes into the
 * page's frontmatter links[].
 */
function rewriteCrossLinks(body, pageMap, ownPath, collected) {
  if (!body || !pageMap || pageMap.size === 0) return body;
  // TITLE-ATTR TOLERANCE (live audit 2026-09-08): the crawler's markdown puts
  // a title attribute on every link — `](url "title")` — and the old regex
  // demanded `)` right after the URL, so it resolved ZERO of 91,212 scanned
  // links (6,367 in-crawl targets blocked solely by the title attribute).
  return String(body).replace(/\]\((https?:\/\/[^)\s]+?)(?:\s+"[^"]*")?\)/g, (m, linkUrl) => {
    const target = pageMap.get(crawlUrlKey(String(linkUrl).replace(/\\([()])/g, '$1')));
    if (!target) return m;
    if (collected && target !== ownPath) {
      // The stored label is filled by the parser's body scan (collectLabel
      // walks the markdown tokens — nested images/headings included — so the
      // anchor text is REAL there). The frontmatter links[] entry carries the
      // target; the persist-time dedupe (concept-meta-service) merges the two
      // copies and prefers the labeled one.
      collected.push({ target: './' + target, label: '' });
    }
    return `](./${target})`;
  });
}

/** Dedupe collected links by target (first label wins) — the frontmatter
 * links[] is a CURATED list, not a clickstream. */
function dedupeLinks(collected) {
  const seen = new Set();
  const out = [];
  for (const l of collected || []) {
    if (seen.has(l.target)) continue;
    seen.add(l.target);
    out.push(l);
  }
  return out;
}

/**
 * DOWNLOAD phase: stream doc-repo's raw response to a local temp file.
 * Enforces the per-file cap MID-STREAM (metadata sizes can lie). Resolves
 * with the byte count downloaded. The caller owns unlinking the file.
 */
async function downloadToTempFile(repoId, res, cap, onBytes) {
  // UNIQUE temp name (live-caught 2026-09-09): a repo_id-keyed path collided
  // ACROSS parallel jest workers sharing os.tmpdir() — one file's awaited
  // unlink deleted another file's in-flight download (ENOENT mid-read). pid +
  // timestamp makes every conversion's temp file its own.
  const tmpPath = path.join(os.tmpdir(), `okf-conv-${repoId}-${process.pid}-${Date.now()}.md`);
  const out = fs.createWriteStream(tmpPath);
  let bytes = 0;
  await new Promise((resolve, reject) => {
    res.data.on('data', (chunk) => {
      bytes += chunk.length;
      out.write(chunk);
      if (bytes > cap) {
        out.destroy();
        res.data.destroy(new Error('exceeded the per-file source cap'));
        return;
      }
      if (typeof onBytes === 'function') onBytes(bytes);
    });
    res.data.on('end', () => out.end());
    res.data.on('error', (e) => {
      out.destroy();
      reject(e);
    });
    out.on('error', reject);
    out.on('finish', resolve);
  });
  return { tmpPath, bytes };
}

/** Slug a URL/path to a concept path (the #1190 SSOT's base grammar). */
function conceptPathForUrl(url, fallbackIndex) {
  if (!url) return `crawl-page-${fallbackIndex}.md`;
  try {
    const u = new URL(url);
    const slug = slugSSOT(`${u.hostname}${u.pathname}`);
    return (slug || `crawl-page-${fallbackIndex}`) + '.md';
  } catch {
    return `crawl-page-${fallbackIndex}.md`;
  }
}

/** Clean a derived title: UNWRAP links (keep the anchor text — a heading
 * like '## [Russo-Ukrainian War](…) — overview' keeps its name; the URL is
 * metadata, not a name), unslugify, strip markdown tokens, collapse
 * whitespace, cap length. Titles feed the file list, search and dedup —
 * they must be human names, never raw markdown (David, 2026-09-06). */
function cleanTitle(raw) {
  return String(raw || '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // [text](url) -> text (the URL is never a name)
    .replace(/%20/g, ' ')
    .replace(/_/g, ' ')
    .replace(/[#`*>~[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

/** (1) The source URL's last path segment, unslugified: '100_metres_hurdles'
 * -> '100 metres hurdles'. Empty for root/query-only URLs. */
function deriveTitleFromUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    const seg = u.pathname.split('/').filter(Boolean).pop() || '';
    if (!seg || /^index\.(html?|php)$/i.test(seg)) return '';
    return cleanTitle(decodeURIComponent(seg).replace(/\.(html?|php|aspx?)$/i, ''));
  } catch {
    return '';
  }
}

/** (2) The page's first H1/heading. */
function deriveTitleFromBody(body) {
  const m = body.match(/^#{1,2}\s+(.+)$/m);
  return m ? cleanTitle(m[1]) : '';
}

/**
 * Run the conversion for one repo. Resolves when the job reaches a terminal
 * state; progress is visible on the repo doc the whole time.
 */
async function runConversion(job) {
  const { repo_id, file_id, url, split_mode, requested_name, classification, actor } = job;
  dlog(`job start repo=${repo_id} file=${file_id} url=${url || '-'} mode=${split_mode} name=${requested_name || '-'}`);
  const startedAt = job.started_at || new Date().toISOString();
  // Every write of this run carries the run's token: the record's started_at
  // names the run that owns the slot, and the LAST writer owns it. A patch
  // without the token would leave the slot owned by whichever writer (a zip
  // import takes it with its own) overwrote it last — and this run's
  // ownership-scoped close would then match nothing, with the run's final
  // patch able to flip a closed record back to in-flight (the strand the
  // token exists to prevent).
  const patch = (fields) => patchConversion(repo_id, { ...fields, started_at: startedAt });
  await patch({
    status: 'downloading',
    stage: 'downloading',
    requested_name,
    bytes_done: 0,
    bytes_total: null,
    pages_done: 0,
    batches_done: 0,
    // The record is SHARED with the zip import, which carries
    // `concepts_total` for as long as the MERGE keeps it — a repo that was
    // zip-imported once would otherwise keep that marker through every later
    // crawl, and the mint's zip-import-in-flight check (version-service)
    // would misread this crawl as one (#1709 review round 2). Nulling it
    // here hands the record over to the crawl cleanly.
    concepts_total: null,
    error: null,
    finished_at: null
  });

  let bytesTotal = null;
  let bytesDone = 0;
  let pagesDone = 0;
  let batchesDone = 0;
  let nextProgressBytes = PROGRESS_BYTES;
  let nextProgressPages = PROGRESS_PAGES;
  let tmpPath = null;
  const pagePaths = [];
  // B1 (audit 2026-09-29): the wizard's per-source merge accounting needs
  // WHAT THE INGEST DID (created vs slug-updated), not just a page count.
  // ingestRepoConcepts already computes it per flush — accumulate it here and
  // write it on the terminal record. The index concept is deliberately NOT
  // folded in: it is a meta row, not a produced topic (the frontend counts
  // exclude it too).
  const ingestSummary = { created: 0, updated: 0, skipped_dedup: 0 };

  // (b) REPO-GONE GUARD (David, 2026-09-04): if the repository is deleted
  // mid-conversion (or was never committed), the run must self-terminate to
  // 'failed' with the reason — never linger as an active conversion patching
  // a nonexistent doc (patchConversion silently no-ops). Checked per flush:
  // the cheapest reliable point (Document read per batch, not per page).
  const assertRepoAlive = async () => {
    const db = await getDb();
    let repo = null;
    try {
      repo = await db.collection(COLLECTION).document(repo_id);
    } catch (err) {
      if (!isArangoNotFound(err)) throw err;
    }
    if (!repo || repo.deleted_at) {
      const e = new Error('repository ' + repo_id + ' was deleted mid-conversion — terminating the import');
      e.code = 'REPO_GONE';
      throw e;
    }
  };

  const flushBatch = async (concepts) => {
    if (concepts.length === 0) return;
    await assertRepoAlive();
    const t0 = Date.now();
    dlog(
      `flush repo=${repo_id} batch=${batchesDone + 1} concepts=${concepts.length} bytes≈${pendingApprox(concepts)} started=${t0 % 100000}`
    );
    // skipCuration: the curation PASS runs once at conversion end (below) —
    // per-flush it would re-run over the ever-growing row set (O(n²) LLM
    // calls). The classification still rides for per-page TYPE inference in
    // the import pipeline (_importOneConcept → classifyConcept).
    await ingestRepoConcepts(repo_id, { concepts, classification, skipCuration: true }, actor) // IMPORT (not RAG)
      .then((s) => {
        if (s) {
          ingestSummary.created += s.created || 0;
          ingestSummary.updated += s.updated || 0;
          ingestSummary.skipped_dedup += s.skipped_dedup || 0;
        }
        return s;
      });
    batchesDone += 1;
    dlog(`flush done repo=${repo_id} batch=${batchesDone} concepts=${concepts.length} ms=${Date.now() - t0}`);
    await patch({
      status: 'adding',
      stage: 'adding',
      bytes_done: bytesDone,
      pages_done: pagesDone,
      batches_done: batchesDone
    });
  };

  // Rough serialized size for the debug line (no stringify of big bodies).
  function pendingApprox(list) {
    return list.reduce((n, c) => n + (c.body ? c.body.length : 0), 0);
  }

  try {
    // Size authority, in order: doc-repo metadata (fetched at start), then
    // the response content-length. /download often streams chunked with no
    // content-length — without the metadata size, the cap + mode-A guard
    // and the progress bar would silently never fire.
    const metaSize = Number(job.source_size);
    const res = await openSourceStream(file_id);
    dlog(
      `stream open file=${file_id} status=${res.status} len=${res.headers && res.headers['content-length']} metaSize=${Number.isFinite(metaSize) ? metaSize : '-'}`
    );
    const lenHeader = parseInt(
      res.headers && (res.headers['content-length'] || res.headers['x-original-content-length']),
      10
    );
    if (Number.isFinite(metaSize) && metaSize > 0) bytesTotal = metaSize;
    else if (Number.isFinite(lenHeader) && lenHeader > 0) bytesTotal = lenHeader;
    const sourceBytes = bytesTotal;

    // Per-file cap + mode A body limit — fail BEFORE any ingest work.
    const cap = maxSourceBytesFromEnv();
    if (Number.isFinite(sourceBytes) && sourceBytes > cap) {
      const e = new Error(
        `The crawled file is too large to convert (${fmtBytes(sourceBytes)} > limit ${fmtBytes(cap)}). Raise OKF_MAX_CRAWL_SOURCE_MB to allow it.`
      );
      e.code = 'CRAWL_SOURCE_TOO_LARGE';
      throw e;
    }
    if (split_mode === 'A' && Number.isFinite(sourceBytes) && sourceBytes > MODE_A_SOURCE_LIMIT_BYTES) {
      const e = new Error(
        `Whole-crawl mode needs the file to fit a single ingest payload (limit ${fmtBytes(MODE_A_SOURCE_LIMIT_BYTES)}); this file is ${fmtBytes(sourceBytes)}. Use "One concept per page" — it scales to the deployment cap.`
      );
      e.code = 'MODE_A_TOO_LARGE';
      throw e;
    }

    // DOWNLOAD phase — stream to a temp file first. The in-process ingest of
    // a batch can take minutes (PII/LLM retries); doing it while the source
    // socket idles gets the stream ABORTED upstream (live: attempt 3 died
    // with 'aborted' at 4.6 MB). A local temp file decouples them completely.
    const effectiveCap = split_mode === 'A' ? Math.min(cap, MODE_A_SOURCE_LIMIT_BYTES) : cap;
    const dl = await downloadToTempFile(repo_id, res, effectiveCap, (b) => {
      if (b >= nextProgressBytes) {
        nextProgressBytes += PROGRESS_BYTES;
        patch({
          status: 'downloading',
          bytes_done: b,
          bytes_total: bytesTotal,
          pages_done: 0,
          batches_done: 0
        });
      }
    });
    tmpPath = dl.tmpPath;
    bytesDone = dl.bytes;
    bytesTotal = bytesTotal || bytesDone; // no length source → real download size

    // SPLIT + ADD phases read from the local temp file — no upstream socket.
    if (split_mode === 'A') {
      await patch({ status: 'splitting', bytes_done: bytesDone, bytes_total: bytesTotal });
      const raw = (await fs.promises.readFile(tmpPath)).toString('utf8');
      const mega = buildMegaConcept(raw, file_id);
      if (mega.length > 0) {
        // Mode B pushes {path, title}; keep the same shape so the index
        // block below can render entries for both modes.
        pagePaths.push({ path: mega[0].path, title: mega[0].frontmatter && mega[0].frontmatter.title });
        await flushBatch(mega);
      }
      pagesDone = mega.length;
    } else {
      // CROSS-LINKING (David, 2026-09-02): "topics must be cross-linked where
      // appropriate across files". The OKF graph derives direct page-to-page
      // edges from concept-relative markdown links, so we rewrite links that
      // point at OTHER crawled pages from absolute URLs to ./path.md. A page
      // may link forward, so the map must be complete BEFORE any rewrite:
      // PASS 1 splits and collects the map (bodies discarded), PASS 2 splits
      // identically, rewrites links and ingests. ONE shared iterator keeps
      // the two passes bit-identical — no split divergence, ever.
      await patch({ status: 'splitting', bytes_done: bytesDone, bytes_total: bytesTotal });

      const pageMap = new Map(); // normalized crawl url -> concept path
      let mapIndex = 0;
      await iteratePages(tmpPath, ({ url }) => {
        mapIndex += 1;
        if (url) pageMap.set(crawlUrlKey(url), conceptPathForUrl(url, mapIndex));
      });

      let pending = []; // concepts awaiting a batch flush
      let pendingBytes = 0;
      let addIndex = 0;
      await iteratePages(tmpPath, async ({ url, body }) => {
        addIndex += 1;
        pagesDone += 1;
        const conceptPath = conceptPathForUrl(url, addIndex);
        // AUTHOR LINKS (David's link-resolution spec, 2026-09-05): resolved
        // in-crawl hyperlinks become the page's frontmatter links[] — the
        // author graph the editor graph + serving graph both build on.
        // Self-references and externals never enter the list.
        const resolvedLinks = [];
        const rewritten = rewriteCrossLinks(body, pageMap, conceptPath, resolvedLinks);
        // TITLE PRIORITY (David, 2026-09-06): URL name -> first heading ->
        // concept path. Never raw link text or arbitrary markdown.
        const title =
          deriveTitleFromUrl(url) || deriveTitleFromBody(rewritten) || cleanTitle(conceptPath.replace(/\.md$/, ''));
        pagePaths.push({ path: conceptPath, title });
        if (pagesDone >= nextProgressPages) {
          nextProgressPages += PROGRESS_PAGES;
          await patch({
            status: 'splitting',
            bytes_done: bytesDone,
            bytes_total: bytesTotal,
            pages_done: pagesDone,
            batches_done: batchesDone
          });
        }
        pending.push({
          path: conceptPath,
          frontmatter: {
            type: 'topic',
            title,
            ...(resolvedLinks.length > 0 ? { links: dedupeLinks(resolvedLinks) } : {}),
            sources: url
              ? [{ kind: 'crawl', resource: url, file_id, crawl_job_id: job.crawl_job_id || null }]
              : [{ kind: 'crawl', file_id, crawl_job_id: job.crawl_job_id || null }]
          },
          body: sanitizeCrawlBody(rewritten)
        });
        pendingBytes += body.length;
        if (pending.length >= BATCH_CONCEPTS || pendingBytes >= BATCH_BYTES) {
          const batch = pending;
          pending = [];
          pendingBytes = 0;
          await flushBatch(batch);
        }
      });
      if (pending.length > 0) {
        const batch = pending;
        pending = [];
        await flushBatch(batch);
      }
    }
    // Rooted-graph index concept (ingested LAST; links resolve per-path).
    if (pagePaths.length > 0) {
      const indexTitle = requested_name || 'Crawled knowledge base';
      const contents = pagePaths.map((p) => `- [${p.title || p.path.replace(/\.md$/, '')}](./${p.path})`).join('\n');
      const index = [
        {
          path: 'index.md',
          frontmatter: {
            type: 'index',
            title: indexTitle,
            // Born-right (#1651): the index's source entry carries its
            // doc-repo file URL — the per-page entries above already do.
            sources: [
              {
                kind: 'crawl',
                resource: `${config.documentRepository.url}/api/files/${file_id}`,
                file_id,
                crawl_job_id: job.crawl_job_id || null
              }
            ]
          },
          body: `# ${indexTitle}\n\nThis repository was created from a website crawl. The concepts below are the crawled pages, one per page.\n\n## Contents\n\n${contents}\n`
        }
      ];
      await ingestRepoConcepts(repo_id, { concepts: index, classification, skipCuration: true }, actor);
      batchesDone += 1;
    }

    // CURATION PASS ONCE PER CONVERSION (live audit 2026-09-08): labels,
    // descriptions and the type taxonomy through the SAME shared finalize the
    // zip flow uses (multi-format end goal — one curation entry, every
    // adapter). Visible on the card: the conversion stage reads 'curating'
    // while the pass runs, then the record closes 'done'. Fail-soft: the
    // conversion completes even when the pass fails; repo.curation carries
    // the honest counters.
    if (classification) {
      await patch({ status: 'adding', stage: 'curating' });
      try {
        const cDb = await getDb();
        const cRepo = await cDb.collection(COLLECTION).document(repo_id);
        const { runImportCuration } = require('./ingest-service');
        await runImportCuration(repo_id, cRepo, classification);
      } catch (err) {
        logger.warn('Crawl curation pass failed (non-fatal)', { repo_id: repo_id, error: err.message });
      }
    }

    // The terminal close is DURABLE and OWNERSHIP-scoped: it lands only on
    // THIS run's record (the token every write of the run carries), and a
    // write that fails twice arms the strand instead of losing it (#2524).
    const closed = await closeConversionDurably(repo_id, startedAt, {
      status: 'done',
      stage: 'done',
      bytes_done: bytesDone,
      bytes_total: bytesTotal,
      pages_done: pagesDone,
      batches_done: batchesDone,
      // A stale failure from a foreign flip must not survive a completed run
      // — the same clearing the run's start write does.
      error: null,
      // B1: per-source merge accounting (created vs exact-slug auto-merged) —
      // the wizard's Produce step renders this instead of a bare count delta.
      summary: { ...ingestSummary },
      finished_at: new Date().toISOString()
    });
    if (!closed.written && !closed.armed) {
      warnForeignClose(repo_id, 'Crawl', "the run's outcome");
    }
    logger.info(
      `Crawl conversion DONE repo=${repo_id} pages=${pagesDone} batches=${batchesDone} bytes=${bytesDone} (values in message — winston strips metadata)`
    );
  } catch (err) {
    logger.error(
      `Crawl conversion FAILED repo=${repo_id} code=${err.code || '-'} at_bytes=${bytesDone} pages=${pagesDone} error=${err.message}`
    );
    // A failed run must RECORD the failure: a keep-soft write left the
    // repository reading 'running' with no worker — the exact strand #1770
    // eliminates. The durable close retries once and, if the database is
    // still down, arms the strand for a sweep to close (#2524).
    const closed = await closeConversionDurably(
      repo_id,
      startedAt,
      failedConversionRecord(err, {
        bytes_done: bytesDone,
        pages_done: pagesDone,
        batches_done: batchesDone
      })
    );
    if (!closed.written && !closed.armed) {
      warnForeignClose(repo_id, 'Crawl', 'the failure');
    }
    throw err;
  } finally {
    if (tmpPath) {
      // AWAITED (live-caught 2026-09-09): a fire-and-forget unlink outlived the
      // runner — the next conversion of the same repo downloaded a fresh temp
      // file while the previous run's unlink deleted it mid-read (ENOENT).
      await fs.promises.unlink(tmpPath).catch(() => {});
    }
  }
}

function fmtBytes(n) {
  if (!Number.isFinite(n)) return String(n);
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

/**
 * Register + start a conversion for an ALREADY-CREATED repo. Returns the
 * initial conversion record immediately; the job runs in the background.
 * @param {Object} p
 * @param {string} p.repo_id    existing repo (the controller created it)
 * @param {string} p.file_id    doc-repo file_id of the crawled .md
 * @param {string} [p.url]      crawl seed URL
 * @param {string} [p.crawl_job_id] audit provenance
 * @param {'A'|'B'} p.split_mode
 * @param {string} [p.requested_name]
 * @param {Object} [p.actor]
 * @returns {Promise<Object>} the conversion record written to the repo doc
 */
async function startConversion({
  repo_id,
  file_id,
  url,
  crawl_job_id,
  split_mode,
  requested_name,
  classification,
  actor
}) {
  if (!repo_id || !file_id) {
    const e = new Error('startConversion requires repo_id and file_id');
    e.code = 'VALIDATION_ERROR';
    e.status = 400;
    throw e;
  }
  if (!['A', 'B'].includes(split_mode)) {
    const e = new Error(`split_mode must be 'A' or 'B' (got ${JSON.stringify(split_mode)})`);
    e.code = 'VALIDATION_ERROR';
    e.status = 400;
    throw e;
  }
  await sweepInterruptedOnce();

  // ONE conversion per repo at a time (live-caught via test flake 2026-09-09):
  // concurrent conversions of one repo would interleave batch flushes +
  // conversion-record patches and corrupt the progress record. The RESERVATION
  // is the guard — claimed synchronously by the one shared implementation, so
  // the repo is invisible to a second start (either path) for the whole of
  // the awaited window below (issue #1684).
  const settleInFlight = reserveConversion(repo_id);

  // ONE token per run: the `started_at` every write of this run carries. It
  // identifies the run that owns the conversion slot, which is what the
  // terminal close is scoped to (#2524) and what the armed sweep matches
  // (#2523). The run must not mint a second one when the background runner
  // starts — a changed token would make the record look like another run's.
  const startedAt = new Date().toISOString();
  const queued = {
    status: 'queued',
    stage: 'queued',
    file_id,
    url: url || null,
    split_mode,
    classification: classification || null, // TYPE INFERENCE provenance
    error: null,
    started_at: startedAt
  };
  // Both stages below are fail-soft in this service (the progress patch only
  // warns, the provenance stamp returns null) — neither can throw, so the
  // reservation cannot leak here.
  await patchConversion(repo_id, queued);

  // Provenance first (fail-soft) so the editor can show the source document
  // even while the conversion is still queued — and its size doubles as the
  // cap/mode-A guard + progress total for the run.
  const sourceMeta = await stampSourceDocument(repo_id, { file_id, url, crawl_job_id });
  const job = {
    repo_id,
    file_id,
    url,
    crawl_job_id,
    split_mode,
    requested_name,
    // The run's token (see above) — the runner stamps it on every write, so
    // the record keeps naming the run that owns it.
    started_at: startedAt,
    // TYPE INFERENCE + curation provenance. Was DROPPED here (live audit
    // 2026-09-08: crawl imports ran with no classification — zero type
    // inference, zero curation, zero LLM calls; the queued record showed
    // the mode while the import never saw it).
    classification,
    source_size: sourceMeta && Number.isFinite(sourceMeta.size_bytes) ? sourceMeta.size_bytes : null,
    actor: actor || null
  };
  // The background runner: it settles the registry's value and releases the
  // reservation in its finally.
  const runner = (async () => {
    let acquired = false;
    try {
      dlog(`runner queued repo=${repo_id} running=${running}/${MAX_CONCURRENT} waiting=${waiting.length}`);
      // The slot acquire is INSIDE the try: a rejection there must still
      // release the reservation, or the repo stays 409-locked forever.
      await acquireSlot();
      acquired = true;
      dlog(`runner START repo=${repo_id}`);
      await withSpan('okf.crawl.conversion', async (span) => {
        span.setAttribute('okf.repo_id', repo_id);
        span.setAttribute('okf.file_id', file_id);
        span.setAttribute('okf.split_mode', split_mode);
        await runConversion(job);
      });
    } catch {
      // Terminal state already recorded by runConversion; swallow so the
      // background promise never surfaces as an unhandled rejection.
    } finally {
      if (acquired) releaseSlot();
      releaseConversion(repo_id, settleInFlight);
    }
  })();
  // The runner swallows its own errors (the terminal state is recorded by
  // runConversion); this guard keeps a rejection raised in its finally from
  // surfacing as an unhandled rejection — Node 22 treats those as fatal.
  runner.catch(() => {});
  return queued;
}

/** Terminal-state predicate used by polling UIs. */
function isTerminal(conversion) {
  // The ONE terminal-state vocabulary (the writer-coverage test asserts the
  // invariant against TERMINAL_STATES — two literals would drift apart).
  return !!conversion && TERMINAL_STATES.includes(conversion.status);
}

/**
 * The ONE failed-conversion record vocabulary. Three writers spell it out —
 * the crawl failure, the documents failure, a refused start — and the copies
 * drift: the change that added `stage`/`summary` had to touch two of them in
 * lockstep, and the web client renders whichever copy wrote last. The
 * path-specific counters ride along in `extra`. They CANNOT override the
 * record's own fields: the failed record is ONE vocabulary, and a caller that
 * passed `{ status: 'x' }` would silently defeat it — so `extra` is spread
 * first and the vocabulary last.
 *
 * @param {Error} err the failure
 * @param {object} [extra] path-specific fields (counters, per-file list, …)
 */
function failedConversionRecord(err, extra = {}) {
  return {
    ...extra,
    status: 'failed',
    stage: 'failed',
    error: err.message,
    code: err.code || 'CONVERSION_FAILED',
    // The record is MERGED into the repository's conversion slot — the
    // previous run's summary must not survive a failure.
    summary: null,
    finished_at: new Date().toISOString()
  };
}

module.exports = {
  startConversion,
  isTerminal,
  // The ONE failed-record vocabulary — the crawl path, the documents path and
  // a refused start all write it (the documents producer imports it from
  // here: this service owns the conversion slot).
  failedConversionRecord,
  sanitizeCrawlBody,
  maxSourceBytesFromEnv,
  MODE_A_SOURCE_LIMIT_BYTES,
  sweepInterruptedOnce, // (c) run at SERVER BOOT (index.js), not lazily on the first conversion
  armInterruptedSweep, // (#1770/#2525) arm a strand whose terminal record could not be written — the DATABASE copy is closed by any replica's sweep
  // The ONE durable terminal-close primitive, shared by both converting paths
  // (#2524): the crawl path, the documents path and a refused start all
  // close through it — ownership-scoped, one retry, and an armed strand when
  // the write fails twice.
  closeConversionDurably,
  warnForeignClose,
  TERMINAL_STATES, // exported so the writer-coverage test can assert the invariant
  deriveTitleFromUrl,
  deriveTitleFromBody,
  cleanTitle, // title ruling tests (David 2026-09-06)
  live, // in-process registry — tests await in-flight conversions before resetting mocks
  // SHARED CONVERSION SLOT (Story 7.7, 2026-09-14): the documents producer
  // joins the SAME FIFO semaphore — one heavy conversion at a time across
  // BOTH source kinds. Additive export; crawl behavior unchanged.
  acquireSlot,
  releaseSlot,
  // THE one-conversion-per-repo guard (issue #1684): both converting paths
  // claim and release through these two — the producer imports them, the way
  // it imports the shared slot above. releaseConversion ONLY from the code
  // path that received the settle: the identity link between a settle and its
  // map entry lives at the call site, so a superseded run's release would
  // otherwise delete a newer reservation.
  reserveConversion,
  releaseConversion,
  // The zip path's in-flight registry (#2523): the import endpoint does not
  // reserve the conversion slot, so the sweep's idle gate needs this to see
  // a live import before it re-runs the whole-collection form.
  beginZipRun,
  endZipRun,
  // The READ-PATH self-heal (#2554): the repository read path closes the
  // conversion records whose holder is gone, on the read that finds them.
  healStrandedConversions
};
