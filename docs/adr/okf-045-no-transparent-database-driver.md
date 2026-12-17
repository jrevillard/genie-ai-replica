# ADR okf-045: No transparent database driver — a second backend is a hexagonal adapter, not a query translator

**Status**: Accepted (operator ruling 2026-12-17 — the ArcadeDB transparent-driver effort is reverted)
**Date**: 2026-12-17
**Decision owners**: Jerome Revillard (architect)
**Supersedes**: the `DB_TYPE=arcade` driver path in `components/shared/lib/db-connection-service.js` and the AQL→SQL translator (`components/shared/lib/aql-to-sql.js`)

## Context

Two service migrations are running in parallel: the backend (BFF), OKF-server and the
agent-service are moving to a hexagonal shape (`src/{domain,ports,adapters,host}` — one
port per capability, one adapter directory per tool). The hexagon's seam is exactly the
place a second persistence backend belongs.

Alongside that migration, a separate effort built a **transparent database driver**: an
AQL→SQL translator (`aql-to-sql.js`) plus an ArcadeDB adapter behind the arangojs driver
interface, selected by `DB_TYPE=arcade`. The intent was that the same AQL would run on
either engine without touching a single query.

The effort never reached a working state. Measured on `main` before the revert: the
translator's own suite reported **46 failures out of 115** and **12 out of 14**, and **no
CI job ran either suite** — the failures were invisible to the pipeline. A December 2026
wave added 66 commits and ~10 700 lines to close the gap, and still left **30 known
defects** pinned as `knownIssue` in the suite (green by construction) and **17 open
backlog issues**.

Three findings decided the matter:

1. **It contradicts the architecture being built.** The hexagon pushes AQL behind a port
   and lets each adapter own its tool's query language. A transparent driver keeps AQL
   everywhere and translates it at runtime — the opposite direction. Under the hexagon,
   a second backend is _a second adapter directory_ (`src/adapters/arcadedb/`), not a
   query-language compiler.

2. **The translator cannot consume the hexagonal code.** The hexagon's adapters build
   queries with the arangojs `aql` template tag, which yields an `Aql` **object**; the
   translator takes a **string** and calls `aqlQuery.trim()`. Passing one to the other
   throws `TypeError: aqlQuery.trim is not a function` before the first query runs.
   142 of the 268 query blocks in the hexagonal ArangoDB adapters use the template form.

3. **It was never deployed, and it cannot be validated.** `DB_TYPE` appears in no
   deployment artifact — not in `docker-compose.yaml`, the chart, the Ansible env, the
   env templates, or CI. No ArcadeDB image is referenced anywhere in the deployment
   surface. The only live use was one developer's local `.env` (gitignored) against a
   manually started container; it did find a real defect — the ledger read's bare
   `FIRST(...)` — which is fixed and stays fixed.

The translator's own failure mode is the deeper problem: an unknown AQL clause is
**silently dropped or mangled** rather than refused, so a partially-translated statement
reads as a valid one and returns the wrong rows. Correcting 17 known defects does not
bound that surface; AQL→SQL is a language-to-language translation whose remaining gap
is unbounded, and without a deployment to test against no fix is provable.

## Decision

**There is no transparent database driver.** `DB_TYPE` and the ArcadeDB adapter are
removed from `components/shared/lib/db-connection-service.js`; the AQL→SQL translator,
the graph translator, the AQL parser prototype and their suites are deleted.

**If a second persistence backend is ever needed, it is built as a hexagonal adapter**:
one file per port under `src/adapters/<backend>/`, each writing that backend's own
native query language, wired by the composition root the way every other adapter is.
No query-language translation layer, no runtime interception, no `DB_TYPE`.

AQL remains the query language of the ArangoDB adapter and nothing else.

## Consequences

- **Positive**: one backend, one query language, no translation surface to keep correct.
  The hexagon's seam is the only place a second backend can enter, so the "which
  database?" question stops leaking into the domain layer.
- **Positive**: the domain-facing AQL stops being constrained by a second dialect. The
  hexagonal adapters write the AQL that reads best (single `FILTER` with `AND`, nested
  `FOR` joins, the `aql` template tag) instead of the subset a translator could express.
- **Negative**: a future ArcadeDB (or any other engine) is more work than a driver
  switch would have been — one adapter per port, written and tested against a real
  instance. That is the intended cost: it is bounded by the number of ports, and each
  piece is verifiable.
- **Neutral**: the ArangoDB query shapes that the translator's limits had bent are
  restored to their natural form (see the December-2026 revert).

## References

- The reverted effort: `components/shared/lib/aql-to-sql.js`, `arango-to-arcade-graph.js`,
  `translation/{aql-parser,ir}.js` and `tests/test-aql-*.js` (deleted).
- ADR okf-011 (no raw AQL exposed to agents) — the same principle one layer down: the
  query language is the adapter's business, never the caller's.
- ADR okf-024 (graph selection router) — mentions ArcadeDB only as a possible future
  persistence tier; this ADR is the decision on how that tier would be built.
