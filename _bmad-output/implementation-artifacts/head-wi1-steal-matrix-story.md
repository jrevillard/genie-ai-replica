# Story — #2332 (WI-1): Steal Matrix — the carrier-wide worklist (Studio + okf-server)

**Evidence (issue #2332):** Explain Failures is per-repo; with dozens of repos in a
carrier nobody finds the thieves. The data already exists per run
(`payload.summary.steals[]`, keyed by repo_id, counts only — the per-rival queries
and margins ride `payload.results[]`). WI-1 surfaces it as one matrix: who stole
what, how narrow the margin was, and whether the rival is even in the bound
carrier (fix access, don't tune heads).

## Security baseline (recorded BEFORE any modification, 2026-12-03)

Baseline ran over the steal-matrix paths on fresh origin/main (5f82df1ea):
one **Medium (0.85)** and one **Low (0.7)** — both end FIXED in this change set
(they sit exactly in the paths this wave touches):

- **Finding 1 (Medium, data exposure)**: the #2303 rival legs persist
  rival-derived verbatim content into explain docs — `pair.rejected[].reason`
  embeds the rival's own frontmatter tag values and up to 60 chars of the
  rival's benchmark query text; `proposed_tags`/`llm_note` are rival-authored —
  and `GET .../explain/:run_key` is READ scope on the UNDER-TEST, so a caller
  who cannot traverse the rival reads rival content across the 6-1c fence.
  **Fix (read-time redaction)**: `getExplainFailures` keeps every pair's
  identity + counts + the victim's own stolen queries, but strips
  `proposed_tags`/`rejected`/`llm_note` for any rival the CALLER does not
  traverse — the traversal check IS the family's own gate
  (`repositoryService.getById(rival, { authz })`, the same one the write-side
  legs hit; no hand-derived authority). Null authz (superadmin posture, same
  as getById) keeps the full view. Rival-identity aggregates stay (accepted
  baseline posture, for-the-record #2).
- **Finding 2 (Low, defense-in-depth drift)**: `getRunSuite` ignores the 4th
  opts arg the controller already passes; `getExplainFailures`, `listRuns`,
  `getRecommendJob` take no opts at all — no `getById` pre-flight, so a
  SOFT-DELETED repo's run history stays readable while every sibling endpoint
  404s it. **Fix**: the family pre-flight (bare
  `await repositoryService.getById(repoId, { authz })` — getById throws the
  canonical 404) on all four, with the controller threading `readOpts(req)`.
- **For-the-record #1 (design pin, honored from scratch)**:
  `readFrontmatterFromRepoDoc` performs NO authz — the drawer fetches the
  RIVAL's frontmatter through the rival's own read-scoped path
  (`GET /api/okf/repos/:rival_id`; a 404 renders an honest "restricted" note).
  The steal-matrix endpoint NEVER bundles rival frontmatter.
- Clean categories: AQL bind params, route guards, carrier/binding narrowing
  (no parameter widens a carrier), crypto, injection, frontend fetch surface.
- Accepted posture (for-the-record #2): rival identity + per-rival aggregates
  (by_repo/by_name/count/in_carrier) already serve to under-test read-scoped
  callers — the matrix formalizes exactly this class and adds NO rival content.
  `stolen_queries[]` are the VICTIM's own positive queries.

## Design

### Backend

- **`stealMatrix(repoId, opts)`** in head-suite-service.js: the family
  pre-flight → run resolution (named `run_key` pinned to the repo, anti-
  enumeration 404; else the repo's latest run — the `forbiddenCollisionCards`
  shape) → aggregate lost positives by winner: `lostPositive(r) && r.winner &&
  r.winner !== repoId`, per rival `{ rival_repo, rival_name (row winner_name,
  reconciled from summary.steals[].by_name — the run resolved it against the
  FULL sibling list), stolen_count, stolen_queries[] (the victim's own
  queries), margin_min (measured, null when the row carried none), in_carrier
  (payload.carrier.repo_ids; true when the run recorded no carrier — the
  explain legs' convention), last_run, note (the out-of-carrier rows carry the
  issue's exact sentence: 'rival lies outside the bound carrier — fix access,
  don\'t tune heads') }`, sorted stolen_count desc then rival_repo. Returns
  `{ repo_id, run_key, run_created_at, rows, total_stolen, carrier_size }`;
  no run → 200 `{ rows: [], note }` (nothing measured ≠ no thieves).
- **Route**: `GET /:repo_id/routing-steal-matrix` (`requireRepoScope read`) —
  the issue's `/head-tests/steal-matrix` is guidance; the code family is
  `routing-*`. Controller passthrough with `readOpts(req)`, `?run_key=`.
- **Drift law** (the issue's non-negotiable): `total_stolen` MUST equal
  `sum(summary.steals[].count)` whenever the run's `summary.steals` is
  non-null — pinned by test on a fixture where both are computed.
- **`context=` deferred, honestly**: the run's OWN recorded carrier is the
  bound set (the run is the frozen experiment); re-resolving a caller-supplied
  context at read time is #2102 machinery (out-of-scope fence). Noted in the
  issue thread at MR time.

### Baseline-fix backend

- Pre-flight on `getRunSuite` (opts already arrive — use them),
  `getExplainFailures` (+4th opts param, controller threads readOpts),
  `listRuns` (+opts), `getRecommendJob` (+opts).
- Read-time redaction in `getExplainFailures` (Finding 1) as designed above.

### Frontend (TestingLabDialog)

- "Steal matrix" tab (after Suites): fetch through a new store action →
  `headTestService.stealMatrix(repoId, runKey?)`. Matrix table
  (rank, rival name, stolen count, min margin, carrier pill, last run) —
  rows render in the server's sort order. Row click → drawer: stolen queries
  list + the victim's own scope (frontmatter from the already-loaded repo) +
  the rival's scope fetched through `GET /repos/:rival_id` (404 → the honest
  restricted note). Proposal chips arrive with WI-2 — the drawer leaves the
  slot. DS primitives, Options API, existing paradigms, tips follow buttons,
  `data-test-id` handles (`steal-matrix-row-<rival_repo>`), i18n ×14.

## Tasks (TDD — every contract watched RED first)

1. Story + baseline record (this file).
2. Backend RED: `stealMatrix` service tests — drift law, out-of-carrier note,
   empty matrix, named-run 404, no-run honest envelope, pre-flight (ghost +
   authz rides), name reconciliation from summary.steals → GREEN fn + export.
3. Route + controller + surface pin (read scope, literal path) → tests GREEN.
4. Baseline-fix RED: soft-deleted repo 404s on all four readers (getById
   rejects); controller assertions updated for the threaded opts; redaction
   tests (locked rival strips authored fields, keeps identity + victim
   queries; null authz keeps full; out-of-carrier note preserved) → GREEN.
5. Frontend RED: the tab renders, rows sorted, drawer opens with victim
   queries + self scope + rival scope, restricted note on rival 404 → GREEN
   (component + service + store + i18n ×14).
6. Full suites (okf-server + frontend) + coverage above baseline + prettier +
   node --check + lint ground truth.
7. Local deploy (okf-server + frontend, marker+route gated) + smoke
   `__smoke2332` (matrix endpoint envelope + drift + drawer UI on live data).
8. /code-review (high) → fix cycle → /simplify → /security-review on the full
   diff → verification-before-completion.
9. MR `feat/okf-steal-matrix` → main, `Closes #2332`, squash at merge time.

## Bookkeeping

CHANGELOG [Unreleased]/Added; this story rides the MR; the family memory
(project_head-tuning-wi-family) carries the deferred items.
