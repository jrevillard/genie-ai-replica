# okf-server hexagonal refactor — design (the !1471 carry-over)

- **Date**: 2026-12-14
- **Status**: Delivered (2026-12-20) — merged to `main`; the last remaining
  `services/` file (`authz-resolver-service.js`) is tracked by #2997
- **Component**: `components/okf-server`
- **Branch**: `main` (delivered as stacked MRs; `refactor/okf-hexagonal` and
  the per-domain branches are the history)
- **Reference**: the BFF's model — spec
  `docs/superpowers/specs/2026-12-07-bff-hexagonal-refactor-design.md`
  and gate `components/gov-chat-backend/__tests__/architecture.test.js`,
  both on the branch `refactor/bff-hexagonal` (!1471, open at the time
  of writing — the pointers dangle on main until it merges)

## Context (measured 2026-12-14)

96 product files, ~51 800 non-test LOC: 70 services (+converters/, pii/),
9 controllers, 5 route files, 4 middleware, db/collections.js, 2 validators,
1 worker, lib/conditional-get.js; 61 product files import shared-lib; I/O
libraries in product code: arangojs x7, axios x5, express x6, fs/http/https.
125 jest suites (115 under okf-server + 10 under shared/lib, which the jest roots include). TWICE the BFF the model was built on.

## Decisions

