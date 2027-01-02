// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// OKF ingestion worker (Story 2.9.4, gap G10) — drains the per-concept
// `Pending` files docs the 2.9.1 orchestrator enqueues (defer_kick: the
// orchestrator NEVER kicks dataprep; THIS worker owns draining).
//
// PATTERN: reused verbatim from the codebase's proven worker —
// document-repository/src/workers/crawlWorker.js: a self-scheduling
// setTimeout poll loop (crash-safe per iteration, never overlaps itself),
// FILTER status=='Pending' SORT … LIMIT 1 (one job at a time — dataprep is
// single-flight), explicit status transitions with error capture. No Redis
// (decision D-D, 2.9.1): the queue IS the `files` collection.
//
// In-process timer, NOT a worker thread: crawlWorker isolates in a thread
// because page PROCESSING is CPU-heavy; this worker is pure I/O (one HTTP
// kick + AQL polls per job), so a thread would be ceremony.
//
// Exclusivity (D-G): the worker is the ONLY writer of index_status
// 'indexed'|'failed' on okf_concepts_meta (2.9.1 writes 'parsed' only).

const os = require('node:os');
const nodeCrypto = require('node:crypto');
const { aql, literal } = require('arangojs/aql');
const composition = require('../composition');
const { stringify } = composition.safeFrontmatter;
const { parsePositiveInt } = require('../../../shared-lib/validation-utils');
// The dataprep ingest-already-running classifier — the ONE canonical copy
// (doc-repo's ingest path consumes the same; a producer contract change is
// one edit). Any other 409 fails CLOSED onto this worker's error path (#1259).
const { isIngestAlreadyRunning } = require('../../../shared-lib/dataprep-ingest-contract');
const { isDataprepTaskAlive } = require('../../../shared-lib/dataprep-task-status');
const dbService = require('../../../shared-lib/db-connection-service');
const { logger } = require('../../../shared-lib/logger');
const { withSpan } = require('../../../shared-lib/tracing');
const { getMeter } = require('../../../shared-lib/metrics');
const auditService = composition.auditService;
const { authedAxios } = composition.serviceToken;
const conceptMetaService = composition.conceptMetaService;
const config = require('../config');
const graphLifecycle = composition.graphLifecycleService;
const { isArangoConflict, isConnectionError } = composition.arangoErrors;
const { withKeyedGate } = require('../../domain/import/keyed-gate'); // #2537 — the claim mutex rides the one keyed gate

const DEFAULT_INTERVAL_MS = 15000;
const DEFAULT_SWEEP_INTERVAL_MS = 3600000;
// Per-file terminal-state poll — env-tunable so tests run in milliseconds.
const JOB_POLL_MS = () => safeInt('OKF_INGEST_WORKER_JOB_POLL_MS', 5000);
const JOB_TIMEOUT_MS = () => safeInt('OKF_INGEST_WORKER_JOB_TIMEOUT_MS', 1800000); // 30 min (David, 2026-09-15: dataprep's per-doc retry path with 12-batch files + 2 retry rounds can take 9-13 min; 10 min JOB_TIMEOUT was producing false-positive "Concept ingestion timed out" audit rows even when dataprep finished successfully)

const meter = getMeter();
const jobsCounter = meter.createCounter('okf_ingest_worker_jobs_total', {
  description: 'OKF ingestion worker job outcomes'
});
// §5.7 observability: per-repo job attribution + live lane pressure + the
// cross-repo queue depth that made the 2026-09-25 starvation invisible.
const lanesBusyCounter = (() => {
  try {
    return meter.createUpDownCounter('okf_ingest_worker_lanes_busy', {
      description: 'OKF ingestion worker lanes currently executing a job cycle'
    });
  } catch {
    return null;
  }
})();
const _repoQueueDepth = new Map(); // repo_id -> parsed-row backlog (gauge feed)
(() => {
  try {
    const gauge = meter.createObservableGauge('okf_ingest_repo_queue_depth', {
      description: 'Parsed-row backlog per OKF repo (drain queue depth)'
    });
    gauge.addCallback((result) => {
      for (const [repo, depth] of _repoQueueDepth) {
        result.observe(depth, { repo });
      }
    });
  } catch {
    /* meter no-op when observability off */
  }
})();
function recordJob(outcome, repoId) {
  try {
    jobsCounter.add(1, repoId ? { outcome, repo: repoId } : { outcome });
  } catch {
    /* meter no-op when observability off */
  }
}

let _drainTimers = []; // one timer per drain lane (PARALLEL — see start())
let _sweepTimer = null;
let _sweeping = false;

const enabled = () => (process.env.OKF_INGEST_WORKER_ENABLED || 'true').toLowerCase() !== 'false';
const intervalMs = () => safeInt('OKF_INGEST_WORKER_INTERVAL_MS', DEFAULT_INTERVAL_MS);
const sweepIntervalMs = () => safeInt('OKF_INGEST_WORKER_SWEEP_INTERVAL_MS', DEFAULT_SWEEP_INTERVAL_MS);
// Claim strategy (spec #1020 §5.8 — defaults are today's behavior):
//   'fifo' = global oldest-first (the pre-2026-09-26 path, byte-for-byte);
//   'fair' = least in-flight repo first, oldest head as tiebreak (§5.2).
const claimStrategy = () => ((process.env.OKF_CLAIM_STRATEGY || 'fifo').toLowerCase() === 'fair' ? 'fair' : 'fifo');
// Per-repo in-flight cap (spec §5.3). 0 = unlimited (today). Only consulted
// by the fair strategy — fifo has no per-repo notion.
const repoIngestCap = () => safeIntOrZero('OKF_REPO_INGEST_CAP', 0);
// Kick-5xx backoff (spec #1020 §5.5). Base 0 = OFF (default — today's
// behavior: a failing kick re-enters the FIFO immediately). With base > 0,
// a 5xx or transport-failed kick parks the row for
// min(MAX, BASE × 2^(attempts-1)) + 0..25% jitter before it is claimable
// again — spreading the reaper's 8-attempt ceiling over ~1 h (base 60 s,
// cap 15 min) so a transient dataprep restart no longer converts healthy
// concepts into dead-letters (the live failure documented at the error
// path below). 429 is NEVER parked: slot-busy self-regulates against the
// flock slots; prompt retry is correct there.
const kickBackoffBaseMs = () => safeIntOrZero('OKF_KICK_BACKOFF_BASE_MS', 0);
const kickBackoffMaxMs = () => safeIntOrZero('OKF_KICK_BACKOFF_MAX_MS', 900000);
// 429 LANE COOL-DOWN (incident 2026-09-28): with dataprep's ingest slot held
// by a long in-flight concept (vLLM-outage stall), "prompt retry" degenerated
// into a whole-queue 1/sec hot loop — every parsed row claimed, bounced,
// released, re-claimed: continuous Arango/dataprep load, ingestion-log spam,
// and enough concurrent noise to push the settle's no-op rewrite scans past
// the agent socket timeout (Indonesia could not settle for hours). The ROW
// still never parks (a freed slot must be claimable instantly); the LANE
// waits OKF_KICK_429_COOLDOWN_MS (default 15 s) before claiming again.
const kick429CooldownMs = () => safeInt('OKF_KICK_429_COOLDOWN_MS', 15000);
// Claim/unclaim transient-write retry policy. NOT env-tunable:
// an env knob that is wired into no compose/env/ansible surface is dead
// configuration, and no operator asked for this policy to be tunable.
// Linear + jittered backoff (the db-connection-service idiom: base × attempt,
// jitter ≤25%) so lanes losing against the same bulk writer do not retry in
// lockstep.
const CLAIM_RETRY_ATTEMPTS = 3;
const CLAIM_RETRY_BACKOFF_MS = 500;
const claimRetryDelayMs = (attempt) => {
  const delay = CLAIM_RETRY_BACKOFF_MS * attempt;
  return delay + Math.floor(delay * 0.25 * Math.random());
};
/** The ONE transient-write-fault policy (#1545 review): the only classes a
 * claim-clear retry may cover — the 1200 write-write conflict and the
 * connection-class failure. Named once so _releaseClaim and _unclaimAttempt
 * cannot drift apart: "the same policy" is enforced here, not in prose. */
const isTransientWriteFault = (err) => isArangoConflict(err) || isConnectionError(err);
let _dataprepBusyUntil = 0;
/** File-local sleep (same idiom as rerank-client / the ragas suite service). */
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── #2223 D3 — the idle cadence ───────────────────────────────────────────
// A claim that answers "nothing to do" (armed set empty, or nothing
// claimable) backs the lane's next poll off; a claim resets it. The
// acceptance bound for pickup latency after the ingest transition is ONE
// BACKOFF CYCLE (idle 5 s × 12 = 60 s at the defaults).
const IDLE_BACKOFF_MULT = () => safeInt('OKF_INGEST_WORKER_IDLE_BACKOFF_MULT', 12);
let _lastClaimAt = 0;
let _lastIdleAt = 0;
function noteClaimOutcome(job) {
  if (job) {
    _lastClaimAt = Date.now();
  } else {
    _lastIdleAt = Date.now();
  }
}
/** The delay the lane's re-schedule uses: ×IDLE_BACKOFF_MULT while the last
 * claim found nothing, the normal cadence after any claim. */
function nextPollDelayMs() {
  const idle = _lastIdleAt > _lastClaimAt;
  return intervalMs() * (idle ? IDLE_BACKOFF_MULT() : 1);
}
/** The production re-arm point (extracted so tests can pin the wiring). */
function scheduleNext(poll) {
  return setTimeout(poll, nextPollDelayMs());
}
/** Park delay for a failed kick: exponential in the CURRENT attempt number
 * (job.ingest_attempts — the claim already bumped it), capped, jittered.
 * Returns null when backoff is disabled (base 0). */
function nextAttemptAfter(attempts) {
  const base = kickBackoffBaseMs();
  if (base <= 0) return null;
  const exp = Math.min(kickBackoffMaxMs(), base * Math.pow(2, Math.max(0, (attempts || 1) - 1)));
  const delay = Math.floor(exp * (1 + Math.random() * 0.25));
  return new Date(Date.now() + delay).toISOString();
}
// Size-adaptive job windows (spec #1020 §5.9, G-10). The flat 30-min window
// structurally aborts chunk-heavy concepts whose pipeline exceeds it — and
// WS5's next-kick retract then DESTROYS the paid in-flight work, restarting
// the concept from zero (measured: 17 timeout loops in 16 h on Indonesia's
// ~155-chunks/concept corpus, zero on the UK's ~10-chunk corpus). Adaptive
// mode (default OFF) scales the wait window with the concept's estimated
// chunk count instead; expiry becomes a liveness PROBE, not a kill.
const ADAPTIVE_WINDOWS = () => (process.env.OKF_JOB_WINDOW_ADAPTIVE || 'false').toLowerCase() === 'true';
const windowFloorMs = () => safeInt('OKF_JOB_WINDOW_FLOOR_MS', 1800000);
const windowMaxMs = () => safeInt('OKF_JOB_WINDOW_MAX_MS', 21600000);
const windowMsPerChunk = () => safeInt('OKF_JOB_WINDOW_SEC_PER_CHUNK_MS', 5000);
// Nominal dataprep chunk size (chars) for the bytes→chunks estimate; the
// real chunk_count from a prior attempt takes precedence when present.
const CHUNK_SIZE_ESTIMATE_CHARS = 500;
/** The wait window for ONE concept: adaptive = clamp(FLOOR, MAX,
 * estChunks × MS_PER_CHUNK × 1.5); flat = today's JOB_TIMEOUT_MS. */
function jobWindowMs(job) {
  if (!ADAPTIVE_WINDOWS()) return JOB_TIMEOUT_MS();
  const bodyLen = job && typeof job.body === 'string' ? job.body.length : 0;
  const estChunks = job && job.chunk_count > 0 ? job.chunk_count : Math.ceil(bodyLen / CHUNK_SIZE_ESTIMATE_CHARS);
  const raw = Math.ceil(estChunks * windowMsPerChunk() * 1.5);
  return Math.max(windowFloorMs(), Math.min(windowMaxMs(), raw));
}
/** Claim-staleness cutoff for BOTH claim strategies: how old an in-flight
 * claim must be before the row is considered dead-lane-reclaimable. Judged
 * PER ROW against that row's OWN window (issue #2005): the earlier blanket
 * cutoff (`windowMaxMs()` in adaptive mode) let a lane that died mid-claim
 * stall its small concept for 6 HOURS because some other row could
 * theoretically run that long — staleness is a property of the row, not of
 * the largest job in the fleet. A legitimately-running big concept is still
 * never reclaimed early: its own window IS the 6-h max. Flat mode keeps
 * JOB_TIMEOUT_MS for every row. Mirrors jobWindowMs() in AQL:
 * clamp(FLOOR, MAX, estChunks × MS_PER_CHUNK × 1.5), estChunks =
 * chunk_count > 0 ? chunk_count : ceil(LENGTH(body)/500) — LENGTH(null) is
 * 0 in AQL, matching jobWindowMs's non-string body → 0. chunk_count is
 * type-gated with IS_NUMBER (code review, 2026-11-18): AQL's type order
 * puts ANY string above every number, so `"5" > 0` is true and the
 * arithmetic below would error the whole scan on a string-typed row;
 * IS_NUMBER falls such rows to the body estimate like JS's coercion does. */
function rowStaleCutoffAql(row) {
  if (!ADAPTIVE_WINDOWS()) return literal(`DATE_NOW() - ${JOB_TIMEOUT_MS()}`);
  return literal(
    `DATE_NOW() - MAX([${windowFloorMs()}, MIN([${windowMaxMs()}, ` +
      `CEIL(((IS_NUMBER(${row}.chunk_count) AND ${row}.chunk_count > 0) ? ${row}.chunk_count : ` +
      `CEIL(LENGTH(${row}.body) / ${CHUNK_SIZE_ESTIMATE_CHARS})) * ${windowMsPerChunk()} * 1.5)])])`
  );
}
/** The LOST-LEASE test, stated once: a row whose claim field is null was
 * never claimed, and a row whose claim is older than the row's own stale
 * window lost the lease. This is the definition the HA posture rests on —
 * every non-claiming writer composes it instead of restating it, so the
 * halves (the == null catch for never-claimed rows, the window expiry)
 * cannot drift apart across the reaper, the sweeps and the claims.
 * The cutoff rides through `.toAQL()` on purpose: arangojs's AqlLiteral
 * has NO toString — a plain template literal would stringify it as
 * "[object Object]" and parse-error every writer this composes into
 * (an AqlLiteral only degrades to raw text inside an `aql` tag, and
 * this composition happens OUTSIDE one). */
function leaseLostAql(row) {
  return literal(
    `${row}.worker_claimed_at == null OR DATE_TIMESTAMP(${row}.worker_claimed_at) < ${rowStaleCutoffAql(row).toAQL()}`
  );
}
/** §5.9 liveness probe — is dataprep actively running this fileId's
 * ingestion task? False on ANY failure (dead/unknown/transport = safe to
 * reclaim: the kick path re-parks under §5.5 when dataprep is unreachable). */
async function dataprepTaskAlive(fileId) {
  return isDataprepTaskAlive(authedAxios, config.dataprep.url, fileId, {
    onError: (err) =>
      logger.warn('Ingest worker: task liveness probe failed — treating task as dead', {
        file_id: fileId,
        error: err.message
      })
  });
}

/** REVIEW FIX #5: the stuck-parsed reaper's claim-age grace must cover the
 * LONGEST legitimate in-flight wait — in adaptive mode that is the max
 * window (6 h), not the flat 1 h, or live chunk-heavy concepts get
 * dead-lettered mid-flight. */
function reapGraceMs() {
  return Math.max(safeIntOrZero('OKF_INGEST_WORKER_REAP_GRACE_MS', 3600000), ADAPTIVE_WINDOWS() ? windowMaxMs() : 0);
}

/** NaN-safe env int (the 2.9.1 maxConceptsFromEnv lesson). For the GRACE
 * variable 0 is a legitimate value (sweep immediately / test) — use
 * safeIntOrZero for it (review fix P10: a 0 was silently replaced by 1h).
 * Both wrap shared-lib's parsePositiveInt — one env-int policy in the repo,
 * not a fourth (review 2026-10-29). */
function safeInt(name, fallback) {
  return parsePositiveInt(process.env[name], fallback, { min: 1 });
}
function safeIntOrZero(name, fallback) {
  return parsePositiveInt(process.env[name], fallback, { min: 0 });
}

async function getDb() {
  return dbService.getConnection('default');
}

/** Re-serialize a concept's stored markdown (frontmatter + body) — the same
 * gray-matter serializer the orchestrator uses (ADR-021 4f round-trip). */
function markdownFor(input) {
  return stringify(input.body || '', input.frontmatter || {});
}

