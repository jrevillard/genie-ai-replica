# src/domain/ — the pure core

Use cases, domain model and domain services. The interior of the hexagon:
it knows nobody outside itself and `ports/`.

- **May import**: `domain/`, `ports/` only (gate C1).
- **Packages**: none except the pure builtins in `PURE_LIBS` of the gate
  (`path`, `node:path`; R1). I/O libraries (`fs`, `http`, `express`,
  `arangojs`, `shared-lib` any spelling) are forbidden here.
- **Purity rules (D-*, equality-pinned ratchets in the gate)**:
  - `D-ENV` — no `process.env` / `process.argv` (inject config);
  - `D-DB` — no `getDb(`, `db.query(`, `db.collection(` (move behind a
    store port — the remaining debt is pinned per file and only shrinks);
  - `D-NET` — no `fetch(`, `WebSocket`, `XMLHttpRequest` (inject a port);
  - `D-CLOCK` — no `Date.now(`, `new Date()`, `Date()`, `performance.now(`
    (inject a `clock`);
  - `D-RANDOM` — no `Math.random(`, `randomUUID(` (inject a mint/clock);
  - `D-TIMER` — no `setTimeout`/`setInterval`/`setImmediate` (the remaining
    debt is pinned);
  - `D-CONSOLE` — no `console.*` (inject the logger).
- **No platform vocabulary**: an identifier is an opaque token; never encode a
  database's or counterparty's format here.

## Contents

One directory per business area (or a small pure module): `repository/`,
`ingest/`, `concept-meta/`, `version/`, `lifecycle/`, `head-suite/`,
`ragas/`, `access/`, `model-config/`, … plus `port-check.js` (the
`assertPort` helper every domain factory uses on its injected connectors).

## Adding to the domain

Pure functions and factories. Declare dependencies as factory arguments,
assert their shape with `assertPort(connector, '<port>', PORT_MEMBERS)` (new
factories do — several older ones predate the convention: `validation`,
`lifecycle`, `llm-curation`, `concept-ceiling`, `head-suite`, `head-test`,
`csv-topics`), and let `src/host/composition.js` build and inject them. If
you need a side effect, declare the port in `../ports/` and implement it
under `../adapters/`.
