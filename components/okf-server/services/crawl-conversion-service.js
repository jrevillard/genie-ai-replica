'use strict';

// services/crawl-conversion-service.js — the INTERIM wiring shim (MR 4j of
// the hexagonal carry-over, #2711). The CONVERSION-RUNTIME state stays here
// (the in-process registry, the FIFO semaphore, the once-per-process sweep
// latch — process-level, like the edge counter): the producer joins the SAME
// slot and registry through the exported functions, whose identities are the
// statics. ZERO policy and zero AQL live here. The ingest module arrives as
// the sibling (still legacy); the doc-repo metadata client is the MR 4a
// hexagon, built here and injected; authedAxios/config/logger/tracing are
// this shim's wiring.

const dbService = require('../shared-lib/db-connection-service');
const { logger } = require('../shared-lib/logger');
const { withSpan } = require('../shared-lib/tracing');
const { authedAxios } = require('./service-token');
<<<<<<< HEAD
const config = require('../config');
const identity = require('./crawl-identity');
=======
const config = require('../src/host/config');
const identity = require('../src/domain/repository/crawl-identity');
>>>>>>> origin/main
// ONE identity: the pure vocabulary + helpers live in the domain module; the
// shim re-exports the SAME objects.
const {
  TERMINAL_STATES,
  MODE_A_SOURCE_LIMIT_BYTES,
  sanitizeCrawlBody,
  failedConversionRecord,
  isTerminal
} = require('../src/domain/crawl-conversion/service');

const STATICS = new Set([
  'TERMINAL_STATES',
  'MODE_A_SOURCE_LIMIT_BYTES',
  'sanitizeCrawlBody',
  'failedConversionRecord',
  'isTerminal',
  'live',
  'reserveConversion',
  'releaseConversion',
  'acquireSlot',
  'releaseSlot',
  'maxSourceBytesFromEnv',
<<<<<<< HEAD
  // The lease delegates (#2482): reserve/release drive them, and the
  // documents path shares the slot through the same shim.
  'stampConversionLease',
  'releaseConversionLease',
=======
>>>>>>> origin/main
  'deriveTitleFromUrl',
  'deriveTitleFromBody',
  'cleanTitle',
  'conceptPathForUrl'
]);

// One MUTABLE store backing every static — jest.spyOn installs through the
// write-through set/defineProperty traps (the MR4c semantics, extended to
// statics: the producer suite spyOns acquireSlot/releaseSlot on the shim).
// DECLARED AFTER the state block below (live et al. are in it).
function resolveStatic(prop) {
  return STATIC_VALUES[prop];
}

/** DEBUG LOGGING (David, 2026-09-02): OKF_CONVERSION_DEBUG=1 turns on
 * fine-grained per-page/per-flush tracing. Values are embedded IN THE
 * MESSAGE STRING — winston strips structured metadata in this deployment
 * (long-standing gotcha), so msg-only is what actually reaches the logs. */
const DEBUG = process.env.OKF_CONVERSION_DEBUG === '1';
function dlog(msg) {
  if (DEBUG) logger.info(`[conv:debug] ${msg}`);
}

/** Per-file source cap (the deployment knob, authoritative here). */
const DEFAULT_MAX_CRAWL_SOURCE_MB = 10240;
/** Max conversions running at once (heavy jobs). */
const MAX_CONCURRENT = Math.max(1, parseInt(process.env.OKF_MAX_CONCURRENT_CONVERSIONS || '2', 10) || 2);