// Fields both claim strategies project onto the job row (single source of
// truth — the literal lists had already drifted once: ingest_attempts and
// next_attempt_after were missing from production KEEP while tests injected
// them into programmed rows, making the §5.5 backoff exponent flat at 2^0).
const CLAIM_KEEP_FIELDS = [
  'repo_id',
  'concept_id',
  'graph_name',
  // The claim value the claim-READ saw: the stamp's CAS is written
  // against it (a stale-claim row must be stamped against its OWN prior
  // claim, never against null), and a non-null value here is what marks a
  // stale reclaim — the dataprep-liveness probe the FIFO lane honours,
  // exactly like the fair lane (which reads the full row).
  'worker_claimed_at',
  // The lease OWNER (ADR agentic-017 D7): which replica holds the claim.
  // The claim value alone cannot say that — two replicas can stamp the same
  // millisecond, and a released row re-stamped in that millisecond would
  // make the old owner's CAS match the NEW owner's claim.
  'worker_claimed_by',
  'frontmatter',
  'body',
  'ingest_labels',
  'bundle_version',
  // #1721: the doc-repo file_id of the bundle THIS concept was imported
  // from — the mirror target identity. The kick + the worker's own mirror
  // use it; without it they would resolve the repo's NEWEST bundle doc and
  // a concurrent import of the same repo would cross the mirrors.
  'bundle_file_id',
  'updated_at',
  'last_good_index_at',
  'reindex_retry',
  'chunk_count',
  'ingest_attempts',
  'next_attempt_after'
];

/**
 * THE LEASE (ADR agentic-017 D7 — "replica id + claim nonce").
 *
 * The drain claim is a lease: the row carries WHO holds it, and every write
 * that releases or re-queues it is CONDITIONAL on still holding it. A lost
 * lease aborts the run — the worker never continues on a stolen slot, never
 * clears a foreign claim, never re-queues a row another replica is draining.
 *
 * Before the lease, the claim was a bare timestamp: the release writes were
 * unconditional, so a lane whose claim had gone stale (and been taken over
 * by another replica) still cleared the row and re-queued it — the new
 * owner's work was wiped underneath it.
 *
 * The lease's EXPIRY is the row's own window (rowStaleCutoffAql — sized to
 * the concept, not to the fleet), so it needs no renewal: the window is
 * exactly the time the owner may hold the row. The owner token is what the
 * writes are conditioned on.
 */
const WORKER_INSTANCE = () => `${os.hostname()}:${process.pid}`;

/** One lease token per claim: the replica + a nonce unique to THIS claim. */
function newLeaseToken() {
  return { instance: WORKER_INSTANCE(), nonce: nodeCrypto.randomUUID() };
}

/** Oldest concept awaiting chunking: an okf_concepts_meta row at
 * index_status='parsed' (the orchestrator left it parsed; 'rejected' concepts
 * are excluded by construction — the ingest hard-gate never enqueues them).
 * Story 4.8-amend: content-only chunking — no doc-repo files doc exists for a
 * concept; the concept's own meta row is the queue.
 *
 * CLAIM STAMP (live-fixed 2026-09-03): the claim also stamps
 * worker_claimed_at + ingest_attempts on the row. These are the reaper's ONLY
 * signals — a WAITING row is never reaped no matter how deep the backlog gets
 * (the age-based rule mass-killed crawl backlogs: ~20 drains/hour vs a
 * 1550-row queue means every head row is >1h old for days). updated_at is
 * deliberately NOT touched here: it is the FIFO order key.
 *
 * WORKFLOW GATE (David, 2026-09-04: "MUST NOT be ingested until they have
 * passed those stages"; boundary corrected 2026-09-04 — the drain arms at
 * the INGEST transition, not approve): only concepts of a repo whose RAG
 * drain is ARMED (rag_drain_active — written by the lifecycle ingest
 * transition; publish writes it false) are claimed. A pre-ingest repo's
 * parsed rows are INVISIBLE to the worker: import does not enqueue dataprep
 * work; RAG preparation starts only at the ingest transition. */
async function claimNextJob(db) {
  // #2223 D1 — GATE ON THE ARMED SET FIRST. The old shape evaluated the
  // gate PER SCANNED META ROW (a per-row DOCUMENT point read): with 0 repos
  // drain-armed the query still walked the whole (index_status, updated_at)
  // range — measured 244k rows, 12-15 s, 433 MB, ~120% of a core, per poll
  // per lane, forever answering "nothing to claim". The 76-doc repository
  // collection answers in microseconds and the claim exits without
  // touching okf_concepts_meta.
  const armed = await (
    await db.query(aql`
      FOR r IN okf_repositories
        FILTER r.deleted_at == null AND r.rag_drain_active == true
        RETURN r._key
    `)
  ).all();
  if (!armed.length) {
    return null;
  }
  const rows = await (
    await db.query(aql`
    FOR m IN okf_concepts_meta
      FILTER m.index_status == 'parsed' AND m.repo_id != null
      // #2223 D2 — the scan is SCOPED to the armed repos: the (repo_id,
      // index_status, updated_at) persistent index turns the collection
      // walk into per-armed-repo range scans.
      FILTER m.repo_id IN ${armed}
      // WORKFLOW GATE: only repos whose RAG drain is armed (ingest transition).
      // Lanes claim in parallel: a row claimed within its OWN window is
      // in-flight on another lane — never double-claim it. A STALE claim
      // (past that row's window, issue #2005) belongs to a dead lane and is
      // reclaimable.
      // An EMPTY-STRING claim also falls through here: DATE_TIMESTAMP('')
      // returns null and AQL orders null before numbers, so the staleness
      // comparison is true — the same reason the reaper guards != ''.
      FILTER ${leaseLostAql('m')}
      // Kick-backoff gate (spec #1020 §5.5): a row parked by a 5xx backoff is
      // not claimable until its next_attempt_after. Inert until the first
      // backoff write (all rows have the field null/absent).
      FILTER m.next_attempt_after == null OR DATE_TIMESTAMP(m.next_attempt_after) <= DATE_NOW()
      SORT m.updated_at ASC
      LIMIT 1
      RETURN KEEP(m, ${CLAIM_KEEP_FIELDS})
  `)
  ).all();
  if (!rows[0]) return null;
  // was_stale_reclaim (review 2026-10-15): rows[0] was read BEFORE the stamp, so
  // a non-null worker_claimed_at here means this claim took over a TIMED-OUT
  // prior claim. The kick path probes dataprep liveness for such rows — a live
  // task must not be raced by the WS5 retract + re-POST.
  rows[0].was_stale_reclaim = rows[0].worker_claimed_at != null;
  // Round 20, #80804: the stamp IS the claim. A row whose stamp failed is NOT
  // this lane's — a 1200 write-conflict means another lane won it, a transient
  // DB error leaves it claimable next cycle — and returning it would kick a row
  // we do not own AND let the 429 un-claim below decrement an attempt that was
  // never counted (the counter drifts below the truth and the poison-pill
  // reaper fires late). Fail the claim instead: the row is never claimed.
  // The stamp value comes from the DB CLOCK (staleness is judged against
  // DATE_NOW() server-side, so an app-host clock must never become
  // load-bearing) — _stampClaim returns the SERVER-stamped
  // worker_claimed_at, and the job must carry exactly that value: the 429
  // unclaim CASes on it.
  // The LEASE token is minted here (replica + claim nonce) and stamped with
  // the claim: every write that releases or re-queues the row is
  // conditional on this token, so a lane whose lease was taken over cannot
  // clear the new owner's claim (ADR agentic-017 D7).
  const owner = newLeaseToken();
  const stampedClaim = await _stampClaim(db, rows[0].repo_id, rows[0].concept_id, rows[0].worker_claimed_at, owner);
  if (!stampedClaim) {
    logger.warn('Ingest worker: claim stamp failed — row NOT claimed this cycle', {
      repo_id: rows[0].repo_id,
      concept_id: rows[0].concept_id
    });
    return null;
  }
  // Mirror the SERVER-stamped claim + attempt count onto a CLONE — a clean
  // copy of the read row carrying the post-stamp values. The attempt count
  // comes from the stamp's own RETURN (not from the read + 1): another
  // writer can reset the counter between the read and the stamp, and a
  // mirrored guess would put the backoff exponent out of step.
  // The LEASE OWNER rides along: the release writes below are conditional
  // on it, so the job must carry the exact token the stamp wrote.
  return Object.assign({}, rows[0], {
    worker_claimed_at: stampedClaim.claim,
    worker_claimed_by: owner,
    ingest_attempts: stampedClaim.attempts
  });
}

/** Stamp the claim on a claimed row. The stamp is a CAS:
 * only lands while the row still carries the claim value the claim-read saw
 * — two lanes that read the same head row cannot both stamp, the loser's
 * UPDATE matches nothing. Returns the SERVER-stamped claim value and attempt
 * count when the stamp landed (the DB clock, never the app-host clock —
 * staleness is judged against DATE_NOW()), null when it failed (lost the
 * CAS, or a write error that survived the connection retry) — the caller
 * then treats the row as NOT claimed, so every RETURNED job carries its
 * counted attempt and _unclaimAttempt can only ever un-count a real stamp.
 *
 * The LOST-ACK exception (#1551): a stamp that COMMITS while its ack is lost
 * leaves the retry's CAS matching nothing — the row now carries the new
 * stamp, which is why the CAS no longer matches — and the refusal would
 * leave the row stamped, owned by nobody, for a full claim window. The
 * lane-owned nonce (ADR agentic-017 D7) names the stamp: on a CAS miss or a
 * retry-loop exhaustion that carries the lost-ack signature (a prior
 * connection failure), the stamp re-reads the row by its own token and
 * ADOPTS the landed claim (see _adoptOwnStamp) instead of leaving the ghost.
 * A miss with NO prior connection failure is a plain ownership loss — the
 * nonce was never written, so there is nothing to adopt and no probe runs.
 *
 * The stamp also writes the LEASE OWNER (the replica + the claim nonce):
 * the claim is not a bare timestamp any more, so the release writes can be
 * conditional on still holding it (ADR agentic-017 D7).
 */
async function _stampClaim(db, repoId, conceptId, priorClaimedAt, owner) {
  if (!owner || !owner.nonce) {
    // Fail CLOSED: a claim without a lease token cannot be released safely
    // (every release write is conditional on the token), so the row stays
    // unclaimed rather than becoming a claim nobody may release.
    logger.error('Ingest worker: claim stamp refused — no lease token', {
      repo_id: repoId,
      concept_id: conceptId
    });
    return null;
  }
  // The arangojs aql tag DROPS an undefined bind (the query text loses the
  // placeholder and the server sees a syntax error) — a never-claimed row
  // has NO worker_claimed_at attribute, so KEEP omits it and the raw value
  // here is undefined. Normalize to null: AQL `== null` matches both the
  // stored null and the missing attribute.
  const priorClaim = priorClaimedAt == null ? null : priorClaimedAt;
  // One immediate retry on a connection-class failure, never a sleep: the
  // stamp runs inside the serialized claim chain, where a sleep parks every
  // other lane's claim (final review). The unclaim retry (outside the chain)
  // keeps the backed-off policy.
  const maxAttempts = 2;
  // Set when an attempt died with a connection-class failure: a LATER CAS
  // miss (or an exhausted retry loop) then carries the lost-ack signature —
  // a prior attempt may have COMMITTED — and is worth the adopt probe.
  // Without that prior failure the nonce was never written, so a miss is a
  // plain ownership loss and the probe would be a wasted query.
  let ackLost = false;
  // The adopt-and-normalize step, ONCE (simplify review): all three give-up
  // arms (a CAS miss after a connection failure, a non-connection fault on
  // the retry after one, loop exhaustion) share the same recovery — probe
  // by our own nonce, log the recovery, return the stamp shape.
  const adoptOrRefuse = async () => {
    const adopted = await _adoptOwnStamp(db, owner, repoId, conceptId);
    if (!adopted) return null;
    logger.info('Ingest worker: claim stamp recovered after a lost ack — adopting this claim', {
      repo_id: repoId,
      concept_id: conceptId
    });
    return { claim: adopted.worker_claimed_at, attempts: adopted.ingest_attempts };
  };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await db.query(
        aql`
        FOR m IN okf_concepts_meta
          FILTER m.repo_id == ${repoId} AND m.concept_id == ${conceptId}
          FILTER m.worker_claimed_at == ${priorClaim}
          UPDATE m WITH {
            worker_claimed_at: DATE_ISO8601(DATE_NOW()),
            worker_claimed_by: { instance: ${owner.instance}, nonce: ${owner.nonce} },
            ingest_attempts: (m.ingest_attempts == null ? 0 : m.ingest_attempts) + 1
          } IN okf_concepts_meta
          RETURN { claim: NEW.worker_claimed_at, attempts: NEW.ingest_attempts }
      `,
        {}
      );
      const rows = await result.all();
      if (rows.length > 0) return rows[0]; // the server-stamped claim + attempt count
      if (ackLost) {
        // A CAS miss AFTER a connection failure is the signature of a LOST
        // ACK: the earlier attempt probably committed — the row now carries
        // THIS claim's stamp, which is exactly why the CAS matches nothing.
        // The nonce names the claim: re-read by our own token and ADOPT the
        // landed stamp instead of leaving a ghost (#1551) — the ghost claim
        // would count in-flight for a full window, owned by nobody, with a
        // phantom attempt toward the reaper.
        const adopted = await adoptOrRefuse();
        if (adopted) return adopted;
        logger.warn(
          'Ingest worker: claim stamp CAS missed after a connection failure and the stamp did not land (the row moved under this claim, or the probe could not confirm)',
          {
            repo_id: repoId,
            concept_id: conceptId
          }
        );
      }
      // CAS matched nothing — the row moved under us. Deterministic refusal:
      // the claim-read is stale and the row is someone else's. NO retry —
      // the next claim cycle re-reads on a fresh snapshot, and sleeping here
      // parks every other lane's serialized claim behind it.
      return null;
    } catch (err) {
      if (!isConnectionError(err)) {
        // A conflict (the row moved) or a deterministic fault — no point
        // retrying inside the serialized claim chain; the next cycle's
        // claim-read sees the moved row.
        // EXCEPT (#1551): a prior attempt may have committed with its ack
        // lost — a fault THIS attempt saw does not unstamp it. Probe before
        // the refusal, or the ghost survives behind it.
        if (ackLost) {
          const adopted = await adoptOrRefuse();
          if (adopted) return adopted;
        }
        // A persistent fault here (parse error, auth…) stalls EVERY FIFO
        // claim with only this line — it must not be a warn nobody greps for.
        logger.error('Ingest worker: claim stamp failed (claim refused)', {
          repo_id: repoId,
          concept_id: conceptId,
          error: err.message
        });
        return null;
      }
      ackLost = true;
      // Connection-class failure: the statement never executed (or the ack
      // was lost), so ONE immediate retry against the SAME CAS is safe — a
      // stamp that landed makes the CAS match nothing = refusal (then the
      // adopt probe above heals it, #1551), never a double stamp. NO sleep:
      // the stamp runs inside the serialized claim chain, and sleeping here
      // parks every other lane's claim (final review). A second blip is left
      // to the adopt probe after the loop.
      if (attempt < maxAttempts) {
        logger.warn('Ingest worker: claim stamp connection failure — retrying once', {
          repo_id: repoId,
          concept_id: conceptId,
          error: err.message
        });
      } else {
        logger.warn('Ingest worker: claim stamp lost every retry (claim refused)', {
          repo_id: repoId,
          concept_id: conceptId,
          attempts: maxAttempts,
          error: err.message
        });
      }
    }
  }
  // Every attempt lost to a connection failure: the LAST one may still have
  // committed (its ack is what was lost). Adopt before refusing (#1551).
  const adopted = await adoptOrRefuse();
  if (adopted) return adopted;
  return null;
}

/**
 * The legacy-claim probe with its failure handling, shared by both CAS-miss
 * sites (the release and the 429 un-count): both CAS on the nonce, and a
 * miss against a claim that never carried one is the same rolling-upgrade
 * window on both (#2932). True when the row's CURRENT claim predates the
 * lease-token scheme: `worker_claimed_at` carries but the claim carries no
 * nonce (the pre-lease shape — AQL attribute access on a null or scalar
 * yields null — or any claim written without one).
 *
 * The probe is a SECOND read: the row can change between the CAS miss and
 * the probe (a stale-cutoff re-arm, another replica's fresh claim), so the
 * answer is the wording's evidence, not a transactional fact — the release
 * and the un-count stay decided by the CAS alone. A probe that cannot run
 * is named — never silently — and answers null; the release caller turns
 * that into its own 'probe_failed' state (the refusal keeps NO cause it
 * cannot back, #2949), the un-count keeps its default line (its hedge warn
 * carries the uncertainty).
 *
 * @param {object} db
 * @param {string} repoId
 * @param {string} conceptId
 * @param {string} fallbackWording the tail of the probe-failure warn, naming
 *   THIS path's conservative answer ('the refusal is answered with an
 *   unknown cause' / 'the miss is answered as released/reclaimed')
 * @returns {Promise<boolean|null>} true when a nonce-less (pre-lease) claim
 *   holds the row; false when it does not; null when the probe could not
 *   run
 */
async function _probeLegacyClaim(db, repoId, conceptId, fallbackWording) {
  try {
    const probe = await (
      await db.query(aql`
      FOR m IN okf_concepts_meta
        FILTER m.repo_id == ${repoId} AND m.concept_id == ${conceptId}
        FILTER m.worker_claimed_at != null AND m.worker_claimed_by.nonce == null
        LIMIT 1
        RETURN 1
    `)
    ).all();
    return probe.length > 0;
  } catch (probeError) {
    logger.warn(`Ingest worker: the legacy-claim probe failed — ${fallbackWording}`, {
      repo_id: repoId,
      concept_id: conceptId,
      error: probeError && probeError.message
    });
    return null;
  }
}

