'use strict';

// The in-process CONVERSION RUNTIME (wave W-A177, #3011): the shared
// registry of in-flight conversions (the documents importer registers here
// too, so ONE repository converts at a time whichever path started it), the
// FIFO slot semaphore for the heavy jobs, and the once-per-process sweep
// latch. Process-level state, composed ONCE by the barrel; the environment
// reads stay at the composition root and arrive as plain values.

function createConversionRuntime({ maxConcurrent, maxSourceBytes }) {
  const live = new Map(); // repo_id -> the in-flight promise
  const waiting = [];
  let running = 0;
  let swept = false;

  /** Claim a conversion SYNCHRONOUSLY, before any awaited stage (#1684).
   * Returns the settle function the caller releases with. */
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
    return settle;
  }

  function releaseConversion(repoId, settle) {
    settle();
    live.delete(repoId);
  }

  /** FIFO semaphore: at most maxConcurrent conversions run at once. */
  function acquireSlot() {
    return new Promise((resolve) => {
      if (running < maxConcurrent) {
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

  return {
    live,
    reserveConversion,
    releaseConversion,
    acquireSlot,
    releaseSlot,
    claimSweep,
    slotStats: () => ({ running, max: maxConcurrent, waiting: waiting.length }),
    maxSourceBytes
  };
}

module.exports = { createConversionRuntime };