| Point    | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope    | the whole okf-server                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Delivery | stacked MRs per domain, merged to `main` (waves L1-L22, D1-D5k, #2998)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Layout   | global hexagon: `src/{domain,ports,adapters,host}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Interior | onion/DDD: use cases, domain model, domain services                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Gate     | the BFF's `architecture.test.js` model, now 32 tests over an AST scan (acorn): C1, R1, C2, C3, C4 (host reaches only `src/{host,domain,ports,adapters}` and `shared-lib`, plus the legacy ratchet), C3-P (adapter packages pinned per tool dir), H1 (`main.js` + `composition.js`; absolute/ESM/aliased specifiers and fixture self-tests), S1 (`services/` -> barrel edges), PORT_MEMBERS (#2998: exported list + `assertPort` passes the imported identifier), no symlinks under `src/` or `services/`, the dynamic-load ratchet, and the domain purity ratchets D-ENV, D-DB, D-NET, D-CLOCK, D-RANDOM, D-TIMER, D-CONSOLE |
| Ports    | one port per business need, owned by the consuming domain; each port exports `PORT_MEMBERS` (#2998); `assertPort` (`src/domain/port-check.js`) at construction on both ends                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| CQRS bus | not in v1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

## Dependency rule (identical to the BFF's)

| Rule         | Meaning                                                                                                                            |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| C1           | `domain/` imports only `domain/` and `ports/`                                                                                      |
| R1           | `domain/` imports no package beyond `path`/`node:path` — no I/O library, no express, no shared-lib (any spelling)                  |
| C2           | `ports/` imports nothing concrete                                                                                                  |
| C3           | an adapter imports only `ports/`, `domain/` and its own tool directory                                                             |
| C4           | `host/` reaches legacy only through the ratchet (equality-pinned, shrinks only)                                                    |
| H1           | only the composition roots (`src/host/main.js`, `src/host/composition.js`) require `src/adapters`                                  |
| S1           | `services/` reaches the composition barrel only through the surviving edge (equality-pinned: `services/authz-resolver-service.js`) |
| C3-P         | adapter package imports are pinned per tool directory (equality-pinned map)                                                        |
| PORT_MEMBERS | every port exports `PORT_MEMBERS`; `assertPort` passes the imported identifier, never an inline list (#2998)                       |
| D-*          | domain purity ratchets: no ambient env/argv, DB, network, clock, randomness, timers or console (equality-pinned debt lists)        |

## Non-regression — what the BFF run taught (#2660)

**Legacy bug fixes must travel with the move.** !1471's open defect #2660:
the refactor's regenerated store LOST #2603's fix (a deterministic
`SORT u._key LIMIT 1` lookup) that lived only in the legacy file — when
`services/` is deleted, the loss becomes permanent. Rule for every
okf-server slice: before moving a file, sweep its issue-citing comments
(#NNNN) and the fixes they name; each fix lands in the `src/` replacement
in the SAME MR, and the legacy suites (unchanged during migration) must
pass against the new wiring.

| Level            | Mechanism                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit/integration | the 125 existing jest suites keep their INTENT during migration; a suite MAY be edited when the module surface it drives changes (mock heads re-pointed at the deps-injected factory), never to weaken an assertion. 40 pre-existing suites were edited in the merged series - 35 of them by the host move alone (the require paths), the rest by the slices' mock re-pointing; new suites were added besides |
| Architecture     | the gate's ratchets (equality-pinned: a new forbidden edge is red, a stale ratchet line is red)                                                                                                                                                                                                                                                                                                               |
| Coverage         | never decreases (standing rule); a poorly covered domain gets a characterization test BEFORE its slice                                                                                                                                                                                                                                                                                                        |
| Review           | slice-by-slice diffs                                                                                                                                                                                                                                                                                                                                                                                          |

## okf-server-specific traps (not in the BFF plan)

- jest finds ZERO tests in `.claude` worktrees: the untracked
  `jest.worktree.config.js` must exist before any local run and NEVER commits.
- prettier gates every touched JS file — gate every push on
  `prettier --check` (the `lint:config-validator` red on !1487 was exactly this).
- `scripts/okf-testing-lab` helpers are REQUIRED by okf-server jest suites
  (c40e9ea03): a slice that moves `services/` updates those helpers' require
  paths in the SAME slice.
- The Dockerfile/image: a slice that moves the entry point or module graph
  updates the image build in the SAME MR (never two live implementations).
- shared-lib: ALL DB access goes through the shared db-connection-service
  singleton (standing rule) — it becomes the arangodb adapter's engine behind
  per-domain store ports; the singleton stays the only arangojs talker.

## Starting allowlist (the ratchet seeds NON-EMPTY)

The allowlist was seeded with `config.js, controllers, db, index.js, lib,
middleware, routes, services, validators, workers` — one line per area, each
removed by the MR that migrated it. Only `services` remains, carrying the
residual `services/authz-resolver-service.js` (#2997).
`KNOWN_ADAPTER_IMPORTERS` and `KNOWN_DYNAMIC_REQUIRES` are empty;
`KNOWN_HOST_LEGACY_IMPORTS` pins the two host edges onto that residual shim.

## Domain mapping (the slice plan; each slice's MR details its own files)

| Domain (src/domain/)             | Legacy `services/` files (historical)                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repository/`                    | repository-service, lifecycle-service, version-service, graph-lifecycle-service, graph-retract-service, concept-meta/rename/dedup/splitter/split-operation/ceiling, producer-service, backing-file-service, bundle-export-service, frontmatter-service, safe-frontmatter, parser-service, validation-service, okf-vocabulary, slug, type-inference-service, forbidden-collision-detector, injection-sanitizer, edge-service |
| `access/`                        | scope-authz-service, access-control-service, access-holders-service, keycloak-access-service, authz-resolver-service, service-token, audit-service                                                                                                                                                                                                                                                                          |
| `import/`                        | ingest-service + ingestWorker (workers/), crawl-conversion-service, crawl-identity, converters/ (csv, xlsx, tableConcepts, topics), job-registry, async-job-gate, keyed-gate, pii-service, pii-ack-currency, contextual-budget-mirror                                                                                                                                                                                       |
| `conformance/` (the Testing Lab) | conformance-service, evaluation-context-service, evaluation-pairing-service, head-suite-service, head-test-service, head-failure-classes, ragas-suite-service, ragas-attribution-service, ragas-availability-service, ragas-sidecar-client, run-pool                                                                                                                                                                        |
| `model-config/`                  | model-config-service, vllm-model-cache, llm-url, llm-window, llm-curation-service, adaptive-llm-call, llm-transient-errors                                                                                                                                                                                                                                                                                                  |
| `studio/`                        | studio-draft-service, topic-link-authoring-service, retrieval-config-service, route-knobs                                                                                                                                                                                                                                                                                                                                   |

Tool directories under `src/adapters/`: `arangodb` (via the shared
db-connection-service singleton), `keycloak`, `docrepo`, `pii`,
`ragas`, `vllm`. The mapping is the starting proposal; each slice's MR
names its exact moves.

## Delivery plan (stacked MRs)

| MR   | Content                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------- |
| 1    | `src/` skeleton + the gate + the seeded legacy allowlist (merged)                                                         |
| 2..n | one domain per MR, in the order above (merged: waves L1-L22 and D1-D5k, #2711)                                            |
| last | cleanup: delete the old files, entry point `src/host/main.js` (merged); allowlist shrunk to the residual `services/` area |

Each MR branched from the previous one, was reviewed on its slice diff, and
merged only with a green pipeline. The cleanup is complete except for
`services/authz-resolver-service.js` — its two host edges remain in
`KNOWN_HOST_LEGACY_IMPORTS` and are tracked by #2997.