/**
 * The LOST-ACK ADOPT PROBE (#1551). The claim stamp can COMMIT while its
 * acknowledgement is lost (socket hang up mid-response): the retry's CAS
 * then matches nothing — the row now carries the NEW stamp, which is exactly
 * why it no longer matches — and the stamp is reported as refused, while the
 * row stays stamped, `ingest_attempts` +1, owned by nobody: in-flight in the
 * claim scans for a full claim window and carrying a phantom attempt toward
 * the poison-pill reaper (the ghost #1391 describes, on the claim side).
 *
 * The lane-owned token is what makes the stamp recognizable REGARDLESS of
 * the ack: the nonce is a UUID this claim minted, and the only writer that
 * can put it on a row is this claim's own stamp. A row carrying it IS this
 * claim's landed stamp. This probe re-reads the row by that token; the
 * caller (the stamp's CAS-miss-after-connection path, the exhausted-retry
 * path, the fair claim's connection-error path) ADOPTS the landed claim and
 * proceeds with the job instead of leaving the ghost.
 *
 * @param {object} db
 * @param {{instance: string, nonce: string}} owner  the lease token of the
 *   claim whose stamp may have landed
 * @param {string} [repoId]  scoped probe when the caller knows the row
 *   (the fifo stamp); the fair claim does NOT (its fused statement aborted
 *   with the ack), so it probes by the nonce alone — a UUID is unique
 *   across the collection
 * @param {string} [conceptId]
 * @returns {Promise<object|null>} the stamped row (KEEP(CLAIM_KEEP_FIELDS))
 *   when the row carries THIS claim's nonce and a server-stamped claim
 *   value; null when it does not (the row moved under the claim / was
 *   reset — nothing to adopt) or when the probe itself failed (the caller
 *   refuses the claim; a ghost, if one exists, ages out at the stale
 *   cutoff — the probe never fabricates an adoption)
 */
async function _adoptOwnStamp(db, owner, repoId, conceptId) {
  const nonce = owner && owner.nonce;
  if (!nonce) return null;
  const scope =
    repoId != null && conceptId != null ? aql`FILTER m.repo_id == ${repoId} AND m.concept_id == ${conceptId}` : aql``;
  try {
    const rows = await (
      await db.query(aql`
      FOR m IN okf_concepts_meta
        ${scope}
        FILTER m.worker_claimed_by != null AND m.worker_claimed_by.nonce == ${nonce}
        LIMIT 1
        RETURN KEEP(m, ${CLAIM_KEEP_FIELDS})
    `)
    ).all();
    const row = rows[0];
    return row && row.worker_claimed_at ? row : null;
  } catch (err) {
    logger.error(
      'Ingest worker: the lost-ack adopt probe failed — the claim, if it landed, stays a ghost until staleness',
      {
        repo_id: repoId != null ? repoId : null,
        concept_id: conceptId != null ? conceptId : null,
        error: err && err.message
      }
    );
    return null;
  }
}

/**
 * Release the claim on a row — CONDITIONAL on still holding the lease
 * (ADR agentic-017 D7: "a lost lease aborts the run — never continue on a
 * stolen slot").
 *
 * Before the lease this write was unconditional: a lane whose claim had gone
 * stale (and had been taken over by another replica) still cleared the row
 * and re-queued it — the new owner's work was wiped underneath it, and the
 * two replicas then ingested the same concept. The write now matches only
 * the row that still carries THIS lane's token.
 *
 * WHY THE RAW AQL AND NOT conceptMetaService.upsertConceptMeta: the upsert
 * is a read-then-update (find the doc, then patch it) and cannot express
 * the ownership condition — the check and the write would be two steps with
 * a window between them. The one protection the upsert carries that this
 * write needs is the "never demote an INDEXED row to parsed" rule; the only
 * release that touches index_status is the re-index retry, and it states the
 * status it demotes (requireIndexStatus) — a row that was re-ingested in the
 * meantime is left alone.
 *
 * The patch rides as a BIND PARAMETER (not an inlined literal): the values
 * are the caller's fields (an upstream error message among them), and one
 * query text per distinct message would fill the plan cache with one-off
 * statements. The fixed fields — and updated_at, which the DB clock stamps,
 * following this file's own rule for its clocks — are MERGED in as an AQL
 * expression, and they come LAST: AQL's MERGE merges later arguments OVER
 * earlier ones, so a patch key can never undo the claim clear.
 *
 * Since #1545 the write carries the SHARED transient retry (the 1200
 * write-write conflict + the connection-class failure, CLAIM_RETRY_ATTEMPTS
 * rounds — the same policy as _unclaimAttempt, never wider): every
 * lease-conditional clear site routes through this one write, so a conflict
 * loser no longer leaves the ghost claim a single-shot write could. The CAS
 * keeps even a lost-ack retry safe (a landed write makes the retry match
 * nothing = the designed miss); a CAS MISS itself is a designed outcome and
 * is NOT retried — its attribution below stands.
 *
 * @param {object} db
 * @param {string} repoId
 * @param {string} conceptId
 * @param {{instance: string, nonce: string}} owner  the lease token
 * @param {object} [patch]  extra attributes written with the release
 * @param {object} [opts]
 * @param {string} [opts.requireIndexStatus]  release only when the row still
 *   carries this index_status (the re-index retry demotes a 'failed' row back
 *   to 'parsed' — a row re-ingested meanwhile must not be demoted)
 * @returns {Promise<ReleaseState>} 'landed' when the write
 *   landed (the lease was still ours), 'refused' when the CAS matched no row
 *   (the cause is NOT attributable from this path — the lease was lost, the
 *   claim was cleared, the row was re-ingested, or the row is gone),
 *   'probe_failed' when the CAS matched no row AND the legacy probe could
 *   not run (the cause is unknown — #2949), 'legacy' when
 *   the CAS matched no row but the row's claim predates the lease-token
 *   scheme (a LEGACY pre-lease claim — no replica took the row; it re-arms
 *   at the stale cutoff), 'no_match' when the CAS carried the index-status
 *   filter and matched no row (the cause is UNATTRIBUTABLE — the lease was
 *   lost, the row was re-ingested with its claim still ours, or the row is
 *   gone), 'no_token' when the release was never attempted at all (no lease
 *   token: nothing was written and nothing was lost), 'unknown' when a
 *   CONNECTION-class failure preceded a CAS miss on the same call (the
 *   write may have landed on the lost attempt — the miss is not
 *   attributable, #1545 review) or when the query threw (see
 *   _releaseAndCount's catch)
 */
async function _releaseClaim(db, repoId, conceptId, owner, patch = {}, opts = {}) {
  const nonce = owner && owner.nonce;
  if (!nonce) {
    // Fail CLOSED: without the token the write cannot be expressed, and an
    // unguarded write could clear a foreign claim. This is NOT a lost lease:
    // the write was never attempted, so nothing was written and nothing was
    // lost — the caller says so instead of claiming a lease loss (#2632).
    logger.error('Ingest worker: claim release refused — no lease token', {
      repo_id: repoId,
      concept_id: conceptId
    });
    return 'no_token';
  }
  const requiredStatus = opts.requireIndexStatus == null ? null : opts.requireIndexStatus;
  // #1545 — the shared RETRIED claim-clear: every lease-conditional release
  // site (the release/deferral/release-and-count helpers and the two direct
  // callers) routes through this write, so the retry policy lives HERE, not
  // per site. The retried classes are the transient ones ONLY — the 1200
  // write-write conflict and the connection-class failure, the same two
  // _unclaimAttempt (the 429 path's own retried clear) retries, NEVER wider
  // (a parse/auth fault rethrows after one attempt). The write is a CAS on
  // the lease token, so even a lost-ack retry is safe: a stamp that landed
  // makes the retry's CAS match nothing = the designed miss, never a double
  // write. A CAS MISS is NOT retried — it is a designed outcome (the row
  // moved under the release) with its own attribution below.
  let rows;
  // Set when a CONNECTION-class failure preceded the answer: a later CAS
  // MISS then carries the lost-ack signature — the earlier attempt may have
  // LANDED — and the miss must NOT be attributed (the refused/no_match
  // causes would all be false for a release that in fact cleared the
  // claim). A 1200 conflict does NOT set it: a conflict aborts the loser's
  // statement — nothing can have landed — so a conflict-then-miss keeps its
  // honest refused/no_match attribution.
  let sawLostAck = false;
  for (let attempt = 1; ; attempt++) {
    try {
      rows = await (
        await db.query(aql`
        FOR m IN okf_concepts_meta
          FILTER m.repo_id == ${repoId} AND m.concept_id == ${conceptId}
          FILTER m.worker_claimed_by != null AND m.worker_claimed_by.nonce == ${nonce}
          FILTER ${requiredStatus} == null OR m.index_status == ${requiredStatus}
          UPDATE m WITH MERGE(${patch}, { worker_claimed_at: null, worker_claimed_by: null, updated_at: DATE_ISO8601(DATE_NOW()) }) IN okf_concepts_meta
          RETURN OLD._key
      `)
      ).all();
      break;
    } catch (err) {
      // ONE named policy (see isTransientWriteFault) and ONE conflict
      // classification per fault: the carve-out and the log label must
      // agree by construction, not by three repeated tests.
      const conflict = isArangoConflict(err);
      if (!isTransientWriteFault(err)) throw err;
      if (attempt >= CLAIM_RETRY_ATTEMPTS) throw err;
      if (!conflict) sawLostAck = true;
      logger.warn('Ingest worker: claim release transient failure — retrying', {
        repo_id: repoId,
        concept_id: conceptId,
        attempt,
        failure: conflict ? 'conflict' : 'connection',
        error: err.message
      });
      await sleepMs(claimRetryDelayMs(attempt));
    }
  }
  if (!rows.length) {
    if (sawLostAck) {
      // A transient failure preceded this miss: the write may have LANDED on
      // the lost attempt (the CAS then matches nothing by its own success).
      // Answer the miss as UNKNOWN — the refusal would claim causes that are
      // all false for a release that in fact cleared the claim (#2949).
      logger.warn(
        'Ingest worker: claim release matched nothing after a transient failure — the write may have landed on the lost attempt; the miss is answered as unknown',
        {
          repo_id: repoId,
          concept_id: conceptId
        }
      );
      return 'unknown';
    }
    // The CAS matched no row. Before answering the miss, look at what the
    // row carries NOW: a row claimed by the pre-lease code carries
    // worker_claimed_at without a nonce, so this lease-conditional release
    // could never have matched it. That is a LEGACY claim — no replica took
    // the row, and it re-arms at the stale cutoff (#2932). The row is NOT
    // released: the pre-lease claimer may still be draining it, and only
    // the stale cutoff knows the claimer is gone.
    // The fallback wording names the answer the CALLER falls back to: the
    // filtered release (#2945) answers no_match — never a lost lease — so
    // its hedge says so, and the nonce-only release answers an unknown
    // cause (#2949).
    const legacy = await _probeLegacyClaim(
      db,
      repoId,
      conceptId,
      requiredStatus != null
        ? 'the miss is answered as unattributable'
        : 'the refusal is answered with an unknown cause'
    );
    if (legacy === null && requiredStatus == null) {
      // The probe could not run: its hedge warn is already logged. The
      // definite miss wording needs evidence this path does not have — the
      // refusal keeps NO cause here, least of all a takeover (#2949). The
      // filtered release keeps #2945's own answer below: no_match is
      // unattributable by design, and the probe adds nothing it needs.
      return 'probe_failed';
    }
    if (legacy) {
      logger.warn(
        'Ingest worker: claim release refused — a legacy pre-lease claim (no lease token) holds the row; it re-arms at the stale cutoff',
        {
          repo_id: repoId,
          concept_id: conceptId
        }
      );
      return 'legacy';
    }
    if (requiredStatus != null) {
      // The CAS carries the index-status filter, so the miss is
      // UNATTRIBUTABLE: the lease was lost, the row was re-ingested (its
      // claim is still OURS — the re-index retry must not demote it), or
      // the row is gone (a bundle retract deletes meta rows). Name the
      // miss and those causes; never a replica takeover (#2945). The
      // causes are the table's own — the warn derives from it, so the
      // surfaces cannot drift.
      logger.warn(`Ingest worker: claim release refused — ${RELEASE_STATES.no_match.reason}`, {
        repo_id: repoId,
        concept_id: conceptId
      });
      return 'no_match';
    }
    logger.warn(`Ingest worker: claim release refused — ${RELEASE_STATES.refused.reason}`, {
      repo_id: repoId,
      concept_id: conceptId
    });
    return 'refused';
  }
  return 'landed';
}

/**
 * The release-state union, named once: every JSDoc below reads this typedef,
 * so a new state is one edit here instead of one per signature.
 *
 * @typedef {'landed'|'refused'|'probe_failed'|'no_match'|'legacy'|'unknown'|'no_token'} ReleaseState
 */

/**
 * The release states, in words, once: the operator-facing outcome (the
 * bundle ingestion log's row) and the container log's short reason share
 * this table, so the two surfaces cannot drift when the enum grows.
 *
 * A CAS miss has more than one cause the release path cannot attribute: the
 * lease was lost to another replica, the claim was cleared (a stale-cutoff
 * re-arm), the row was re-ingested, or the row is gone (a bundle retract
 * deletes the meta row outright). The REFUSED wording names the miss and
 * those causes — never a takeover as fact (#2950). A NO-MATCH release also
 * matched no row, but its CAS carries the index-status filter — the miss may
 * be a re-ingested row whose claim is still ours, or a row a bundle retract
 * deleted — so it names the miss instead of attributing a cause (#2945). A
 * PROBE-FAILED release could not gather even the legacy-claim evidence: the
 * probe could not run, so the cause is unknown (#2949). A release with NO
 * TOKEN was never attempted: nothing was written and nothing was lost
 * (#2632). An UNEXECUTABLE release (the query threw) leaves the write state
 * unknown; the dataprep failure that triggered the cycle is NOT the cause of
 * a failed release, and the log must not blame it for one. The LEGACY answer
 * is the probe's finding AS OF ITS READ: between the CAS miss and the probe
 * a new-lease replica may have taken the row, so the persisted outcome words
 * it as of the probe, never as a fact about who drains the row now.
 */
const RELEASE_STATES = {
  landed: { outcome: '', reason: '' },
  refused: {
    outcome:
      'the release was refused (the CAS matched no row — the lease was lost, the claim was cleared, the row was re-ingested, or the row is gone)',
    reason:
      'the CAS matched no row — the lease was lost, the claim was cleared, the row was re-ingested, or the row is gone'
  },
  probe_failed: {
    outcome: 'the release was refused (the legacy-claim probe could not run — the cause is unknown)',
    reason: 'the legacy-claim probe could not run — the cause is unknown'
  },
  legacy: {
    outcome:
      'the release was refused (a legacy pre-lease claim held the row at the probe — it re-arms at the stale cutoff)',
    reason: 'a legacy pre-lease claim holds the row, it re-arms at the stale cutoff'
  },
  no_match: {
    outcome:
      'the release was refused (the CAS matched no row — the lease was lost, the row was re-ingested, or the row is gone)',
    reason: 'the CAS matched no row — the lease was lost, the row was re-ingested, or the row is gone'
  },
  unknown: {
    outcome: 'the claim release could not be executed, or its write state is unknown (a lost attempt may have landed)',
    // TWO producers answer 'unknown' (#1545 review): the query that THREW
    // (never executed — #2598: not a lost lease, the owner is unknown, not
    // another replica), and a CAS miss that follows a connection-class
    // failure on the SAME call (the write may have LANDED on the lost
    // attempt — in which case OUR OWN write cleared the claim). Neither
    // producer can attribute a cause, so the wording names the uncertainty
    // and the bucket stays neutral: never a claimed loss, never a claimed
    // takeover.
    reason: 'the write state is unknown (it may not have executed, or a lost attempt may have landed)'
  },
  no_token: {
    outcome: 'the claim release could not be attempted (no lease token — the write was never attempted)',
    reason: 'no lease token — the release was never attempted'
  }
};

/**
 * What the release did, in the operator-facing words.
 * @param {ReleaseState} release
 * @returns {string} the outcome (empty when the release landed)
 */
function releaseOutcome(release) {
  return RELEASE_STATES[release].outcome;
}

/**
 * WHY a release did not land — the parenthetical the container log states.
 * @param {ReleaseState} release
 * @returns {string} the reason (empty when the release landed)
 */
function releaseLossReason(release) {
  return RELEASE_STATES[release].reason;
}

