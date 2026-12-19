# okf-server hexagonal — MR 2 (domain/repository: repository-service) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:test-driven-development
> governs every step. The gate (`__tests__/architecture.test.js`) and the 5 repository
> suites are the non-regression net; the #2660 lesson governs the move.

**Goal:** Move `services/repository-service.js` (1574 LOC) into the hexagon: pure domain
rules in `src/domain/repository/`, AQL execution in `adapters/arangodb/repository-store`,
the port shaped from the domain's need, wired by injected deps — legacy file deleted in the
SAME MR, 15 callers rewired, 5 suites green against the new wiring.

**Spec:** `docs/superpowers/specs/2026-12-14-okf-server-hexagonal-design.md` (§ Domain
mapping — the slice refines its repository/ row to THIS one service; the row's other
services come in later slices).

**The #2660 sweep (fixes that MUST travel):** #1774 (naming SSOT: intentName, blank-name
rules at create/rename), #1699 (blank name is no name; clone keeps the derived default),
#2191 (list projections IN THE QUERY; head truncation), #2193+#2200 (the catalogue marker
computed over the authorised set — NOT in getById), #2202 (the availability verdict on the
card), #2335 WI-4a (the head-tuning ledger + its projection), #2196 (cursor/lease
internals), #2438/#2227 (PiiReviewSummary reads the STORE row), #925 W8 (deletion_reason
trim+cap, whitespace-only is not a reason), #978 (the retracted lifecycle lane), #2340
(lean mode). All are in-code behavior pinned by the 5 suites — they travel by moving the
code and by the suites passing against the new wiring; each is re-verified by name in
Task 5 Step 3.

## Global Constraints

- Branch `refactor/okf-hexagonal` (carries MR1). One MR, one source of truth:
  `services/repository-service.js` is DELETED in this MR.
- R1 is the forcing function: `src/domain/**` cannot import shared-lib (logger, tracing,
  metrics, db-connection-service) — everything I/O arrives by injection.
- The gate stays green (C1/C2/C3/C4/H1 + ratchets); the adapter's shared-lib specs are
  logical (target null) and legal in C3.
