'use strict';

// The caller-abort join idiom: wire ONE abort listener for an external
// AbortSignal onto this scope's own abort handling, with the lifecycle
// bookkeeping the translation subsystem repeated by hand (the vLLM adapter's
// abort wiring, the agentic leg's raceInit, the translation service's
// caller-abort join):
//   - no signal: nothing is wired, the disposer is a no-op;
//   - an already-aborted signal fires `onAbort` immediately (the fast path);
//   - a live signal fires `onAbort` at most once, and the returned disposer
//     removes the listener — call it when the joined work settles, so the
//     listener never outlives the settlement.
//
// `AbortSignal.any` is deliberately not used here: a composite keeps its
// source signals wired until it itself aborts (or is collected), so it
// cannot give the remove-on-settle guarantee these callers own.
function joinAbortSignal(signal, onAbort) {
  if (!signal) {
    return () => {};
  }
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

module.exports = { joinAbortSignal };