/**
 * The LOSS-CLASS buckets, stated ONCE: the counter bucket a release state
 * maps to at EVERY site that counts it — one release state, one dashboard
 * bucket (#2956). Both consumers (deferralBucket below, _releaseAndCount)
 * read this map, so a new release state threads its bucket in one place.
 *
 * The names name what HAPPENED, not an attributed cause: a REFUSED release
 * matched no row, and the miss's causes are wider than a lost lease (the
 * claim was cleared by a stale-cutoff re-arm, the row was re-ingested, a
 * bundle retract deleted it) — 'lease_lost' claimed one cause as the fact
 * and filed retracts and re-arms as lease losses on the dashboards
 * (#2956). A PROBE-FAILED release is a miss whose cause is unknown (the
 * legacy probe could not run) — one bucket at both sites, instead of the
 * cycle's outcome here and 'lease_lost' there. An UNKNOWN release answers
 * with no cause at all: either the query threw (never executed — #2598) or
 * a CAS miss followed a connection-class failure on the same call (the
 * write may have landed on the lost attempt) — the bucket stays neutral
 * for both. LEGACY keeps its own bucket (#2932).
 *
 * The two sites keep their own rules only for the states that are NOT loss
 * classes: a LANDED release and a NO-TOKEN one (never attempted — its own
 * bucket per site), and _releaseAndCount's catch (an unexecutable release
 * keeps the cycle's own outcome there). A state absent from the map falls
 * to each site's default ('release_unknown' in deferralBucket — an
 * unmapped state claims no cause; the cycle's own outcome in
 * _releaseAndCount). The one KNOWN unmapped loss-class state is NO-MATCH:
 * only the re-index reset's release carries the index-status filter, no
 * deferral site does, and the reset counts the miss under its cycle's own
 * outcome — a deliberate site divergence (the miss is the failure's own
 * shape there), not an oversight; give no_match a row if a second site
 * ever reaches it.
 */
const RELEASE_LOSS_BUCKETS = {
  refused: 'release_refused',
  probe_failed: 'release_probe_failed',
  legacy: 'legacy_claim',
  unknown: 'release_unknown'
};

/**
 * The counter bucket for a DEFERRAL site whose release did not land.
 *
 * A REFUSED release matched no row — the defer did not land, whatever the
 * cause (see RELEASE_STATES): the miss is the fact, and the site's own
 * bucket would hide it. A release with
 * NO lease token was never attempted: nothing was written, no lease was
 * lost, and the defer did NOT land either — so it gets its own bucket
 * rather than the site's (which means "the park landed") and rather than
 * 'lease_lost' (which would claim a loss that never happened) (#2632). A
 * release blocked by a LEGACY pre-lease claim did make its attempt on a row
 * nobody took: no lease was lost either, and the row re-arms at the stale
 * cutoff — its own bucket, for the same reason (#2932).
 *
 * An UNEXECUTABLE release (the query threw) has an unknown write state —
 * its own bucket, never a lost lease (#2598); the same neutral bucket
 * covers the miss-after-lost-ack producer (#1545 review), whose claim may
 * have been cleared by our own landed write. A PROBE-FAILED release is a
 * miss whose cause is
 * unknown — the same bucket here and at the drain's error sites (#2956). A
 * NO-MATCH release never reaches this table: only the re-index reset's
 * release carries the index-status filter, and no deferral site does. An
 * unmapped state (no_match included, should it ever arrive) falls to
 * 'release_unknown' — an unattributable bucket, never a claimed cause.
 *
 * @param {ReleaseState} release
 * @param {string} ownBucket the site's own bucket ('deferred' / 'deferred_live')
 * @returns {string} the bucket the cycle is counted under
 */
function deferralBucket(release, ownBucket) {
  if (release === 'no_token') return 'release_not_attempted';
  if (release === 'landed') return ownBucket;
  return RELEASE_LOSS_BUCKETS[release] || 'release_unknown';
}

/**
 * Release a DEFERRAL site's claim, COUNT the cycle under what the release
 * really did, and answer whether the defer landed.
 *
 * One shape for the deferral sites: a throwing release leaves the write's
 * state unknown, and the counter states what HAPPENED (see deferralBucket) —
 * a refused release did not defer the row, a token-less one was never
 * attempted, and counting either as the site's own bucket would hide it.
 *
 * The patch also UN-COUNTS the claim-stamped attempt: a defer consumed NO
 * kick, and the poison-pill reaper (>= OKF_INGEST_WORKER_MAX_CLAIMS real
 * attempts) must not dead-letter a healthy row deferred cycle after cycle
 * while its ingest is running. job.ingest_attempts is the POST-stamp value
 * (both claim strategies stamp before the job is returned), floored at 0;
 * the write rides the lease-token CAS, so it lands only while the row still
 * carries this lane's claim — on a refused release nothing is written and
 * the count is left to the owner that took the row.
 *
 * @param {object} db
 * @param {object} job the claimed row (its lease token is the release's CAS)
 * @param {string} conceptId
 * @param {object} patch the defer's patch (the attempt un-count is added here)
 * @param {string} ownBucket the site's bucket when the defer LANDED
 * @returns {Promise<{release: ReleaseState, landed: boolean}>}
 */
async function _releaseDeferralAndCount(db, job, conceptId, patch, ownBucket) {
  let release = 'unknown'; // a throwing release leaves the write's state unknown
  try {
    release = await _releaseClaim(
      db,
      job.repo_id,
      conceptId,
      job.worker_claimed_by,
      // The 429 path's _unclaimAttempt decrements the same way.
      { ...patch, ingest_attempts: Math.max((job.ingest_attempts || 1) - 1, 0) }
    );
  } catch {
    /* best-effort */
  }
  recordJob(deferralBucket(release, ownBucket), job.repo_id);
  return { release, landed: release === 'landed' };
}

/**
 * Release the claim and COUNT the cycle under the outcome it really had.
 *
 * The counter states what HAPPENED, like the log: a REFUSED release (the
 * CAS matched no row) did not do what the cycle
 * was about to record, and counting it as that would hide the loss. Its
 * bucket names the MISS ('release_refused') — the miss's causes are wider
 * than a lost lease (#2956). A PROBE-FAILED release is a miss whose cause
 * is unknown: the same bucket the deferral sites count it under, instead
 * of the cycle's outcome here and 'lease_lost' there (#2956). A release
 * that could not be EXECUTED (an ArangoDB outage — the query threw)
 * leaves the write's state UNKNOWN: that is not a lost lease, and counting
 * it as one would mask the outage as a lease loss. A release with NO lease
 * token was never attempted at all: no lease was lost and no write
 * happened, so counting it as a loss would claim a lease loss that never
 * occurred (#2632). The cycle keeps its own outcome in both of those cases.
 *
 * @param {object} db
 * @param {string} repoId
 * @param {string} conceptId
 * @param {{instance: string, nonce: string}} owner the lease token
 * @param {string} outcome the cycle's own outcome bucket
 * @param {object} [patch] the release's patch
 * @returns {Promise<ReleaseState>} what the release did
 */
async function _releaseAndCount(db, repoId, conceptId, owner, outcome, patch = {}) {
  try {
    const release = await _releaseClaim(db, repoId, conceptId, owner, patch);
    recordJob(RELEASE_LOSS_BUCKETS[release] || outcome, repoId);
    return release;
  } catch (err) {
    // The write's state is unknown (an outage) — the cycle keeps its outcome.
    // The failure is NOT swallowed: every drain failure reaches the log.
    logger.error('Ingest worker: the claim release could not be executed (the write state is unknown)', {
      repo_id: repoId,
      concept_id: conceptId,
      error: err && err.message
    });
    recordJob(outcome, repoId);
    return 'unknown';
  }
}

/**
 * The claim stamp counted the attempt, but the kick was REFUSED (dataprep
 * 429) — no ingest work happened. Un-count it while clearing the claim, so
 * the poison-pill reaper (>= OKF_INGEST_WORKER_MAX_CLAIMS REAL attempts)
 * cannot dead-letter healthy rows that merely bounced off a busy slot under
 * routine cross-repo contention. The write races NON-worker meta writers
 * (user-triggered repo/lifecycle ops on the same row) — it is NOT
 * single-writer, which is why the CAS + retry below exist. Both claim
 * strategies now guarantee a
 * returned job's attempt was STAMPED (fifo refuses the claim on a failed
 * stamp; fair stamps inside the fused statement), so this decrement always
 * un-counts a real increment — never a bare 0-row. The decrement happens
 * ONLY when the CAS matches (the row still carries this lane's claim). On a
 * CAS miss the claim is already gone and the counter may keep the +1 (a
 * writer that releases a claim without resetting the counter does not
 * reconcile it) — with the release-side legacy exception: a miss can also
 * mean a nonce-less pre-lease claim still holds the row, which no
 * lease-conditional un-count can ever match (see _releaseClaim's probe).
 *
 * The CAS carries the LEASE TOKEN as well as the claim value: the claim
 * value alone cannot tell two replicas apart — a released row re-stamped in
 * the same millisecond carries the SAME timestamp, and the old owner's
 * un-count would then clear the new owner's claim (ADR agentic-017 D7).
 */
async function _unclaimAttempt(db, repoId, conceptId, claimedAt, owner) {
  // The one invariant the JSDoc above does not carry: a CAS match on NOTHING
  // is a designed outcome (the claim was reset/reclaimed), which is why both
  // retryable classes are safe — a losing write can never clear a foreign
  // claim or double-decrement.
  if (claimedAt == null || !owner || !owner.nonce) {
    // Fail CLOSED: without the stamped claim value the CAS cannot be
    // expressed, and an unguarded write could clear a foreign claim (the
    // graph-missing reset requeues rows while lanes hold fresh claims).
    logger.error('Ingest worker: 429 unclaim skipped — stamped claim value unknown (ghost claim until staleness)', {
      repo_id: repoId,
      concept_id: conceptId
    });
    return;
  }
  const maxAttempts = CLAIM_RETRY_ATTEMPTS;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await db.query(
        aql`
        FOR m IN okf_concepts_meta
          FILTER m.repo_id == ${repoId} AND m.concept_id == ${conceptId}
          FILTER m.worker_claimed_at == ${claimedAt}
          FILTER m.worker_claimed_by != null AND m.worker_claimed_by.nonce == ${owner.nonce}
          UPDATE m WITH {
            worker_claimed_at: null,
            worker_claimed_by: null,
            // AQL's MAX takes ONE array argument — MAX(a, b) is a parse
            // error, not a two-argument maximum.
            ingest_attempts: MAX([(m.ingest_attempts == null ? 0 : m.ingest_attempts) - 1, 0])
          } IN okf_concepts_meta
          RETURN OLD._key
      `,
        {}
      );
      if ((await result.all()).length === 0) {
        // Designed outcome (see above) — surfaced so a strategy that ever
        // returns a stale claim value is visible at once. A LEGACY pre-lease
        // claim is the same miss with a different cause: the row's claim
        // predates the nonce scheme, so this nonce-conditional un-count
        // could never match it — the claim is NOT gone, and the log says so
        // instead of claiming a release that never happened (#2932).
        // null (the probe could not run) falls to the default line on
        // purpose: the miss is a designed outcome either way, and the
        // probe's hedge warn above carries the uncertainty.
        const legacy = await _probeLegacyClaim(db, repoId, conceptId, 'the miss is answered as released/reclaimed');
        logger.warn(
          legacy
            ? 'Ingest worker: 429 unclaim matched nothing — a legacy pre-lease claim (no lease token) holds the row; it re-arms at the stale cutoff'
            : 'Ingest worker: 429 unclaim matched nothing — claim already released/reclaimed',
          {
            repo_id: repoId,
            concept_id: conceptId
          }
        );
      }
      return;
    } catch (err) {
      if (!isTransientWriteFault(err)) {
        // Not a conflict and not a connection failure (parse error, auth…) —
        // a deterministic fault no retry can fix. Surface it: the claim
        // stays stamped until staleness (the fair pick starves this repo
        // meanwhile) and ingest_attempts stays +1, so repeated losses can
        // dead-letter the row via the poison-pill reaper.
        logger.error('Ingest worker: 429 unclaim failed — ghost claim until staleness', {
          repo_id: repoId,
          concept_id: conceptId,
          error: err.message,
          error_num: err.errorNum
        });
        return;
      }
      if (attempt === maxAttempts) {
        logger.error('Ingest worker: 429 unclaim lost every retry — ghost claim until staleness', {
          repo_id: repoId,
          concept_id: conceptId,
          attempts: maxAttempts,
          error: err.message,
          error_num: err.errorNum
        });
      } else {
        logger.warn('Ingest worker: 429 unclaim transient failure — retrying', {
          repo_id: repoId,
          concept_id: conceptId,
          attempt,
          failure: isArangoConflict(err) ? 'conflict' : 'connection',
          error: err.message
        });
        // Linear + jittered backoff (the db-connection-service idiom:
        // 500 × attempt), jitter ≤25% so lanes losing against the same bulk
        // writer do not retry in lockstep.
        await sleepMs(claimRetryDelayMs(attempt));
      }
    }
  }
}

/** FAIR CLAIM (spec #1020 §5.2, strategy OKF_CLAIM_STRATEGY=fair) — the
 * cross-repo-starvation remediation. One FUSED statement does repo selection,
 * row selection AND the claim stamp as a single all-or-nothing transaction:
 *
 *   1. Repo pick: least IN-FLIGHT first (claimed rows within the job window),
 *      oldest head as tiebreak — a newly armed small repo is picked as soon as
 *      any big repo's in-flight count exceeds it. Per-repo cap enforced here
 *      (OKF_REPO_INGEST_CAP, 0 = unlimited).
 *   2. Row pick: the repo's oldest CLAIMABLE parsed row (unclaimed / stale
 *      claim / backoff expired).
 *   3. Claim stamp in the same statement.
 *
 * ATOMICITY (§5.1): one AQL query = one implicit transaction. On the RocksDB
 * engine a concurrent write to the same document raises error 1200 which
 * ABORTS THE LOSER'S ENTIRE QUERY (nothing written) — so the read+write here
 * is a correct CAS across processes; the loser retries on a fresh snapshot.
 * This is what makes multi-worker scale-out safe (the in-process mutex stays,
 * redundant-but-harmless in this mode). */
