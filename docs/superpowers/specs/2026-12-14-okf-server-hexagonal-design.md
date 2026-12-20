# okf-server hexagonal refactor — design (the !1471 carry-over)

- **Date**: 2026-12-14
- **Status**: Approved (David, 2026-12-14 — "action these updates to the
  okf-server ... review the plans to ensure it does not break anything")
- **Outcome (2026-12-20)**: migration complete — `src/{domain,ports,adapters,host}`
  carry the whole service, the legacy tree is reduced to
  `services/authz-resolver-service.js` (residual shim, tracked by #2997). The
  branch merged; see the Outcome section at the bottom.
- **Component**: `components/okf-server`
- **Branch**: `refactor/okf-hexagonal` (delivered in stacked MRs; merged to `main` — 2026-12-20 outcome below)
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

| Point    | Decision                                                                                                                                                                                                                                                                                               |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Scope    | the whole okf-server                                                                                                                                                                                                                                                                                   |
| Delivery | long branch `refactor/okf-hexagonal`, stacked MRs per domain                                                                                                                                                                                                                                           |
| Layout   | global hexagon: `src/{domain,ports,adapters,host}`                                                                                                                                                                                                                                                     |
| Interior | onion/DDD: use cases, domain model, domain services                                                                                                                                                                                                                                                    |
| Gate     | `__tests__/architecture.test.js`, seeded from the BFF's gate and evolved past it: AST scan (acorn) over `require`/`import`/re-export/literal `import()` with string-escape decoding; rules C1, R1, C2, C3, C3-P (adapter packages), C4 (host out-of-src), H1 (composition roots only + absolute specifiers), S1 (services→barrel), dynamic-loader detection, `PORT_MEMBERS` single-homing, symlink ban; domain-purity ratchets D-ENV, D-DB, D-NET, D-CLOCK, D-RANDOM, D-TIMER, D-CONSOLE. Ratchets are equality-pinned per file and shrink-only (#3008) |
| Ports    | one port per business need, owned by the consuming domain; `assertPort` (`src/domain/port-check.js`) at construction                                                                                                                                                                                   |
| CQRS bus | not in v1                                                                                                                                                                                                                                                                                              |

## Dependency rule (identical to the BFF's)

| Rule | Meaning                                                                                                           |
| ---- | ----------------------------------------------------------------------------------------------------------------- |
| C1   | `domain/` imports only `domain/` and `ports/`                                                                     |
| R1   | `domain/` imports no package beyond `path`/`node:path` — no I/O library, no express, no shared-lib (any spelling) |
| C2   | `ports/` imports nothing concrete                                                                                 |
| C3   | an adapter imports only `ports/`, `domain/` and its own tool directory                                            |
| C4   | `host/` reaches legacy only through the ratchet (equality-pinned, shrinks only)                                   |
| H1   | only the composition roots (`src/host/main.js`, `src/host/composition.js`) require `src/adapters`                  |
| S1   | a legacy service reaches the composition barrel only through the ceiling shim's lazy delegation                     |

## Non-regression — what the BFF run taught (#2660)

**Legacy bug fixes must travel with the move.** !1471's open defect #2660:
the refactor's regenerated store LOST #2603's fix (a deterministic
`SORT u._key LIMIT 1` lookup) that lived only in the legacy file — when
`services/` is deleted, the loss becomes permanent. Rule for every
okf-server slice: before moving a file, sweep its issue-citing comments
(#NNNN) and the fixes they name; each fix lands in the `src/` replacement
in the SAME MR, and the legacy suites (unchanged during migration) must
pass against the new wiring.

| Level            | Mechanism                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------ |
| Unit/integration | the 125 existing jest suites keep their INTENT during migration; a suite MAY be edited when the module surface it drives changes (mock heads re-pointed at the deps-injected factory), never to weaken an assertion. 40 pre-existing suites were edited in the merged series - 35 of them by the host move alone (the require paths), the rest by the slices' mock re-pointing; new suites were added besides |
| Architecture     | the gate's ratchets (equality-pinned: a new forbidden edge is red, a stale ratchet line is red)        |
| Coverage         | never decreases (standing rule); a poorly covered domain gets a characterization test BEFORE its slice |
| Review           | slice-by-slice diffs                                                                                   |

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

`config.js, controllers, db, index.js, lib, middleware, routes, services,
validators, workers` — one line per area, each removed by the MR that
migrates it. `KNOWN_ADAPTER_IMPORTERS` / `KNOWN_HOST_LEGACY_IMPORTS` /
`KNOWN_DYNAMIC_REQUIRES` seed empty (src/ is empty; equality makes them
shrink-only from the first slice).

## Domain mapping (the slice plan; each slice's MR details its own files)

| Domain (src/domain/)             | Today's services                                                                                                                                                                                                                                                                                                                                                                                                            |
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

| MR   | Content                                                                                                                     |
| ---- | --------------------------------------------------------------------------------------------------------------------------- |
| 1    | `src/` skeleton + the gate + the seeded legacy allowlist (this MR — zero existing files touched)                            |
| 2..n | one domain per MR, in the order above (order may flex; repository/ first — it is the serving core every other domain reads) |
| last | cleanup: empty allowlist, delete the old files, entry point `src/host/main.js`                                              |

Each MR branches from the previous one, is reviewed on its slice diff, and
merges only with a green pipeline.

## Outcome (2026-12-20)

- Delivered: every legacy module moved into `src/{domain,ports,adapters,host}`;
  entry point `src/host/main.js`; composition barrel `src/host/composition.js`.
  `LEGACY_ALLOWLIST` holds only `services` — the single surviving shim is
  `services/authz-resolver-service.js` (pinned in the gate's
  `KNOWN_HOST_LEGACY_IMPORTS` and `S1` edge list; tracked by #2997).
- The gate was hardened after the migration (#3008): AST-based scan, the
  bypass vectors closed, and the domain-purity rules D-* added with
  equality-pinned ratchets (#3009/#3010 shrink the remaining debt).
- Open follow-ups: #3009 (domain DB access behind store ports), #3010
  (transports, clocks, classifier, port asserts), #3011 (composition barrel
  cleanup), #3012 (docs), #2997 (authz-resolver port).
