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
function withKeyedGate(gates, key, fn) {
  const prev = gates.get(key) || Promise.resolve();
  const run = prev.then(() => fn());
  gates.set(
    key,
    run.catch(() => {})
  );
  return run;
}

module.exports = { withKeyedGate };