async function claimNextJobFair(db) {
  const cap = repoIngestCap();
  // The LEASE OWNER of the claim IN FLIGHT, minted per attempt (the 1200
  // retry below re-mints): held outside `run` so the lost-ack adopt probe
  // (#1551) can name the stamp the failed attempt may have left on the row.
  // ONE owner variable for the claim in flight, re-minted by the single
  // retry below — the loop's one catch owns the whole classification, so
  // both attempts share the same 1200 / connection / else dispatch
  // (simplify review: the nested catch duplicated it).
  let owner = newLeaseToken();
  const run = async (token) => {
    // The LEASE OWNER rides the argument (ADR agentic-017 D7): the fused
    // UPDATE below stamps it with the claim, so the release writes stay
    // conditional on still holding the row. Re-minted per attempt — the
    // 1200 retry passes a fresh token.
    const rows = await (
      await db.query(aql`
      // Per-row staleness (issue #2005): each row is judged against its OWN
      // window — see rowStaleCutoffAql. No shared timeout LET any more.
      // WORKFLOW GATE (same as fifo): only repos whose RAG drain is armed.
      LET armed = (
        FOR r IN okf_repositories
          FILTER r.rag_drain_active == true AND r.deleted_at == null
          RETURN r.repo_id
      )
      // Repo selection: least in-flight first, oldest head as tiebreak,
      // per-repo cap (${cap} = 0 → unlimited). depth = the repo's whole
      // parsed backlog (observability, spec §5.7). claimable = rows this
      // lane could actually take RIGHT NOW — REVIEW FIX #7: without it a
      // repo whose every parsed row is in-flight can win the pick and then
      // yield cand == null, idling ALL lanes while other armed repos have
      // claimable rows (self-inflicted starvation in the fairness strategy).
      LET pick = FIRST(
        FOR m IN okf_concepts_meta
          FILTER m.index_status == 'parsed' AND m.repo_id IN armed
          FILTER m.next_attempt_after == null OR DATE_TIMESTAMP(m.next_attempt_after) <= DATE_NOW()
          COLLECT r = m.repo_id AGGREGATE
            inFlight = SUM((m.worker_claimed_at != null && DATE_TIMESTAMP(m.worker_claimed_at) >= ${rowStaleCutoffAql('m')}) ? 1 : 0),
            claimable = SUM((m.worker_claimed_at == null || DATE_TIMESTAMP(m.worker_claimed_at) < ${rowStaleCutoffAql('m')}) ? 1 : 0),
            oldest = MIN(m.updated_at),
            depth = COUNT()
          FILTER claimable > 0
          FILTER ${cap} <= 0 OR inFlight < ${cap}
          SORT inFlight ASC, oldest ASC
          LIMIT 1
          RETURN { repo: r, in_flight: inFlight, queue_depth: depth }
      )
      FILTER pick != null
      // Row claim inside the winning repo: oldest claimable row.
      LET cand = FIRST(
        FOR m IN okf_concepts_meta
          FILTER m.repo_id == pick.repo AND m.index_status == 'parsed'
          FILTER ${leaseLostAql('m')}
          FILTER m.next_attempt_after == null OR DATE_TIMESTAMP(m.next_attempt_after) <= DATE_NOW()
          SORT m.updated_at ASC
          LIMIT 1
          RETURN m
      )
      FILTER cand != null
      // The stamp carries the DB clock; KEEP(NEW, …) puts the exact stamped
      // value on the job — the 429 unclaim CASes on it. The LEASE OWNER
      // rides along (ADR agentic-017 D7) so the release writes can be
      // conditional on still holding the row.
      UPDATE cand WITH {
        worker_claimed_at: DATE_ISO8601(DATE_NOW()),
        worker_claimed_by: { instance: ${token.instance}, nonce: ${token.nonce} },
        ingest_attempts: (cand.ingest_attempts == null ? 0 : cand.ingest_attempts) + 1
      } IN okf_concepts_meta
      RETURN {
        // The job carries the POST-stamp claim value (the 429 unclaim
        // CASes on it): KEEP(NEW, CLAIM_KEEP_FIELDS) projects it from the
        // stamped row. The FIFO lane mirrors the stamp's RETURN instead (see
        // claimNextJob).
        job: MERGE(KEEP(NEW, ${CLAIM_KEEP_FIELDS}), {
          was_stale_reclaim: cand.worker_claimed_at != null
        }),
        repo_in_flight: pick.in_flight,
        repo_queue_depth: pick.queue_depth,
        claim_wait_ms: DATE_NOW() - DATE_TIMESTAMP(NEW.updated_at)
      }
    `)
    ).all();
    return rows[0] || null;
  };
  // The lost-ack adopt (#1551): shared by BOTH fused-statement attempts —
  // the first and the 1200 retry — so a commit whose ack died on either arm
  // is recognized by its nonce and adopted instead of ghosting.
  // COST (fixed by #3392): the probe is UNSCOPED (the statement's snapshot
  // aborted with the ack, so the row is unknown) and probes by the nonce
  // alone — the persistent index on worker_claimed_by.nonce (sparse; the
  // migrate tier owns it) serves the equality filter, so a lost ack no
  // longer full-scans the collection inside the serialized claim gate.
  const adoptOrThrow = async (token, cause) => {
    const adopted = await _adoptOwnStamp(db, token);
    if (!adopted) throw cause;
    logger.info('Ingest worker: fair claim recovered after a lost ack — adopting this claim', {
      repo_id: adopted.repo_id,
      concept_id: adopted.concept_id
    });
    // The pre-stamp claim state is unknowable here (the statement's own
    // snapshot aborted with the ack), so was_stale_reclaim answers TRUE —
    // the conservative side: it only ADDS the stale-reclaim liveness
    // probe before the retract, never skips one.
    return Object.assign({}, adopted, { was_stale_reclaim: true });
  };
  for (let attempt = 1; ; attempt++) {
    let out;
    try {
      out = await run(owner);
    } catch (err) {
      if (err && err.errorNum === 1200 && attempt === 1) {
        // Write-write conflict: another WORKER claimed the same head row
        // between our snapshot and the UPDATE. Nothing was written (the
        // loser's whole query aborted) — retry ONCE on the fresh snapshot;
        // a second collision waits for the next poll (another lane's cycle
        // will have advanced the queue by then).
        logger.warn('Ingest worker: fair claim write-conflict (1200) — retrying on fresh snapshot', {
          error: err.message
        });
        owner = newLeaseToken();
        continue;
      }
      if (isConnectionError(err)) {
        // #1551 — the LOST ACK: the fused statement may have COMMITTED (the
        // row carries THIS claim's nonce and the fresh stamp) while its
        // response never came back. Throwing the error away would leave the
        // ghost claim: in-flight in the claim scans for a full window, owned
        // by nobody, carrying a phantom attempt. The nonce names the claim —
        // re-read by our own token and adopt the landed job instead.
        return await adoptOrThrow(owner, err);
      }
      throw err;
    }
    if (!out) return null;
    logger.info('Ingest worker: fair claim', {
      strategy: 'fair',
      repo_id: out.job.repo_id,
      concept_id: out.job.concept_id,
      repo_in_flight: out.repo_in_flight,
      repo_queue_depth: out.repo_queue_depth,
      claim_wait_ms: out.claim_wait_ms
    });
    return out.job;
  }
}

/** Refresh the repo's rag_ingestion progress record (best-effort). Called
 * after every terminal concept state while the drain is armed. When the repo
 * has no parsed rows left, the record completes ('failed' wins over
 * 'completed' — a failed concept must be re-ingested before the mint's
 * all-indexed gate will ever pass). */
async function _refreshRagIngestion(db, repoId) {
  try {
    const [parsed, indexed, failed] = await Promise.all([
      conceptMetaService.countByIndexStatus(repoId, 'parsed'),
      conceptMetaService.countByIndexStatus(repoId, 'indexed'),
      conceptMetaService.countByIndexStatus(repoId, 'failed')
    ]);
    if (parsed > 0) {
      // ARANGODB GOTCHA (live-caught 2026-09-12, David's 0/997 card): update()
      // keys are LITERAL attribute names — a dotted key like
      // 'rag_ingestion.concepts_done' is stored as a FLAT attribute with that
      // exact name, NOT as a nested path. Every progress refresh was landing
      // in invisible flat attributes while the nested record the dashboard
      // reads stayed at concepts_done: 0. MERGE the nested object server-side.
      //
      // FUSED CHECK+WRITE (spec #1020 §5.4 race 3): the previous shape was
      // document-read → JS guard → update — a TOCTOU gap where a mid-drain
      // retract could disarm the repo between the read and the write, and
      // this late refresh then resurrected 'draining' over the honest
      // 'cancelled' record (the documented Bali wedge). One conditional
      // statement checks rag_drain_active AND writes in the same transaction:
      // a disarmed repo matches ZERO rows → nothing is written, ever.
      //
      // QUEUE CONTEXT (spec #1020 §5.7/G-8): the starvation incident was
      // invisible because nothing recorded "repo X waits among M armed
      // repos". One aggregate query per refresh (in-flight rows of THIS repo
      // + armed-repo count) rides into the record; the dashboard renders it.
      // queue: null when the aggregate fails — the key is ALWAYS written
      // (complete-fresh-record rule: no stale leakage between drains).
      let queue = null;
      try {
        const qctx = await (
          await db.query(aql`
          LET inflight = COUNT(
            FOR m IN okf_concepts_meta
              FILTER m.repo_id == ${repoId} AND m.index_status == 'parsed'
                AND m.worker_claimed_at != null
                AND DATE_TIMESTAMP(m.worker_claimed_at) >= ${rowStaleCutoffAql('m')}
              RETURN 1
          )
          LET armed = COUNT(
            FOR rr IN okf_repositories
              FILTER rr.rag_drain_active == true AND rr.deleted_at == null
              RETURN 1
          )
          RETURN { in_flight: inflight, armed_repos: armed }
        `)
        ).all();
        if (qctx[0]) queue = { parsed, in_flight: qctx[0].in_flight, armed_repos: qctx[0].armed_repos };
      } catch {
        /* queue context is best-effort — never block the progress write */
      }
      _repoQueueDepth.set(repoId, parsed); // §5.7 gauge feed
      await db.query(aql`
      FOR r IN okf_repositories
        FILTER r._key == ${repoId} AND r.rag_drain_active == true
        UPDATE r WITH {
          rag_ingestion: MERGE(r.rag_ingestion || {}, {
            status: 'draining',
            concepts_done: ${indexed},
            concepts_total: ${indexed + parsed + failed},
            error: null,
            queue: ${queue}
          })
        } IN okf_repositories
      `);
      return;
    }
    // No parsed rows — the drain reached its end state. SETTLE UNCONDITIONALLY
    // (P0 wedge, David 2026-09-09: "having it fail and stall silently is NOT
    // ACCEPTABLE"). A partial failure used to stop HERE — record-only, drain
    // still armed, worker exits, no settle ever fires → rag_ingestion stuck
    // 'draining', rag_drain_active stuck true, retract impossible (it needs
    // ingested_at), repo bricked for re-ingest (Kenya v9). Now every terminal
    // state settles: promote + serving flags via _settleIngest (which also
    // finalizes the rag_ingestion record), then the record is augmented with
    // the FAILED concept ids so the state is honest AND recoverable — the
    // designed loop (retract → ingest) requeues everything for a full re-drain.
    // A repo deleted (or never created) mid-drain must NOT throw: the drain has
    // nothing left to settle, and an unhandled 404 here surfaced to the caller
    // as a 500 (live 2026-10-12, Bali under a publish storm: three publishes in
    // 8s each requeuing 1001 meta rows, and the version switch removed docs the
    // drain was still resolving). Same guard shape as edge-service
    // graphNameForRepo and concept-meta-service patchConceptMeta.
    let repo = null;
    try {
      repo = await db.collection('okf_repositories').document(repoId);
    } catch (err) {
      if (!(err && (err.code === 404 || err.errorNum === 1204 || err.statusCode === 404))) throw err;
      logger.warn('ingest drain: repo doc vanished mid-drain; nothing to settle', {
        repo_id: repoId
      });
      return;
    }
    if (!repo || !repo.rag_drain_active) return; // disarmed / already settled
    const lifecycleService = composition.lifecycleService;
    await lifecycleService._settleIngest(repo, { sub: 'okf-worker' });
    // _settleIngest OWNS the terminal rag_ingestion record (status, finished_at,
    // failed_concepts, error — written from live counts). The legacy failed-only
    // annotation that used to run here re-patched the record from the STALE
    // pre-settle `repo` snapshot and resurrected status 'draining' over the
    // settled record (probe-verified 2026-09-13) — removed; the warn + log
    // mirror below keep the failure VISIBLE without corrupting the record.
    if (failed > 0) {
      writeBundleIngestionLog(
        repoId,
        'repo',
        'WARN',
        'System',
        'Drain finished with failures (serving partial): ' + failed + ' concept(s) failed to index — re-ingest them'
      );
      logger.warn('Ingest worker: drain finished with FAILED concepts — settled, serving partial', {
        repo_id: repoId,
        failed
      });
    }
  } catch (err) {
    logger.warn('Ingest worker: rag_ingestion refresh failed (non-fatal)', { repo_id: repoId, error: err.message });
    writeBundleIngestionLog(repoId, 'repo', 'WARN', 'System', 'rag_ingestion progress refresh failed: ' + err.message);
  }
}

/** Terminal-state poll of ONE concept — the okf-server concept-status callback
 * (dataprep → okf-server) transitions the meta row to 'indexed' | 'failed'.
 * The worker waits for that; a vanished/retracted concept is 'vanished'.
 * windowMs = the concept's wait window (§5.9: size-adaptive, default the
 * flat JOB_TIMEOUT_MS). */
async function waitForTerminal(db, repoId, conceptId, windowMs) {
  const deadline = Date.now() + (windowMs || JOB_TIMEOUT_MS());
  for (;;) {
    // Read FIRST, sleep after (review !622 wave 2, #78660): the completion
    // callback often lands before this poll starts — sleeping before the
    // first read paid one full JOB_POLL_MS per concept for nothing
    // (~1000×5s ≈ 83 min of pure added latency on a 1000-concept drain).
    const rows = await (
      await db.query(aql`
      FOR m IN okf_concepts_meta FILTER m.repo_id == ${repoId} AND m.concept_id == ${conceptId}
        RETURN KEEP(m, ['index_status', 'last_error', 'chunk_count'])
    `)
    ).all();
    const row = rows[0];
    if (!row) return { status: 'vanished', chunk_count: 0 }; // removed mid-drain
    if (row.index_status === 'indexed') return { status: 'Ingested', chunk_count: (row && row.chunk_count) || 0 };
    if (row.index_status === 'failed')
      return {
        status: 'Ingestion Error',
        chunk_count: (row && row.chunk_count) || 0,
        last_error: row.last_error || null
      };
    if (Date.now() > deadline) return { status: 'timeout', chunk_count: 0 };
    await new Promise((r) => setTimeout(r, JOB_POLL_MS()));
  }
}

// Bundle-ingestion-log mirror (Story 4.8-amend ingestion_log visibility fix,
// David's 3rd-time directive, 2026-08-20): dataprep's _write_ingestion_log
// keys log entries on file_id=concept_id (no per-concept files doc exists for
// content-only chunking) — those entries are NOT visible in the UI's
// FileDetailsDialog, which only shows logs keyed on a real files doc. The
// worker's mirror posts ingestion-log entries to doc-repo keyed on the BUNDLE
// ZIP's file_id, with the concept_id embedded in the message — the UI's
// bundle-zip panel then shows the per-concept ingest progress (Started /
// Ingested / Ingestion Error).
// The bundle id: per-concept verdict sites carry the EXACT doc the drain
// belongs to (the job's bundle_file_id, #1721) — no resolution at all, so
// the per-write doc-repo GET the resolution paid (#1772) is gone where it
// mattered. Only the sites WITHOUT the drain's bundle id resolve FRESH per
// call — the repo-level warnings (drain-settle, progress-refresh, the
// cycle-failure sweep) and the reaper/deleted-repo dead-letters (their
// scans project no bundle_file_id) — one cheap doc-repo GET each (the
// lookup dataprep itself does per log write). No process-lifetime
// cache: a cached "first answer" outlives re-imports, and keeping it
// coherent needs an invalidation protocol every bundle-store site must
// remember (the stale doc then receives the drain's verdicts and never
// leaves 'Pending' — the #1709 symptom). Resolving per call leaves nothing
// to invalidate, so a new bundle-store site cannot reintroduce the bug by
// forgetting a call.

async function getBundleFileId(repoId) {
  // The bundle zip is the only doc-repo artifact with is_bundle=true for the repo.
  // Doc-repo returns { data: [...], pagination: {...} } (no `items`/`files` key).
  const resp = await authedAxios.get(
    `${config.documentRepository.url}/api/files?repo_id=${encodeURIComponent(repoId)}&is_bundle=true&limit=1`
  );
  const body = resp && resp.data;
  const items = Array.isArray(body) ? body : (body && (body.data || body.items || body.files)) || [];
  const bundle = items[0];
  if (!bundle || !bundle.file_id) {
    throw new Error(`Bundle zip not found in doc-repo for repo_id=${repoId}`);
  }
  return bundle.file_id;
}

/** Best-effort ingestion-log mirror — never fatal to the worker (a doc-repo
 * hiccup must not block chunking). Errors are logged + swallowed.
 * bundleFileId — when the caller knows the drain's exact bundle doc
 * (job.bundle_file_id, #1721) it is used as-is; absent, the repo's newest
 * bundle doc is resolved fresh (the repo-level fallback above). */
async function writeBundleIngestionLog(repoId, conceptId, level, stage, message, bundleFileId) {
  try {
    const targetBundleFileId = bundleFileId || (await getBundleFileId(repoId));
    await authedAxios.post(
      `${config.documentRepository.url}/api/files/${encodeURIComponent(targetBundleFileId)}/ingestion-log`,
      { level, stage, message: `[${conceptId}] ${message}` },
      { timeout: 10000 }
    );
  } catch (err) {
    // Winston console formatter STRIPS metadata fields — the diagnosis
    // (status + body) must live IN the message string or the failure is
    // invisible in logs (live-caught: "mirror failed" with no cause).
    const status = err && err.response && err.response.status;
    const body = err && err.response && err.response.data ? JSON.stringify(err.response.data).substring(0, 200) : '';
    logger.warn(
      `Bundle ingestion-log mirror failed (non-fatal): [${repoId}/${conceptId}] ` +
        `status=${status || 'n/a'} err=${err.message}${body ? ' body=' + body : ''}`
    );
  }
}

/**
 * Drain ONE concept awaiting chunking (content-only, Story 4.8-amend). The job
 * is an okf_concepts_meta row at index_status='parsed'. The worker POSTs the
 * concept's markdown DIRECTLY to dataprep (no doc-repo files doc — the bundle
 * zip is the only doc-repo artifact); dataprep's completion callback routes to
 * the okf-server concept-status endpoint, which transitions the meta row to
 * 'indexed'/'failed' + writes the concept's edges. The worker waits for that.
 * Returns the outcome: 'ingested' | 'failed' | 'busy' | 'error' | 'timeout'.
 */
