// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The in-process conversion runtime shared by every crawl-conversion caller:
// the per-repo registry (`live`), the FIFO slot semaphore and the
// once-per-process sweep latch. Process-level state — composition builds ONE
// instance (the composer's memo), and the documents importer re-exports the
// same Map as `producer.live`, so ONE repo is converted at a time whichever
// path started it. The RESERVATION is the guard — claimed synchronously,
// before the awaited stages (issue #1684).
//
// The env knob values are read from the injected env view: the build-time
// knobs (OKF_CONVERSION_DEBUG, OKF_MAX_CONCURRENT_CONVERSIONS) at the
// deployment's first-touch moment, maxSourceBytes per call. The logger is
// injected for the OKF_CONVERSION_DEBUG transcript.

'use strict';

/** Per-file source cap when OKF_MAX_CRAWL_SOURCE_MB is unset/invalid. */
const DEFAULT_MAX_CRAWL_SOURCE_MB = 10240;

function createConversionRuntime({ env, logger }) {
  const live = new Map();
  // The release's handle-scope (#1795): the registry stores the PROMISE
  // (its values are drained by the suite harnesses), and this side map
  // pairs each settle with the promise it resolved, so a repeated release
  // of a STALE handle cannot delete the entry a LATER run took on the same
  // repository. WeakMap: the settle is the identity, the pair dies with it.
  const settlePromises = new WeakMap();
  const waiting = [];
  let running = 0;
  let swept = false;
  /** DEBUG LOGGING (David, 2026-09-02): OKF_CONVERSION_DEBUG=1 — values are
   * embedded IN THE MESSAGE STRING (winston strips structured metadata in
   * this deployment), so msg-only is what actually reaches the logs. */
  const DEBUG = env.OKF_CONVERSION_DEBUG === '1';
  const dlog = (msg) => {
    if (DEBUG) logger.info(`[conv:debug] ${msg}`);
  };
  /** Max conversions running at once (heavy jobs). */
  const MAX_CONCURRENT = Math.max(1, parseInt(env.OKF_MAX_CONCURRENT_CONVERSIONS || '2', 10) || 2);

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
    settlePromises.set(settle, inFlight);
    return settle;
  }

  function releaseConversion(repoId, settle) {
    settle();
    // HANDLE-SCOPED (issue #1795): the entry is removed only while it is
    // still THIS settle's — a repeated release of a stale handle is a no-op
    // and must never delete the reservation a LATER run took on the same
    // repository (the handle IS the release, #2523's rule, now carried by
    // the registry itself).
    if (live.get(repoId) === settlePromises.get(settle)) live.delete(repoId);
  }

  function maxSourceBytesFromEnv() {
    const parsed = parseInt(env.OKF_MAX_CRAWL_SOURCE_MB || '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed * 1024 * 1024 : DEFAULT_MAX_CRAWL_SOURCE_MB * 1024 * 1024;
  }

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

  /** The once-per-process sweep latch — claimed BEFORE the await. */
  function claimSweep() {
    if (swept) return false;
    swept = true;
    return true;
  }

  /** Release the latch when a sweep FAILED: the strands are still there and
   * the next start must retry them (#2520). */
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

  function slotStats() {
    return { running, max: MAX_CONCURRENT, waiting: waiting.length };
  }

  return {
    live,
    dlog,
    reserveConversion,
    releaseConversion,
    acquireSlot,
    releaseSlot,
    slotStats,
    claimSweep,
    releaseSweep,
    heldRuns,
    maxSourceBytes: maxSourceBytesFromEnv
  };
}

module.exports = { createConversionRuntime };
