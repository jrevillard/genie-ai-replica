# PII scan-in-flight verdict (#2432) — wave record

- **Issue**: #2432 (type::bug, area::frontend) — "PII review banner reads 'Not scanned' while a
  rescan is actively running". Jerome's triage 2026-12-08: primary fix surface is the frontend
  verdict; the server-side 'scanning' placeholder alternative (scanRepoConcepts) NOT taken.
- **MR**: !1322 — branch `feat/okf-2432-scan-inflight`, worktree `okf-drain-2432`, off merged
  main 8d3ef9bbc (the !1320 follow-up merge).
- **Symptom**: during a repo-wide PII concept rescan the publish banner rendered 'Not scanned'.
  Root cause in code: `bucket()` maps every state outside clean/hit/error to `unscanned`
  (piiReview.js:63-69) and `computePiiReview` returns PII_UNSCANNED when `counts.unscanned > 0`;
  on a RESCAN of a previously-complete repository the stale cached rows read all-clean — a false
  PII_CLEAN while the scan rewrites every row.
- **Fix (frontend-only)**:
  - `piiReview.js`: `computePiiReview` gains `scanning` — while it holds the verdict is
    PII_CHECKING, overriding every row-derived verdict (ordered BEFORE readFailed: a running scan
    will re-ask the question the failed read could not answer). New `isPiiScanRunLive(run)` next
    to PII_RESCAN_MAX_MS (one ceiling, one home).
  - `store/modules/okf.js`: `piiScanRuns` state (repo_id → { scan_key, armed_at }). ARMED in
    `okf/startRepoPiiScan` — the ONE place every starter passes through (editor control,
    Validate step, AutocorrectPanel post-apply fire-and-forget). SETTLED by the poller follows at a
    terminal observation (done/failed — PiiRepoRescan.vue + Validate.vue); NOT settled on a follow
    that did not reach terminal (poll error / timeout — fail closed). ALSO settled by the
    `scanCompleted` row transition in `upsertRepo` (first completion; a rescan of an
    already-complete repo never transitions). Expired by `isPiiScanRunLive` at the same
    15-minute horizon the pollers stop following at.
  - `PiiReviewSummary.vue`: passes `scanning: piiScanRunning(repoId)` into the verdict.
  - i18n: NO new keys — the existing checking copy ('Checking…' / 'Reading the personal-data state
    of every page…') is true for a running scan; reusing it keeps 14 locales untouched.
- **Known residue (accepted)**: a scan started OUTSIDE the session (another tab, a page reload
  mid-scan, a server-side start) is invisible to the store flag — the banner computes from the rows
  until that scan completes (the #2227 completion half still refreshes it). Closing that window
  needs the server-side 'scanning' stamp on the repo row (the coordinated alternative) — filed
  residue, not silently dropped.
- **Tests (RED-first, all witnessed)**: 16 new — 4 verdict (pii-review-verdict.test.js), 2 banner
  (pii-publish-banner.test.js), 4 store (okf-actions-coverage.test.js), 3 + 3 poller settle
  (editor-pii-rescan.test.js / validate-pii-rescan.test.js, harnesses record commits). RED
  witnessed: verdict 'clean'/'unreadable'/'undefined' vs 'checking'; banner stays clean over an
  armed run; settle commits empty. GREEN: 187 suites / 5057 tests pass (full frontend suite,
  twice — before and after the okf.js dedupe repair). ESLint + prettier clean on all ten files.
- **Repair during the round**: three after-mode inserts double-stamped their anchor line in okf.js
  (duplicate object keys — eslint caught, runtime had silently tolerated); fixed by
  fixdup2-2432.js against the prettier-reflowed shapes.