async function _processOneJob() {
  if (Date.now() < _dataprepBusyUntil) return { outcome: 'idle' }; // 429 lane cool-down (no claim, no kick)
  const db = await getDb();
  const job = await claimNextSerialized(db);
  if (!job) return { outcome: 'idle' };

  // PRE-FLIGHT (2026-09-25, David's directive): jobs are idempotent only when
  // the graph they target is in a consistent state. Two failure modes:
  //   (a) GRAPH MISSING — retract (or a manual graph drop) wiped the graph
  //       between the previous claim and this one. concepts_done is a lie
  //       against an absent graph.
  //   (b) GRAPH EXISTS BUT UNDERPOPULATED — dataprep's ensure-graph on the
  //       first POST of a new drain recreates an empty collection, then the
  //       worker sees "graph exists" and resumes against a stale concepts_done
  //       count from the prior drain (live-caught 2026-09-25: 442 claimed,
  //       3+27 docs in graph). Same liar.
  // Both modes reset the repo's concepts_done + requeue the meta rows, then
  // FALL THROUGH so the next POST ingests this concept into the (re)created
  // graph (case a) or the partial graph (case b). The original dead-letter
  // design comment at :746-749 is preserved for unrelated GRAPH-GONE
  // dead-lettering — this pre-flight is the JOB-CLAIM-TIME analogue.
  const expectedGraph = job.graph_name || `OKF_${job.repo_id}`;
  // G-2 fix (#1022): graphExists is ASYNC — the pre-2026-09-26 code omitted the
  // await, so `!Promise` was always false and this entire reset branch was dead
  // code in production (the jest stub `async () => true` masked it).
  //
  // REVIEW FIX #2 (2026-09-26): the await alone made the reset fire on the
  // ROUTINE fresh-drain path — a repo's graph collections do not exist until
  // dataprep's first kick creates them (and retract drops them before every
  // re-drain), so with N lanes the sibling lanes all saw "graph missing",
  // nulled EACH OTHER's fresh claims, zeroed ingest_attempts, and re-claimed
  // rows already kicked → the duplicate-kick/WS5-retract storm the dedupe
  // guard exists to prevent. The reset is therefore gated on PROGRESS
  // EVIDENCE: a missing graph is the NORMAL state while rag_ingestion has
  // recorded nothing done yet, and is a LIE only once concepts_done > 0
  // (chunks live in that graph — no graph, no chunks). Exactly David's
  // original "concepts_done is a lie against an absent graph" framing.
  const repoDoc = await db
    .collection('okf_repositories')
    .document(job.repo_id)
    .catch(() => null);
  const hasProgress = !!(repoDoc && repoDoc.rag_ingestion && Number(repoDoc.rag_ingestion.concepts_done) > 0);
  const graphMissing = !(await graphLifecycle.graphExists(db, expectedGraph));
  if (graphMissing && hasProgress) {
    logger.warn('[INGEST-WORKER] graph missing mid-drain with recorded progress — resetting drain', {
      repo_id: job.repo_id,
      expected_graph: expectedGraph,
      concept_id: job.concept_id,
      concepts_done: repoDoc.rag_ingestion.concepts_done
    });
    // REVIEW FIX #14: the reset's record write is a FUSED conditional MERGE
    // (same shape as _refreshRagIngestion) — the old unguarded JS
    // read-modify-write could straddle a settle/retract teardown and
    // overwrite the terminal/cancelled record from a stale snapshot. A
    // disarmed repo matches ZERO rows → nothing is written; the meta
    // requeue below is then skipped with it.
    try {
      await db.query(aql`
        FOR r IN okf_repositories
          FILTER r._key == ${job.repo_id} AND r.rag_drain_active == true
          UPDATE r WITH {
            rag_ingestion: MERGE(r.rag_ingestion || {}, {
              concepts_done: 0,
              last_reset_reason: 'graph_missing_at_resume',
              last_reset_at: DATE_ISO8601(DATE_NOW())
            })
          } IN okf_repositories
      `);
    } catch (e) {
      logger.warn('[INGEST-WORKER] reset concepts_done failed', {
        repo_id: job.repo_id,
        err: e.message
      });
    }
    try {
      await db.query(aql`
        FOR m IN okf_concepts_meta
          FILTER m.repo_id == ${job.repo_id} AND m.graph_name == ${expectedGraph}
          // LEASE GUARD: the reset re-queues the whole graph, but it must
          // NOT clear a row another replica still holds a LIVE lease on —
          // that replica is mid-drain, and clearing its claim would let a
          // third lane take the row (ADR agentic-017 D7). A row whose lease
          // has expired (its own window, rowStaleCutoffAql) is fair game.
          FILTER ${leaseLostAql('m')}
          UPDATE m WITH {
            index_status: 'parsed',
            worker_claimed_at: null,
            worker_claimed_by: null,
            ingest_attempts: 0,
            last_error: null,
            next_attempt_after: null
          } IN okf_concepts_meta
      `);
    } catch (e) {
      logger.warn('[INGEST-WORKER] reset meta rows failed', {
        repo_id: job.repo_id,
        expected_graph: expectedGraph,
        err: e.message
      });
    }
    logger.info('[INGEST-WORKER] reset complete; proceeding with recreate + re-ingest', {
      repo_id: job.repo_id,
      expected_graph: expectedGraph
    });
  } else if (graphMissing) {
    // Fresh drain (or re-drain after retract): no recorded progress — the
    // absent graph is EXPECTED until dataprep's first kick ensure-graphs it.
    // Proceed WITHOUT any reset (the review's routine-path fix).
    logger.debug('[INGEST-WORKER] graph not yet created (fresh drain) — proceeding without reset', {
      repo_id: job.repo_id,
      expected_graph: expectedGraph,
      concept_id: job.concept_id
    });
  }

  // REVIEW FIX #8: a row whose park (§5.5 backoff / §5.9 defer) just expired
  // must be liveness-probed BEFORE the WS5 retract — retract_file deletes a
  // STILL-RUNNING task's in-flight chunks without cancelling it, and the
  // re-kick would then fight the live task (429 ping-pong, corrupted
  // output). Alive → extend the park one window, no retract, no re-kick;
  // the task's own callback owns the transition. Dead/unknown → fall
  // through to the normal reclaim path. (Skipped right after a reset — the
  // drain is restarting from zero and a re-kick is the point.)
  if (job.next_attempt_after && !graphMissing) {
    if (await dataprepTaskAlive(job.concept_id)) {
      const extendMs = jobWindowMs(job);
      // The log and the counter state what HAPPENED: a refused release (the
      // CAS matched no row — the cause is not attributable) did not extend the
      // park, and recording it as a defer would hide the loss. A release
      // with NO lease token was never attempted (nothing written, nothing
      // lost, and the park did not extend either): its own bucket, so
      // 'deferred' keeps meaning "the park landed" (#2632).
      const { release, landed: extended } = await _releaseDeferralAndCount(
        db,
        job,
        job.concept_id,
        { next_attempt_after: new Date(Date.now() + extendMs).toISOString() },
        'deferred'
      );
      logger.info(
        extended
          ? 'Ingest worker: expired park re-probed ALIVE — extending defer (no retract/re-kick)'
          : `Ingest worker: expired park re-probed ALIVE — the defer did NOT land (${releaseLossReason(release)})`,
        {
          repo_id: job.repo_id,
          concept_id: job.concept_id,
          extend_ms: extendMs,
          extended
        }
      );
      return { outcome: 'deferred', concept_id: job.concept_id };
    }
  }
  // NOTE: an "underpopulated" pre-flight (graph exists but SOURCE/ENTITY counts
  // < concepts_done) was attempted here (David's directive, 2026-09-25). It
  // RACE-CONDITIONED in production: multiple parallel lanes + the timing gap
  // between dataprep's chunk write and the callback that flips the meta row
  // produced false-positive resets every few seconds, wiping real progress.
  // Removed (2026-09-25). The missing-graph branch above catches the user's
  // actual worry (graph absent); for underpopulated, rely on the existing
  // settle path's doc-count cross-check (see _settleIngest -> promoteGraph).

  return withSpan('okf.ingest.worker.job', async (span) => {
    span.setAttribute('okf.concept_id', job.concept_id);
    span.setAttribute('okf.repo_id', job.repo_id);
    const startedAt = Date.now();
    const conceptId = job.concept_id;
    const fileId = conceptId; // the concept_id is the dataprep fileId (content-keyed)

    // 0b. STALE-RECLAIM LIVENESS PROBE (review 2026-10-15): a row whose previous
    //    claim timed out may still have a LIVE dataprep task — a claim past its
    //    row window (issue #2005: the row's OWN window, not a fleet-wide max)
    //    equals the measured per-concept duration on the contended
    //    GPU, so claim age alone proves nothing. Racing a live task with the
    //    retract+re-POST below duplicates chunks/edges now, and the orphan's
    //    generic-failure path auto-retracts by fileId — deleting the NEW run's
    //    chunks after it reported Ingested. Probe first: alive → release the
    //    claim, park briefly, let the callback (or a later probe) resolve it.
    if (job.was_stale_reclaim) {
      const alive = await dataprepTaskAlive(fileId);
      if (alive) {
        // The counter states what HAPPENED, like the log: a refused release
        // (the CAS matched no row) did not defer this row — the cause is not
        // attributable — and counting it as a defer would hide the loss. A release
        // with NO lease token was never attempted (nothing written, nothing
        // lost, and the row was not deferred): its own bucket (#2632).
        const { release, landed: parked } = await _releaseDeferralAndCount(
          db,
          job,
          conceptId,
          {
            last_worker_error: 'stale-reclaim probe: dataprep task still alive — deferred',
            next_attempt_after: new Date(Date.now() + 60000).toISOString()
          },
          'deferred_live'
        );
        logger.info(
          parked
            ? 'Ingest worker: stale-reclaim probe found a LIVE dataprep task — deferring'
            : `Ingest worker: stale-reclaim probe found a LIVE dataprep task — the defer did NOT land (${releaseLossReason(release)})`,
          { concept_id: conceptId, parked }
        );
        return { outcome: 'deferred_live', concept_id: conceptId };
      }
    }

    // 0. ALWAYS RETRACT (WS5, David, 2026-09-25): idempotent re-ingest.
    //    dataprep "appends, never replaces" — a concept that fails mid-POST
    //    leaves partial chunks behind; the next attempt's POST without a
    //    retract would append a duplicate set (live-caught first-failure
    //    chunk residue). The pre-2026-09 guard key `job.last_good_index_at`
    //    only fired for re-indexed concepts, missing the FIRST-attempt
    //    partial-failure case. Always retract — dataprep's retract is a
    //    no-op when no chunks exist for the fileId (idempotent), so the
    //    cost is one extra HTTP call per concept on the success path.
    //    REVIEW FIX (2026-10-15): a FAILED retract no longer proceeds to the
    //    POST — appending after an unknown retract state is exactly the
    //    duplicate-chunks case this block exists to prevent. Abort instead:
    //    release the claim, park on the kick backoff, retry retract first on
    //    the next claim. dataprep's no-op retract means a healthy dataprep
    //    never lands here; a failure means it is degraded and a blind POST
    //    would race its half-cleared state.
    try {
      await authedAxios.post(
        `${config.dataprep.url}/v1/dataprep/retract_file`,
        { fileId, graphName: job.graph_name || `OKF_${job.repo_id}` },
        { timeout: 30000 }
      );
      if (job.last_good_index_at) {
        logger.info('Ingest worker: re-index retract done (stale chunks cleared)', { concept_id: conceptId });
      }
    } catch (err) {
      const intent = job.last_good_index_at ? 're-index retract' : 'pre-POST retract';
      // The failure reaches the operator surfaces FIRST: the release attempt
      // can stall on an ArangoDB outage, and the drain's directive is that
      // EVERY failure reaches the log — it must not wait behind the release.
      logger.warn(`Ingest worker: ${intent} failed (aborting cycle, will retry): [${conceptId}] ${err.message}`, {
        concept_id: conceptId
      });
      writeBundleIngestionLog(
        job.repo_id,
        conceptId,
        'WARN',
        'System',
        `${intent} failed (aborting cycle, will retry): ` + err.message,
        job.bundle_file_id
      );
      const release = await _releaseAndCount(db, job.repo_id, conceptId, job.worker_claimed_by, 'error', {
        last_worker_error: `${intent} failed: ${err.message}`.slice(0, 500),
        next_attempt_after: nextAttemptAfter(job.ingest_attempts)
      });
      // The release's outcome is a SECOND fact: the container log states it
      // from the release itself (the lost lease, named with the row), and
      // the operator-facing bundle log gets its own row here.
      if (release !== 'landed') {
        writeBundleIngestionLog(job.repo_id, conceptId, 'WARN', 'System', releaseOutcome(release), job.bundle_file_id);
      }
      return { outcome: 'retract_failed', concept_id: conceptId };
    }

    // 1. POST the concept's markdown DIRECTLY to dataprep (content-only).
    //    Re-serialize from the stored meta row (frontmatter + body).
    const conceptMd = markdownFor({ frontmatter: job.frontmatter || {}, body: job.body || '' });
    let kick;
    // NOTE (2026-08-21): the worker no longer mirrors "started"/"completed"
    // System entries — dataprep's own per-stage logs (System/Chunking/
    // Contextualization/Labeling/Graph, prefixed with the concept file name)
    // mirror to the bundle zip directly. The worker mirror remains ONLY for
    // verdicts dataprep cannot report itself: its own POST failures,
    // dataprep-side failure statuses, and drain timeouts.
    try {
      kick = await authedAxios.post(
        `${config.dataprep.url}${config.dataprep.ingestPath}`,
        {
          fileId,
          // The concept's original filename (e.g. 'ecitizen_digital_payments.md')
          // is mirrored into the bundle zip's ingestion log so the bundle's
          // UI Ingestion Log tab is traceable to the source concept file
          // (David's 4th-time directive, 2026-08-20).
          fileName: `${conceptId.replace(/^concepts\//, '')}.md`,
          fileBase64: Buffer.from(conceptMd).toString('base64'),
          fileType: 'text/markdown',
          fileLabels: Array.isArray(job.ingest_labels) ? job.ingest_labels : [],
          graphName: job.graph_name || `OKF_${job.repo_id}`,
          bundleVersion: job.bundle_version != null ? job.bundle_version : null,
          // #1721: the exact bundle doc this concept was ingested from —
          // dataprep mirrors into IT, never into the repo's NEWEST bundle
          // (a concurrent import of the same repo would cross the mirrors).
          // Null on legacy rows → dataprep keeps the newest-doc resolution.
          bundleFileId: job.bundle_file_id != null ? job.bundle_file_id : null,
          conceptId,
          // EXPLICIT callback identity (David, 2026-08-31): born-right graph
          // names carry repo name+version — dataprep must never parse the
          // repo_id out of a name.
          repoId: job.repo_id
        },
        { timeout: 30000 }
      );
    } catch (err) {
      const status = err && err.response && err.response.status;
      if (status === 429) {
        // Dataprep single-flight busy (another drain in flight) — back off to
        // the next poll cycle; never hammer, never transition states.
        // CLAIM CLEAR (reaper-fairness, 2026-09-13): the row was claimed but
        // never kicked — leaving the claim stamped would age it past the
        // reaper's grace window during a saturated multi-hour drain and get
        // the concept dead-lettered as "stuck" while perfectly healthy.
        // Wave-2 review (#78658): the clear also UN-COUNTS the attempt — the
        // claim stamped ingest_attempts+1 but no kick happened, and the
        // poison-pill reaper would dead-letter the row after 8 mere slot-busy
        // bounces.
        // Stamp the lane cool-down BEFORE the unclaim: the unclaim retries
        // can take ~1.5 s — not-yet-started cycles of other lanes must not
        // keep kicking (each 429 of theirs would spawn its own retry loop)
        // while this lane releases. Lanes already mid-cycle still complete
        // their kick — this reduces, not prevents, concurrent retries.
        const cooldownMs = kick429CooldownMs();
        _dataprepBusyUntil = Date.now() + cooldownMs;
        await _unclaimAttempt(db, job.repo_id, conceptId, job.worker_claimed_at, job.worker_claimed_by);
        logger.info('Ingest worker: dataprep busy (429) — lane cooling down', {
          concept_id: conceptId,
          cooldown_ms: cooldownMs
        });
        recordJob('busy', job.repo_id);
        return { outcome: 'busy', concept_id: conceptId };
      }
      // #1259: dataprep's ingest IDEMPOTENCY GUARD (409 'ingest_already_running')
      // is not a rejection — an ingest task for THIS concept is already
      // running (a timed-out wait's re-kick, or the completion race); the
      // live task owns the meta row and its callback settles it. The error
      // path below stamped a false ERROR row and cleared the claim for an
      // immediate re-POST — whose WS5 retract would destroy the live task's
      // in-flight chunks. Defer instead (the expired-park extend's own
      // response to an alive task): release the claim, park one window — the
      // expired-park probe re-extends for as long as the task lives — and
      // write NO error anywhere. Fails closed: any other 409 stays on the
      // error path.
      if (isIngestAlreadyRunning(err, fileId)) {
        const parkMs = jobWindowMs(job);
        // The attempt un-count rides _releaseDeferralAndCount's patch (the
        // refused kick consumed no attempt — same accounting as the 429
        // path's _unclaimAttempt).
        const { release, landed: parked } = await _releaseDeferralAndCount(
          db,
          job,
          conceptId,
          { next_attempt_after: new Date(Date.now() + parkMs).toISOString() },
          'deferred'
        );
        logger.info(
          parked
            ? 'Ingest worker: dataprep 409 already-running — deferred (the live task owns the concept)'
            : `Ingest worker: dataprep 409 already-running — the defer did NOT land (${releaseLossReason(release)})`,
          {
            repo_id: job.repo_id,
            concept_id: conceptId,
            park_ms: parkMs,
            parked
          }
        );
        return { outcome: 'deferred', concept_id: conceptId };
      }
      // 2-9-5 atomicity pass (2026-08-24): TOUCH the row (the patch stamps
      // updated_at) so claimNextJob's SORT updated_at ASC advances to the NEXT
      // concept next cycle — a poison concept must never starve the queue
      // head-of-line. The row stays 'parsed' and is retried on a later cycle.
      // §5.5 kick backoff — REVIEW FIX #3: axios THROWS on every real 4xx/
      // 5xx (default validateStatus), so this catch sees BOTH. Park only a
      // real 5xx (dataprep failing) or a transport error (no response at
      // all); a 4xx is a deterministic rejection — prompt retry preserves
      // the reaper's attempt accounting for it (the "5xx-only" gate in the
      // non-200 branch below is for non-throwing 2xx-shaped bodies only).
      const errStatus = err && err.response && err.response.status;
      const parked = errStatus == null || errStatus >= 500 ? nextAttemptAfter(job.ingest_attempts) : null;
      // DIRECTIVE (David, 2026-09-04): EVERY drain failure reaches the
      // ingestion log — silent catch-and-continue is banned in the drain
      // path. It reaches it BEFORE the release: the release attempt can
      // stall on an ArangoDB outage, and the operator must not wait for it.
      logger.error('Ingest worker: dataprep POST failed', {
        concept_id: conceptId,
        error: err.message
      });
      writeBundleIngestionLog(
        job.repo_id,
        conceptId,
        'ERROR',
        'System',
        'dataprep kick failed: ' + err.message,
        job.bundle_file_id
      );
      const release = await _releaseAndCount(db, job.repo_id, conceptId, job.worker_claimed_by, 'error', {
        last_worker_error: `dataprep POST failed: ${err.message}`.slice(0, 500),
        // CLEAR the claim (live-fixed 2026-09-03): the touch above moves
        // the row to the FIFO BACK, so its legitimate retry is the whole
        // queue away — but the reaper measures claim age. A stale claim
        // on an errored row is NOT a lost drain; returning it to the
        // unclaimed pool lets a lane re-claim it long before the grace
        // window. (Live: 10 healthy rows dead-lettered after dataprep
        // was briefly not-ready at worker start.)
        ...(parked ? { next_attempt_after: parked } : {})
      });
      // The release's outcome is a SECOND fact: the container log states it
      // from the release itself (the lost lease, or the unknown write state
      // with the real cause — not the dataprep error), and the operator-
      // facing bundle log gets its own row here.
      if (release !== 'landed') {
        writeBundleIngestionLog(job.repo_id, conceptId, 'ERROR', 'System', releaseOutcome(release), job.bundle_file_id);
      }
      return { outcome: 'error', concept_id: conceptId, error: err.message };
    }
    if (kick.status !== 200 && kick.status !== 202) {
      // §5.5 kick backoff: only a 5xx dataprep parks the row (the service
      // is failing) — a 4xx is a deterministic rejection, prompt retry
      // preserves the reaper's attempt accounting for it.
      const parked = kick.status >= 500 ? nextAttemptAfter(job.ingest_attempts) : null;
      logger.error('Ingest worker: dataprep rejected', { concept_id: conceptId, status: kick.status });
      writeBundleIngestionLog(
        job.repo_id,
        conceptId,
        'ERROR',
        'System',
        'dataprep rejected the concept (status ' + kick.status + ')',
        job.bundle_file_id
      );
      const release = await _releaseAndCount(db, job.repo_id, conceptId, job.worker_claimed_by, 'error', {
        last_worker_error: `dataprep status ${kick.status}`.slice(0, 500),
        ...(parked ? { next_attempt_after: parked } : {})
      });
      // The release's outcome is a SECOND fact: the container log states it
      // from the release itself (the lost lease, or the unknown write state
      // with the real cause — not the dataprep status), and the operator-
      // facing bundle log gets its own row here.
      if (release !== 'landed') {
        writeBundleIngestionLog(job.repo_id, conceptId, 'ERROR', 'System', releaseOutcome(release), job.bundle_file_id);
      }
      return { outcome: 'error', concept_id: conceptId, error: `dataprep status ${kick.status}` };
    }

    // 2. Wait for the concept's terminal state — the okf-server concept-status
    //    callback (dataprep → okf-server) transitions the meta row to indexed|failed.
    const window = jobWindowMs(job);
    const terminal = await waitForTerminal(db, job.repo_id, conceptId, window);
    const durationMs = Date.now() - startedAt;
    span.setAttribute('okf.ingest.worker.outcome', terminal.status);
    span.setAttribute('okf.ingest.worker.duration_ms', durationMs);

    // CLAIM CLEAR on timeout (reaper-fairness, 2026-09-13): a timed-out wait
    // leaves the row 'parsed' with a claim that would age past the reaper's
    // grace window and dead-letter it as "stuck" — but the row may simply be
    // a large document still draining dataprep-side. Clearing the claim
    // returns it to the unclaimed pool (immediately reclaimable — claims go
    // stale after JOB_TIMEOUT_MS) so the reaper only ever catches TRUE
    // mid-drain process deaths.
    if (terminal.status === 'timeout') {
      // DEDUPE GUARD (David, 2026-09-15): the worker gave up at JOB_TIMEOUT_MS
      // but dataprep's per-doc retry path with 12-batch files can legitimately
      // take 9-13 minutes (live-captured). The next worker cycle would otherwise
      // re-enqueue a concept dataprep already finished, producing more HTTP 409
      // WRITE_CONFLICTs on _ENTITY and a duplicate-ingest storm (live: same
      // file_id completed 3x in 60s before this fix). Re-read the row's
      // CURRENT index_status; if dataprep flipped it during the wait, treat as
      // ingested and do NOT clear the claim (which would re-enqueue).
      try {
        const currentRows = await (
          await db.query(aql`
          FOR m IN okf_concepts_meta FILTER m.repo_id == ${job.repo_id} AND m.concept_id == ${conceptId}
            RETURN KEEP(m, ['index_status', 'chunk_count'])
          `)
        ).all();
        const current = currentRows[0];
        if (current && (current.index_status === 'indexed' || current.index_status === 'failed')) {
          logger.info('Ingest worker: timeout but dataprep already settled — accepting outcome (no requeue)', {
            repo_id: job.repo_id,
            concept_id: conceptId,
            index_status: current.index_status,
            chunk_count: current.chunk_count
          });
          return {
            outcome: current.index_status === 'indexed' ? 'ingested' : 'failed',
            concept_id: conceptId,
            chunk_count: current.chunk_count || 0,
            last_error: null
          };
        }
        // Genuine timeout (dataprep never flipped the row). §5.9 expiry =
        // PROBE, not kill: in adaptive mode ask dataprep whether the
        // ingestion task is still alive before letting the next cycle
        // WS5-retract the paid in-flight work.
        let taskAlive = false;
        if (ADAPTIVE_WINDOWS()) {
          taskAlive = await dataprepTaskAlive(fileId);
        }
        if (taskAlive) {
          // DEFER (spec §5.9): park the row for another window, clear the
          // claim, and re-kick NOTHING — the in-flight run's callback flips
          // the row out of 'parsed' on its own (the dedupe guard above
          // already accepts that outcome). WS5's retract is never reached
          // while the park holds, so no live work is destroyed. If the task
          // dies anyway, the park expires after one window and the drain
          // resumes — the reaper's attempt ceiling still bounds total churn.
          // The log and the counter state what HAPPENED: a refused release
          // (the CAS matched no row — the cause is not attributable) did not
          // park the row. A release with NO lease token was never attempted
          // (nothing written, nothing lost, and the row was not parked
          // either): its own bucket (#2632).
          const { release, landed: parked } = await _releaseDeferralAndCount(
            db,
            job,
            conceptId,
            { next_attempt_after: new Date(Date.now() + window).toISOString() },
            'deferred'
          );
          logger.info(
            parked
              ? 'Ingest worker: window expired but dataprep task ALIVE — deferred, no retract/re-kick'
              : `Ingest worker: window expired but dataprep task ALIVE — the defer did NOT land (${releaseLossReason(release)})`,
            {
              repo_id: job.repo_id,
              concept_id: conceptId,
              window_ms: window,
              parked
            }
          );
          return { outcome: 'deferred', concept_id: conceptId };
        }
        // Dead/unknown task (or adaptive off) — release the claim so the row
        // is reclaimable for the next cycle. The next kick's WS5 retract is
        // then CORRECT: nothing alive to destroy.
        await _releaseClaim(db, job.repo_id, conceptId, job.worker_claimed_by);
      } catch {
        /* best-effort */
      }
    }

    // 3. Report (the callback owns the meta transition + the edge write — the
    //    worker only observes the outcome).
    const outcome = terminal.status === 'Ingested' ? 'ingested' : terminal.status === 'timeout' ? 'timeout' : 'failed';

    // D4-b SELF-HEAL (review decision 2026-08-24): a RE-INDEX that retracted
    // the old chunks and then FAILED leaves the concept with ZERO chunks —
    // previously-valid content was destroyed (blind+edge findings). Reset the
    // meta row to 'parsed' ONCE so the next worker cycle retries the ingest
    // (restoring the chunks); the reindex_retry guard prevents an infinite
    // poison-concept loop — a second consecutive failure dead-letters.
    if (outcome === 'failed' && job.last_good_index_at && !job.reindex_retry) {
      try {
        const reset = await _releaseClaim(
          db,
          job.repo_id,
          conceptId,
          job.worker_claimed_by,
          { index_status: 'parsed', reindex_retry: true },
          { requireIndexStatus: 'failed' }
        );
        // The log states what HAPPENED: a no-match release (this release's
        // CAS carries the status filter, so the miss cannot attribute its
        // cause — the lease was lost, the row was re-ingested, or the row
        // is gone) did NOT reset the concept — and saying it did would hide
        // a self-heal that never ran behind a concept that still carries no
        // chunks. A release with NO lease token was never attempted:
        // nothing was written and nothing was lost (#2632).
        if (reset === 'landed') {
          logger.warn('Ingest worker: re-index failed after retract — reset to parsed for ONE retry', {
            concept_id: conceptId,
            repo_id: job.repo_id
          });
        } else {
          logger.warn(
            `Ingest worker: re-index failed after retract — the reset did NOT land (${releaseLossReason(reset)})`,
            {
              concept_id: conceptId,
              repo_id: job.repo_id
            }
          );
        }
      } catch (err) {
        logger.error('Ingest worker: re-index retry reset failed', { concept_id: conceptId, error: err.message });
      }
    }
    recordJob(outcome, job.repo_id);
    // Mirror ONLY failure/timeout verdicts — dataprep's per-stage logs (incl.
    // the System start/complete lines) already mirror to the bundle zip;
    // a worker "completed" entry would duplicate them.
    if (outcome === 'failed') {
      writeBundleIngestionLog(
        job.repo_id,
        conceptId,
        'ERROR',
        'System',
        'Concept ingestion failed: ' + terminal.status + (terminal.last_error ? ' — ' + terminal.last_error : ''),
        job.bundle_file_id
      );
    } else if (outcome === 'timeout') {
      writeBundleIngestionLog(
        job.repo_id,
        conceptId,
        'WARN',
        'System',
        `Concept ingestion timed out (${Math.round(window / 1000)}s window)`,
        job.bundle_file_id
      );
    }
    auditService
      .writeAudit({
        actor: 'okf-worker',
        action: `ingest.${outcome}`,
        repo_id: job.repo_id,
        source_ip: null,
        concept_id: conceptId,
        description:
          outcome === 'indexed'
            ? 'Concept "' + conceptId + '" indexed into the repository graph'
            : 'Concept "' + conceptId + '" ingest ' + outcome
      })
      .catch(() => {
        /* best-effort */
      });
    // RAG-INGESTION PROGRESS (import ≠ RAG boundary, 2026-09-04): the drain
    // runs only while ARMED (approved repos); refresh the repo's
    // rag_ingestion record after every terminal state so the dashboard shows
    // live progress — and complete it when the repo has no parsed rows left.
    await _refreshRagIngestion(db, job.repo_id);
    logger.info('Ingest worker job finished', {
      concept_id: conceptId,
      repo_id: job.repo_id,
      outcome,
      chunks: terminal.chunk_count,
      duration_ms: durationMs
    });
    if (terminal.status === 'vanished') {
      recordJob('vanished', job.repo_id);
      logger.info('Ingest worker: concept vanished mid-drain', { concept_id: conceptId });
      return { outcome: 'vanished', concept_id: conceptId };
    }
    return { outcome, concept_id: conceptId, chunks: terminal.chunk_count };
  });
}