/** repo_id → the in-flight conversion's COMPLETION promise (in-process
 * registry). This is the SHARED registry: the documents importer registers
 * its conversion here too (producer-service re-exports this same Map as
 * producer.live), so ONE repo is converted at a time whichever path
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
  // #2482 - the lease: the claim is what makes this process the owner of the
  // conversion record, and the lease is how a peer replica learns it. The
  // rule lives in the domain (it owns both the lease and the record).
  svc().stampConversionLease(repoId);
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
  // #2482 - the lease ends with the claim: a record nobody converts any more
  // must not stay protected (the domain keeps it while a sibling run holds).
  svc().releaseConversionLease(repoId);
  // The beat exists only while some run does: the last release stops it.
  svc().stopLeaseHeartbeatIfIdle();
}

/** Resolve the per-file cap in bytes (OKF_MAX_CRAWL_SOURCE_MB, 10 GB default). */
function maxSourceBytesFromEnv() {
  const parsed = parseInt(process.env.OKF_MAX_CRAWL_SOURCE_MB || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed * 1024 * 1024 : DEFAULT_MAX_CRAWL_SOURCE_MB * 1024 * 1024;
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

/** The once-per-process sweep latch — claimed BEFORE the await (the legacy
 * shape: swept is set first, then the work runs). */
function claimSweep() {
  if (swept) return false;
  swept = true;
  return true;
}

<<<<<<< HEAD
/** Release the latch when a sweep FAILED: the strands are still there and the
 * next start must retry them (#2520). */
function releaseSweep() {
  swept = false;
}

/** The repositories this process holds a conversion reservation on (the
 * crawl and documents paths) - the domain's lease scope reads this. An
 * ARRAY: a Map iterator is always truthy, so a truthiness gate over it
 * would never see the empty set. */
function heldRuns() {
  return [...live.keys()];
}

=======
>>>>>>> origin/main
const STATIC_VALUES = {
  TERMINAL_STATES,
  MODE_A_SOURCE_LIMIT_BYTES,
  sanitizeCrawlBody,
  failedConversionRecord,
  isTerminal,
  live,
  reserveConversion,
  releaseConversion,
  acquireSlot,
  releaseSlot,
<<<<<<< HEAD
  releaseSweep,
  heldRuns,
=======
>>>>>>> origin/main
  maxSourceBytesFromEnv,
  deriveTitleFromUrl: identity.deriveTitleFromUrl,
  deriveTitleFromBody: identity.deriveTitleFromBody,
  cleanTitle: identity.cleanTitle,
  conceptPathForUrl: identity.conceptPathForUrl
};

let _svc = null;
<<<<<<< HEAD
/** The built domain service (the shim's delegates reach it lazily). */
function svc() {
  return build();
}
=======
>>>>>>> origin/main
function build() {
  if (_svc) return _svc;
  const { createCrawlConversionStore } = require('../src/adapters/arangodb/crawl-conversion-store');
  const { createCrawlSourceStream } = require('../src/adapters/crawl/source-stream');
  const { createDocRepoClient } = require('../src/adapters/doc-repo/client');
  const { createCrawlConversionService } = require('../src/domain/crawl-conversion/service');
  _svc = createCrawlConversionService({
    store: createCrawlConversionStore({ getDb: () => dbService.getConnection('default') }),
    stream: createCrawlSourceStream({ authedAxios, config }),
    docRepo: createDocRepoClient({ authedAxios, config }),
    ingest: require('./ingest-service'),
    identity,
    logger,
    withSpan,
    dlog,
    reserveConversion,
    releaseConversion,
    acquireSlot,
    releaseSlot,
    slotStats: () => ({ running, max: MAX_CONCURRENT, waiting: waiting.length }),
    claimSweep,
<<<<<<< HEAD
    releaseSweep,
    heldRuns,
    runLease: require('../lib/run-lease'),
=======
>>>>>>> origin/main
    maxSourceBytes: maxSourceBytesFromEnv,
    config
  });
  return _svc;
}

module.exports = new Proxy(
  {},
  {
    get(_t, prop) {
      if (prop === 'then') return undefined; // thenable-guard: never await the shim itself
      if (STATICS.has(prop)) return resolveStatic(prop);
      return build()[prop]; // NO bind: this-free closures; a bound wrapper loses jest-mock identity (MR4c)
    },
    set(_t, prop, value) {
      // write through: jest.spyOn and bare automocks must install so consumers
      // see the mock (the MR4c lesson) — statics write into the mutable store.
      if (STATICS.has(prop)) {
        STATIC_VALUES[prop] = value;
        return true;
      }
      build()[prop] = value;
      return true;
    },
    defineProperty(_t, prop, desc) {
      if (STATICS.has(prop)) {
        Object.defineProperty(STATIC_VALUES, prop, desc);
        return true;
      }
      Object.defineProperty(build(), prop, desc);
      return true;
    },
    deleteProperty(_t, prop) {
      if (STATICS.has(prop)) {
        delete STATIC_VALUES[prop];
        return true;
      }
      delete build()[prop];
      return true;
    },
    ownKeys() {
      // build() already carries the re-bound statics — dedupe (MR4b HIGH-2).
      return [...new Set([...Reflect.ownKeys(build()), ...STATICS])];
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (STATICS.has(prop)) {
        // A VALUE descriptor (not a synthetic getter): jest.spyOn redefines it
        // through the defineProperty trap and returns a working mock.
        return {
          enumerable: true,
          configurable: true,
          writable: true,
          value: resolveStatic(prop)
        };
      }
      return Reflect.getOwnPropertyDescriptor(build(), prop);
    }
  }
);
