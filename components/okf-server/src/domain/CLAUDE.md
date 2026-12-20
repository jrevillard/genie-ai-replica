# src/domain/ — the pure core

Decides, computes, validates. Knows nobody outside itself and `ports/`.

- **May import**: `domain/`, `ports/` only (gate C1).
- **Packages**: none except the pure builtins in `PURE_LIBS` of the gate
  (R1). I/O libraries (`fs`, `http`, `express`, `arangojs`, `shared-lib`) are
  forbidden here.
- **No platform vocabulary**: an identifier is an opaque token; never encode a
  database's or counterparty's format.
- **Purity (D-\*)**: the gate ratchets ambient env/argv, DB access, network
  (`fetch`/WebSocket/XMLHttpRequest), ambient clock (`Date.now`/`new Date`),
  randomness, timers and `console`. Take these by injection; the pinned debt
  lists only shrink.

## Contents

Use-case and domain-service factories live in one directory per concern under
`src/domain/` (`access/`, `audit/`, `ingest/`, `lifecycle/`, `ragas/`,
`repository/`, ...). Shared pure helpers: `arango-errors.js` (error
classifiers), `port-check.js` (`assertPort`), `route-knobs.js`, `run-pool.js`.

## Adding to the domain

Pure functions and plain objects. If you need a logger, take it as a
parameter. If you need data, declare a port in `../ports/` and let
`src/host/composition.js` inject the connector. Store ports are checked at
construction with `assertPort(store, '<port-name>', PORT_MEMBERS)`.