/**
 * Sweep orphans (test hook): OKF files docs whose okf_concepts_meta row is
 * gone (e.g. a partial bundle retract removed meta but left the files doc) —
 * retract via doc-repo (graph-aware since the G5 fix) and remove the doc.
 *
 * SAFETY (live-caught run 14): a GRACE WINDOW (default 1h) skips fresh docs —
 * an in-flight ingest/write sequence must never be reaped mid-run, and the
 * meta-row check is only trustworthy once the writer has had time to settle.
 * Victims are logged IN THE MESSAGE STRING (the console log formatter strips
 * structured metadata fields — a silent sweep is unauditable).
 */
async function _sweepOnce() {
  const db = await getDb();
  const graceMs = safeIntOrZero('OKF_INGEST_WORKER_SWEEP_GRACE_MS', 3600000);
  // REVIEW FIX (critical, 2026-08-17): the orphan predicate previously read
  // `f.originalFileName` — a field that is NEVER persisted (doc-repo folds it
  // into `file_name`), so EVERY healthy OKF file matched as an orphan and the
  // sweep retracted live chunks after the grace window (run-14's killer). The
  // concept_id derives from `file_name` (strip .md; match the parser's bare-id
  // form) and the grace filter REQUIRES a valid uploaded_date (AQL null<number
  // is TRUE — a missing date must fail safe, never fail open).
  const orphans = await (
    await db.query(aql`
    FOR f IN files
      FILTER f.repo_id != null AND f.dataprep.status != 'Pending'
      // WS1 (David, 2026-09-25): bundle zips (is_bundle=true) are NEVER orphans
      // in the OKF content-only chunking model. They're the per-version
      // ingestion artifact — they MUST live as long as the version itself
      // (live-forever policy, see plan §WS3). The pre-2026-09 sweep matched
      // bundles because bundles are per-repo docs whose file_name does NOT
      // match any okf_concepts_meta.concept_id (no .md stripping); the only
      // fix is an explicit is_bundle exclusion. Without this guard the hourly
      // sweep deleted all 4 ingested repos' bundle zips within ~1h.
      FILTER (f.is_bundle == null OR f.is_bundle == false)
      FILTER f.uploaded_date != null AND f.uploaded_date != '' AND DATE_TIMESTAMP(f.uploaded_date) < DATE_NOW() - ${graceMs}
      FILTER LENGTH(FOR m IN okf_concepts_meta FILTER m.repo_id == f.repo_id AND m.concept_id == SUBSTRING(f.file_name, 0, LENGTH(f.file_name) - 3) LIMIT 1 RETURN 1) == 0
      LIMIT 10
      RETURN KEEP(f, ['file_id', 'file_name', 'repo_id'])
  `)
  ).all();
  const victims = [];
  let cleaned = 0;
  for (const f of orphans) {
    try {
      await authedAxios.post(`${config.documentRepository.url}/api/files/${f.file_id}/retract`, {}, { timeout: 30000 });
    } catch (err) {
      const status = err && err.response && err.response.status;
      // Only 404 (= already retracted, nothing to retract) tolerates the
      // REMOVE below. A 5xx is a REAL retract failure — dataprep/graph may
      // still hold the chunks, and removing the tracking doc would orphan
      // them with no owning document (review !622 wave 2, #78659: 500 used
      // to be treated as "already gone"). Keep the row for the next sweep.
      if (status !== 404) {
        logger.warn(`Ingest worker sweep: retract failed for ${f.file_id} (${err.message}) — keeping the doc`);
        continue;
      }
      // already retracted / nothing to retract — still remove the doc below
    }
    await db.query(aql`FOR x IN files FILTER x.file_id == ${f.file_id} REMOVE x IN files`);
    victims.push(f.file_name || f.file_id);
    cleaned += 1;
  }
  if (cleaned > 0) logger.info(`Ingest worker sweep cleaned ${cleaned} orphan(s): ${victims.join(', ')}`);
  return { cleaned, victims };
}

/**
 * Reap stuck 'parsed' meta rows (2-9-5 atomicity pass, 2026-08-24).
 *
 * WHY: settle fires only when ZERO parsed rows remain and mintVersion's D1
 * gate refuses while any parsed row exists — a concept whose drain died
 * without a terminal callback (okf-server restart between kick and callback,
 * dataprep crash, repeated POST errors with the row touched out of the queue
 * head) would block BOTH forever, with no retry deadline and no visibility.
 *
 * Semantics history: the ORIGINAL rule (any parsed row older than grace)
 * mass-killed healthy crawl backlogs — the worker is SEQUENTIAL (1 concept
 * per interval + drain time), so a 340-concept crawl waits hours in the
 * queue and its untouched tail sailed past the 1h window — 145 red 'failed'
 * dots across the usa-gov/wikipedia crawl repos, all "reaper dead-letter",
 * zero actual content failures. The 2026-09-02 HEAD-STAGNATION rule (only
 * the FIFO head may reap, by age) ALSO false-positived.
 *
 * CLAIM-STAMP SEMANTICS (second fix, 2026-09-03 — the head-window rule ALSO
 * false-positived: at ~20 drains/hour vs a 1500-row crawl backlog the queue
 * HEAD stays >1h old for DAYS, so even head-only reaping killed 3 rows per
 * hourly sweep, live-verified 05:26→08:33). Age of the ROW is meaningless;
 * the only true "stuck" signals are claim state:
 *   1. DIED MID-DRAIN — the row was claimed (worker_claimed_at set) and is
 *      still 'parsed' past the grace window: the process died between kick
 *      and callback (restart/crash), or the callback is lost forever.
 *   2. POISON LOOP — the row has been claimed too many times
 *      (ingest_attempts >= OKF_INGEST_WORKER_MAX_CLAIMS, default 8): every
 *      attempt ends in timeout/error and re-claim. Dead-letter unblocks the
 *      mint D1 gate with a visible last_error (recovery = re-ingest).
 * WAITING rows (never claimed, or claimed recently) are immune regardless of
 * backlog depth — updated_at (the FIFO key) is never consulted.
 *
 * @returns {Promise<{reaped: number, victims: string[]}>}
 */
