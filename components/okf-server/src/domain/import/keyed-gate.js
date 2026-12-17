// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The ONE keyed promise-chain gate (the repo's one-home rule — see the
// headers of run-pool.js, async-job-gate.js and job-registry.js: private
// copies of a shared idiom drift, and these did). #2536's lifecycle mutex
// was the FOURTH copy of the pattern (workers/ingestWorker.js
// `_claimChain`, gov-chat-backend query-routes `translationChain`); this
// module is the extraction so the next per-key serialization stops
// copying it.
//
// SEMANTICS — a WAITING gate, not a fast-fail one (async-job-gate.js is
// the keyed FAST-FAIL sibling: its second caller is refused 409
// immediately; here the second caller QUEUES and runs after the first
// settles):
//
//   const gates = new Map();
//   withKeyedGate(gates, key, fn) -> Promise<fn's outcome>
//
// The caller for `key` chains onto its predecessor: same-key calls
// serialize, distinct keys run independently. A rejection NEVER poisons
// the chain — the stored tail swallows both arms, so the next caller
// always runs; each caller's own promise (the return value) carries its
// own outcome. Entries persist one settled promise per key ever seen
// (bounded by key count — for the lifecycle caller, one per repository),
// which is what keeps the chain anchored for the next caller.
//
// #2537 — optional HOLD BOUND (opts.holdBoundMs): a fn that wedges must not
// hold its caller forever. The bound answers the CALLER only — the work is
// raced against a timer (opts.boundError provides the rejection; opts.onBound
// observes) — while the chain keeps waiting on the REAL work, so a timed-out
// hold never lets a second caller overlap still-running work. A work that
// settles after its bound fired is reported (opts.onLateSettle), never
// silently dropped.
//
// fn must return a promise (or a thenable); a SYNCHRONOUS throw releases
// the chain and propagates to the caller — the next same-key caller runs.
function withKeyedGate(gates, key, fn, opts = {}) {
  const prev = gates.get(key) || Promise.resolve();
  // The tail is armed SYNCHRONOUSLY via a deferred that resolves only when
  // THIS attempt's real work settles — never a bounded view of it (#2537).
  // The deferred never rejects: a rejection still releases the chain.
  let release;
  const myTurn = new Promise((r) => {
    release = r;
  });
  const run = prev.then(() => {
    let p;
    try {
      // A SYNCHRONOUS throw must still release the chain (#2537 review), and
      // a NON-THENABLE return must adopt into a promise (the old run.catch
      // tail tolerated both — guarantees of the shared primitive, not
      // accidents): Promise.resolve(thenable) adopts it; a plain value or
      // undefined resolves, and the caller gets the value back.
      p = Promise.resolve(fn());
    } catch (e) {
      release();
      throw e;
    }
    p.then(release, release);
    const boundMs = opts.holdBoundMs; // opts defaults to {} — the null guard was dead code
    if (!(boundMs > 0)) return p;
    // (#2537 review) Node clamps setTimeout delays above 2^31-1 to 1ms — a
    // "huge ≈ never" bound would invert into an instant fire on every call.
    const delay = Math.min(boundMs, 2147483647);
    const t0 = Date.now();
    let timer;
    let boundFired = false;
    const bound = new Promise((_, reject) => {
      timer = setTimeout(() => {
        boundFired = true;
        if (opts.onBound) {
          try {
            opts.onBound(key, boundMs);
          } catch {
            /* logging never breaks the gate */
          }
        }
        // A throwing boundError factory must not escape the timer as an
        // uncaughtException — it degrades to the gate's plain rejection.
        let berr;
        try {
          berr = opts.boundError ? opts.boundError() : new Error(`keyed gate hold exceeded ${delay}ms`);
        } catch {
          berr = new Error(`keyed gate hold exceeded ${delay}ms`);
        }
        reject(berr);
      }, delay);
    });
    const raced = Promise.race([p, bound]);
    const clearTimer = () => clearTimeout(timer);
    raced.then(clearTimer, clearTimer);
    if (opts.onLateSettle) {
      // (.finally would leave the rejection of its derived promise
      // unhandled — the .then(f, f) form is the honest shape.)
      const reportLate = () => {
        if (boundFired) {
          try {
            opts.onLateSettle(key, Date.now() - t0);
          } catch {
            /* logging never breaks the gate */
          }
        }
      };
      p.then(reportLate, reportLate);
    }
    return raced;
  });
  gates.set(key, myTurn);
  return run;
}

module.exports = { withKeyedGate };