- 15 product callers rewired in this MR: services/{arango-errors, backing-file-service,
  concept-rename-service, graph-lifecycle-service, head-suite-service, head-test-service,
  ingest-service, lifecycle-service, ragas-suite-service, studio-draft-service,
  topic-link-authoring-service, validation-service, version-service},
  controllers/{access-controller, repository-controller}, each require line → the new
  domain module path (+ repository-service's own internal self-references).
- Test files moved with the code: repository-service.test.js,
  repository-service.update.test.js, repository-service.lean-getbyid.test.js,
  repository-service.frontmatter-history.test.js (they test the domain's rules — the
  behavior net, unchanged except their require path); repos-routes.test.js stays put.
- coverage never decreases; run `jest --coverage` on the touched suites before review.

---

### Task 1: The port

**Files:**

- Create: `src/ports/repository-store.js` (JSDoc typedefs, no imports — C2)

**Interfaces (Produces):** `RepositoryStore` — the operations the domain names, shaped
from its need (NOT arango's vocabulary): insertRepository, copyRepositoryFork,
listSummaries({domain, authz, cursor, limit, projection}), findById, findForUpdate,
updateFields, renameGraphIfOwner, deleteRegistryRow, catalogueMarker, indexingPending,
failedCounts, conceptCounts, appendLedgerRows, ledgerFor, ledgerSince, frontmatterHistory,
frontmatterAt. Pure data in/out; errors classified by the adapter into {notFound} /
{uniqueViolation} / rethrow.

- [ ] Step 1: write the port with JSDoc types (a port with no code has no unit test — its
      contract test is assertPort in Task 2)
- [ ] Step 2: prettier --check + eslint the file

### Task 2: The adapter

**Files:**

- Create: `src/adapters/arangodb/repository-store.js`
- Create: `src/domain/port-check.js` (copied verbatim from the BFF's
  `src/domain/port-check.js` on refactor/bff-hexagonal — assertPort)
- The AQL bodies, collection names, cursor paging, error classification
  (ARANGO_NOT_FOUND / ARANGO_UNIQUE_VIOLATION / notFoundAsNull / findExampleOrNull),
  getDb() (shared db-connection-service — a logical spec, legal here) move VERBATIM from
  the legacy file.

- [ ] Step 1: extract every AQL site per the port op list; each adapter function is the
      legacy function's query half, unchanged in behavior (same AQL text, same binds)
- [ ] Step 2: assertPort(store, 'repository-store', [...]) at the factory's end
- [ ] Step 3: the C3 gate test stays green (the adapter imports only its own directory,
      ports, domain); run the gate

### Task 3: The domain

**Files:**

- Create: `src/domain/repository/service.js` — factory `createRepositoryService(deps)`;
  deps = { store, logger, tracer, metrics, audit, pii, graphRetract, backingFiles,
  graphLifecycle, ragasAvailability, conceptMeta, frontmatter, slug, conformance, uuid,
  clock }
- Create: `src/domain/repository/model.js` — the pure parts: RepoError, LIFECYCLE_STATES,
  assertValidName, scopeFilters, encodeCursor/decodeCursor, toResponse/toSummary,
  ledgerRowsFor, assertAuthzSet, recordOp
- Transform rules, mechanical and reviewable per diff hunk: `logger.X(` →
  `deps.logger.X(`; getDb() + inline AQL → the matching `deps.store.<op>(...)`;
  require('./audit-service') etc. → deps; uuid/luxon → deps (uuid is pure but R1 forbids
  ALL packages beyond path — inject it); sibling-service calls stay deps calls with the
  same contracts (their own migration is a later slice).
- The orchestration halves stay in the domain: create's naming rule → store.insert →
  graph bookkeeping → audit → log; update's rename rule → graph move → ledger; remove's
  lifecycle guard → cascades (each cascade's try/catch + non-fatal warn preserved
  verbatim).

- [ ] Step 1: write model.js (pure, no deps) + its unit tests FIRST for the pieces the
      existing suites do not already pin (assertValidName edges, cursor round-trip,
      scopeFilters shapes) — RED then GREEN
- [ ] Step 2: write service.js as the orchestration halves over the port; NO AQL in the file
- [ ] Step 3: gate green (C1: domain imports only domain+ports; R1: no package beyond path
      — the sibling calls arrive as deps, not requires)

### Task 4: The composition point (legacy side, temporary)

- [ ] Step 1: rewire the 15 callers: require('./repository-service') →
      require('../src/domain/repository/service') + a module-level
      createRepositoryService({...}) built once with the arangodb adapter. The wiring
      duplicated per legacy caller is the BFF's documented interim (the composition-root
      slice collapses it); keep the construction in ONE place per caller file.
- [ ] Step 2: DELETE `services/repository-service.js`; the gate's dynamicRequires scan
      must not regress; NO shim file (one source of truth).

### Task 5: Tests

- [ ] Step 1: move the 4 repository-service suites to `__tests__/domain/repository/`;
      the ASSERTIONS are the behavior net and stay untouched — the MOCK HEADS are
      restructured to construction (the BFF precedent: its query-service migration
      restructured its suites the same way; the old "suites unchanged" promise assumed a
      module-level surface the deps-injected factory cannot keep). Each suite builds
<<<<<<< HEAD
      `createRepositoryStore({ getDb: async () => arangoMockDb })` +
=======
      `createRepositoryStore({ getDb: async () => arangoMockDb, ensureTreeIndex: jest.fn() })` +
>>>>>>> origin/main
      `createRepositoryService({ store, logger, tracer, metrics, ...sibling fakes })` from
      its existing arango-mock; every `repoService.X(...)` call site renames to
      `svc.X(...)`. A changed ASSERTION needs a written justification (design §
      method guarantee 3)
- [ ] Step 2: FULL suite green (125+ suites); jest --coverage on the moved suites —
      coverage never decreases
- [ ] Step 3: the #2660 re-verification: each fix in the sweep list, asserted by the test
      that pins it, named in the MR description

### Task 6: Ship

- [ ] Step 1: eslint + prettier --check every touched file
- [ ] Step 2: commit, push, MR (stacked on MR1, merged); CI watch to terminal;
      /code-review + /security-review + /simplify rounds; merge-ready report

## Review Focus

- The AQL text moved VERBATIM: a "cleaned up" query is a behavior change (the #2191
  projections and the #2193+#2200 marker query are the fragile ones — diff the AQL strings
  byte-for-byte in review).
- The non-fatal cascade contract in remove(): each warn-and-continue stays
  warn-and-continue (the suites pin idempotent deletes — the #1353 racing-delete success).
- The deps injection must not let the domain reach shared-lib through a require inside
  src/domain (R1 catches that) — a caller-side legacy require passed as deps is legal and
  intended (the caller is outside the hexagon until its own slice).
- luxon: the legacy file requires it at top — if it is only nowIso()'s clock, inject
  `clock` (a now() stub in tests, real Date in the wiring) and verify no format strings
  change.