async function _reapStuckParsed() {
  const db = await getDb();
  const graceMs = reapGraceMs();
  const maxClaims = Math.max(1, safeIntOrZero('OKF_INGEST_WORKER_MAX_CLAIMS', 8));
  const stuck = await (
    await db.query(aql`
    FOR m IN okf_concepts_meta
      FILTER m.index_status == 'parsed'
      FILTER
        (m.worker_claimed_at != null AND m.worker_claimed_at != '' AND DATE_TIMESTAMP(m.worker_claimed_at) < DATE_NOW() - ${graceMs})
        OR (m.ingest_attempts != null AND m.ingest_attempts >= ${maxClaims})
      LIMIT 10
      RETURN KEEP(m, ['repo_id', 'concept_id', 'worker_claimed_at', 'ingest_attempts'])
  `)
  ).all();
  const victims = [];
  for (const m of stuck) {
    try {
      // TWO conditions, and both are load-bearing:
      //   - the CAS on the claim value the reaper READ: a row that was
      //     re-claimed between the read and this write moved under the
      //     reaper;
      //   - the lease must NOT be held: a row whose claim is still inside
      //     its own window belongs to a live lane RIGHT NOW (the SELECT's
      //     attempts branch admits a row on its attempt count alone, so a
      //     row being ingested on its ninth attempt was selected while
      //     its lane was still working on it). A lease is only reaped once
      //     it is LOST, never while it is held (ADR agentic-017 D7).
      // The read value is normalized: a row whose claim attribute is
      // ABSENT binds undefined, and the aql tag DROPS an undefined bind —
      // the placeholder vanishes and the server rejects the query, so the
      // dead-letter would never land (the trap _stampClaim guards against).
      const claim = m.worker_claimed_at == null ? null : m.worker_claimed_at;
      const dead = await (
        await db.query(aql`
        FOR row IN okf_concepts_meta
          FILTER row.repo_id == ${m.repo_id} AND row.concept_id == ${m.concept_id}
          FILTER row.index_status == 'parsed'
          FILTER row.worker_claimed_at == ${claim}
          FILTER ${leaseLostAql('row')}
          UPDATE row WITH {
            index_status: 'failed',
            last_error: 'ingest drain stuck — no terminal callback within the grace window (reaper dead-letter; recovery = re-ingest)',
            worker_claimed_at: null,
            worker_claimed_by: null,
            updated_at: DATE_ISO8601(DATE_NOW())
          } IN okf_concepts_meta
          RETURN OLD._key
      `)
      ).all();
      if (!dead.length) {
        // The row is not reapable: it was re-claimed under the reaper, or
        // its lease is still held by a live lane. It is not stuck — it is
        // in flight.
        logger.info(
          'Ingest worker reaper: skipped a row that is not reapable (re-claimed, or its lease is still held)',
          {
            repo_id: m.repo_id,
            concept_id: m.concept_id
          }
        );
        continue;
      }
      victims.push(`${m.repo_id}/${m.concept_id}`);
      writeBundleIngestionLog(
        m.repo_id,
        m.concept_id,
        'ERROR',
        'System',
        'Concept dead-lettered by the stuck-parsed reaper (claim-stale past grace, or too many claims)'
      );
    } catch (err) {
      logger.warn(`Ingest worker reaper: failed to dead-letter ${m.repo_id}/${m.concept_id} (${err.message})`);
    }
  }
  if (victims.length > 0) {
    logger.warn(`Ingest worker reaper dead-lettered ${victims.length} stuck-parsed concept(s): ${victims.join(', ')}`);
  }
  return { reaped: victims.length, victims };
}

/**
 * (b) SELF-TERMINATION (David, 2026-09-04: "a conversion/drain that discovers
 * its repo or graph is gone must log the error AND self-terminate — never
 * linger"): 'parsed' rows whose repository doc is missing or soft-deleted can
 * never be claimed (the claim gate joins okf_repositories) and would sit in
 * the queue forever. Dead-letter them TERMINALLY with the reason; the
 * ingestion-log mirror attempt is best-effort (the bundle zip is usually gone
 * with the repo — the miss is logged inside the mirror).
 * GRAPH-GONE is deliberately NOT dead-lettered here: dataprep re-creates a
 * missing working graph on the next kick, so failed concepts stay recoverable
 * via re-ingest (D4-b); the failure is already terminal + visible per concept.
 * @returns {Promise<{dead: number, victims: string[]}>}
 */
async function _deadLetterOrphanedRows() {
  const db = await getDb();
  const orphans = await (
    await db.query(aql`
    FOR m IN okf_concepts_meta
      FILTER m.index_status == 'parsed'
      LET repo = DOCUMENT('okf_repositories', m.repo_id)
      FILTER repo == null OR repo.deleted_at != null
      LIMIT 50
      RETURN KEEP(m, ['repo_id', 'concept_id'])
  `)
  ).all();
  const victims = [];
  for (const m of orphans) {
    try {
      // LEASE GUARD: the dead-letter must not clear a row another replica
      // still holds a LIVE lease on — that replica is mid-drain and owns the
      // row's outcome. A row whose lease has expired (its own window) is
      // orphaned work and is dead-lettered (ADR agentic-017 D7).
      const dead = await (
        await db.query(aql`
        FOR row IN okf_concepts_meta
          FILTER row.repo_id == ${m.repo_id} AND row.concept_id == ${m.concept_id}
          FILTER ${leaseLostAql('row')}
          UPDATE row WITH {
            index_status: 'failed',
            last_error: 'repository deleted before the drain ran — concept row orphaned (terminal; not recoverable)',
            worker_claimed_at: null,
            worker_claimed_by: null,
            updated_at: DATE_ISO8601(DATE_NOW())
          } IN okf_concepts_meta
          RETURN OLD._key
      `)
      ).all();
      if (!dead.length) {
        // A live replica holds this row — it owns the outcome, not the sweep.
        continue;
      }
      victims.push(m.repo_id + '/' + m.concept_id);
      writeBundleIngestionLog(
        m.repo_id,
        m.concept_id,
        'ERROR',
        'System',
        'Concept dead-lettered: its repository was deleted before the drain ran'
      );
    } catch (err) {
      logger.warn('Ingest worker: orphan dead-letter failed', {
        repo_id: m.repo_id,
        concept_id: m.concept_id,
        error: err.message
      });
    }
  }
  if (victims.length > 0) {
    logger.warn(
      'Ingest worker dead-lettered ' +
        victims.length +
        ' orphaned concept row(s) (repository gone): ' +
        victims.join(', ')
    );
  }
  return { dead: victims.length, victims };
}

/**
 * SETTLE RECONCILIATION (live wedge 2026-09-13, David: "31 hours and still
 * not drained"): the settle check runs ONLY as a side-effect of a job's
 * terminal state — but the last 'parsed' rows of a drain can be transitioned
 * by someone else (the sweep's reaper dead-letter, a lost callback, an
 * okf-server restart). When that happens no job ever completes again, the
 * empty queue is never re-examined, and an ARMED repo sits 'draining'
 * forever — ingested_at never set, retract impossible (www-gov-uk-full-crawl:
 * 922 indexed / 75 reaper-dead-lettered / 0 parsed, stuck 19:55 → 31h+).
 *
 * Every sweep (and worker start) re-examines every ARMED repo: zero parsed
 * rows → run the SAME settle path a finishing job would have run. Idempotent
 * (_settleIngest honors rag_drain_active, and _refreshRagIngestion returns
 * for disarmed repos).
 * @returns {Promise<{reconciled: number, repos: string[]}>}
 */
async function _reconcileArmedRepos() {
  const db = await getDb();
  const armed = await (
    await db.query(aql`
    FOR r IN okf_repositories
      FILTER r.rag_drain_active == true AND r.deleted_at == null
      LET parsedCount = LENGTH(FOR m IN okf_concepts_meta FILTER m.repo_id == r.repo_id AND m.index_status == 'parsed' LIMIT 1 RETURN 1)
      FILTER parsedCount == 0
      RETURN KEEP(r, ['repo_id'])
  `)
  ).all();
  for (const r of armed) {
    logger.info('Ingest worker reconcile: armed repo has an empty queue — running the settle check', {
      repo_id: r.repo_id
    });
    await _refreshRagIngestion(db, r.repo_id);
  }
  return { reconciled: armed.length, repos: armed.map((r) => r.repo_id) };
}

/** One drain cycle for ONE lane — each lane self-serializes (its poll awaits
 * the cycle before re-arming), so lanes never overlap themselves; separate
 * lanes run concurrently by design. */
async function _drainCycle() {
  try {
    await _processOneJob();
  } catch (err) {
    logger.error('Ingest worker cycle error', { error: err.message });
    // DIRECTIVE (a): a claim/engine failure must not be invisible to the repos
    // it stalls — mirror the error to every ARMED repo (cap 5; the mirror is
    // best-effort and logs its own failures).
    try {
      const db = await getDb();
      const armed = await (
        await db.query(aql`
        FOR r IN okf_repositories
          FILTER r.rag_drain_active == true AND r.deleted_at == null
          SORT r.updated_at ASC
          LIMIT 5
          RETURN KEEP(r, ['repo_id'])
      `)
      ).all();
      for (const r of armed) {
        writeBundleIngestionLog(
          r.repo_id,
          'worker',
          'ERROR',
          'System',
          'Ingest worker cycle failed (drain stalled): ' + err.message
        );
      }
    } catch {
      /* the error log above already records it */
    }
  }
}

/** Drain lanes (PARALLEL, David 2026-09-03: "repositories are independent
 * units of work and MUST run in parallel and utilize the machine resources
 * as much as possible", capped by configuration). Each lane loops
 * claim → dataprep → wait-terminal independently; a lane blocked on a slow
 * drain no longer starves the others. Requires the dataprep side to accept
 * concurrent ingests (DATAPREP_INGEST_CONCURRENCY) — otherwise the extra
 * lanes just cycle through 429 backoffs. */
function laneCount() {
  return Math.max(1, safeInt('OKF_INGEST_CONCURRENCY', 1));
}

/** In-process claim mutex (Node is single-threaded): the claim READ + STAMP
 * must complete for one lane before the next lane claims, or two lanes could
 * pick the same row. The per-process gate is a cheap belt-and-braces (the ONE
 * keyed gate, src/domain/import/keyed-gate.js, #2537); the CROSS-REPLICA claim is the
 * DB-side CAS: both strategies stamp the row with a conditional write (fifo:
 * read + CAS stamp; fair: the fused statement), and the stamp carries the
 * LEASE owner, so a second okf-server replica cannot claim a row this one
 * holds (ADR agentic-017 D7). */
const _claimGates = new Map();
function claimNextSerialized(db) {
  const run = withKeyedGate(_claimGates, 'ingest-claim', () =>
    claimStrategy() === 'fair' ? claimNextJobFair(db) : claimNextJob(db)
  );
  // #2223 D3 — the idle cadence reads the claim's outcome. One place, both
  // strategies: a claim resets the poll cadence; an idle claim backs it off.
  run.then(
    (job) => noteClaimOutcome(job || null),
    () => noteClaimOutcome(null)
  );
  return run;
}

function start() {
  if (!enabled()) {
    logger.info('Ingest worker DISABLED (OKF_INGEST_WORKER_ENABLED=false)');
    return;
  }
  _stopping = false;
  const lanes = laneCount();
  logger.info('Ingest worker starting', {
    interval_ms: intervalMs(),
    sweep_interval_ms: sweepIntervalMs(),
    lanes,
    claim_strategy: claimStrategy(),
    repo_ingest_cap: repoIngestCap()
  });
  // One self-scheduling loop per lane; a lane busy draining simply misses
  // ticks (its timer fires only after its cycle settles). POLL-CYCLE TIMEOUT
  // (David, 2026-09-15): a wedged concept (dataprep 429 storm, network
  // hang, broken future) must NOT poison the lane forever. Race the cycle
  // against OKF_INGEST_WORKER_CYCLE_TIMEOUT_MS (default 30 min = 2x
  // JOB_TIMEOUT_MS); on timeout, log loudly + release any claim the cycle
  // owned + re-schedule. The next cycle's claim reaper clears the stale row.
  const cycleTimeoutMs = () =>
    // §5.9 LOCKSTEP: in adaptive mode a lane's cycle legitimately spans the
    // largest window (the lane cannot know the claimed job's size before
    // claiming) — the flat cycle cap must never force-release a lane whose
    // job is still inside its window (desync → overlap risk). REVIEW FIX
    // #15: +60 s margin for the pre-wait phases (claim + pre-flight +
    // retract/kick POSTs) so the cycle cap cannot fire BEFORE the wait
    // window of a max-window concept expires.
    Math.max(safeInt('OKF_INGEST_WORKER_CYCLE_TIMEOUT_MS', 1800000), ADAPTIVE_WINDOWS() ? windowMaxMs() + 60000 : 0);
  _drainTimers = [];
  for (let lane = 0; lane < lanes; lane++) {
    const poll = async () => {
      try {
        if (lanesBusyCounter) lanesBusyCounter.add(1); // §5.7 lane pressure
        let timeoutHandle;
        const timeoutPromise = new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error('Ingest worker cycle timeout')), cycleTimeoutMs());
        });
        try {
          await Promise.race([_drainCycle(), timeoutPromise]);
        } finally {
          clearTimeout(timeoutHandle);
        }
      } catch (err) {
        logger.error('Ingest worker: cycle exceeded timeout OR threw — releasing lane', {
          lane,
          error_name: err && err.name,
          error_message: err && err.message
        });
        // Best-effort: we don't know which row was active here — the next
        // claimNextJob will pick the freshest stale-claim row first (FILTER
        // clause orders by updated_at ASC).
      } finally {
        if (lanesBusyCounter) lanesBusyCounter.add(-1);
        // stop() must be terminal: an in-flight cycle that settles AFTER
        // stop() never re-arms its lane (otherwise stop leaks one more
        // cycle and one more timer).
        if (!_stopping) {
          // #2223 D3 — the re-arm delay reads the idle cadence: an idle
          // claim backs the poll off ×IDLE_BACKOFF_MULT; a claim restores
          // the normal cadence.
          const i = _drainTimers.indexOf(poll);
          _drainTimers[i >= 0 ? i : _drainTimers.length] = scheduleNext(poll);
        }
      }
    };
    poll();
  }
  const sweep = async () => {
    if (_sweeping) return;
    _sweeping = true;
    try {
      // RECONCILE FIRST (2026-09-13 wedge fix): settle any ARMED repo whose
      // queue reached zero outside a job completion (reaper dead-letter,
      // lost callback, restart) BEFORE the reaper runs — the reaper must
      // never be the last writer leaving a repo armed forever.
      await _reconcileArmedRepos();
      await _sweepOnce();
      await _reapStuckParsed();
      await _deadLetterOrphanedRows();
    } catch (err) {
      logger.error('Ingest worker sweep error', { error: err.message });
    } finally {
      _sweeping = false;
      if (!_stopping) _sweepTimer = setTimeout(sweep, sweepIntervalMs());
    }
  };
  _sweepTimer = setTimeout(sweep, sweepIntervalMs());
  // STARTUP RECONCILE: a restart between the last terminal transition and a
  // settle (or with the queue emptied by the reaper) must settle on boot, not
  // wait up to an hour for the first sweep.
  _reconcileArmedRepos().catch((err) => {
    logger.warn('Ingest worker startup reconcile failed (non-fatal — the sweep retries)', { error: err.message });
  });
}

// True between stop() and the next start(): in-flight cycles check it so
// stop() is terminal (no re-arm-after-stop timers).
let _stopping = false;

function stop() {
  _stopping = true;
  for (const t of _drainTimers || []) clearTimeout(t);
  _drainTimers = [];
  if (_sweepTimer) clearTimeout(_sweepTimer);
  _sweepTimer = null;
}

/** Test isolation: clear the 429 lane cool-down (module state otherwise
 * leaks across jest tests within a file). */
function _resetLaneCooldown() {
  _dataprepBusyUntil = 0;
}

module.exports = {
  start,
  stop,
  _processOneJob,
  _sweepOnce,
  _reapStuckParsed,
  _deadLetterOrphanedRows,
  _reconcileArmedRepos,
  _refreshRagIngestion,
  _resetLaneCooldown,
  _unclaimAttempt,
  claimNextJob,
  claimNextSerialized,
  nextPollDelayMs,
  scheduleNext,
  getBundleFileId,
  jobWindowMs,
  reapGraceMs,
  rowStaleCutoffAql,
  leaseLostAql
};
