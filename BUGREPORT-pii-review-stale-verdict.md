# Bug 3 — Publish dialog PII verdict goes stale when a scan completes while the dialog is open

**Component:** gov-chat-frontend (`OkfPiiReviewSummary`) · **Severity:** medium (misleading
compliance verdict at publish time; not publish-blocking) · **Status:** fixed locally
(patch below; rebuild ships it) · Found 2026-11-30 (Belarus demo hardening)

## Summary

The personal-data check banner in the publish dialog renders the verdict computed from a
concept list read **once, when the dialog opens**. If a repository PII scan finishes while
the dialog is open, the server state flips to "all pages clean" but the banner keeps
rendering the pre-scan verdict ("Not scanned — N page(s) never scanned"), because nothing
re-triggers the concept read. A steward publishing at that moment sees a false UNKNOWN
verdict for a repository that is fully scanned and clean.

This is the same stale-view class the component was built to kill (2026-10-13 incident
comment: "the verdict at publish time is a fresh read rather than whatever the screen
happened to be holding") — but freshness is only guaranteed at dialog-open time, not
across a scan landing mid-dialog.

## Environment

- Demo replica of genie-ai @ main, 2026-11-30; okf-server + frontend from source.
- Repo `mfa-gov-by-full-crawl` (107 crawled pages).

## Reproduction

1. Crawl sources into a repo (concepts land with `pii_state == null` → "never scanned").
2. Open the publish dialog (Studio Dashboard → Publish). `PiiReviewSummary` reads the
   concept list → renders "Not scanned (107 page(s) never scanned)" — correct at this
   instant.
3. Run the repo PII scan (`POST /:repo_id/pii-scan {scope:"concepts"}`) — completes
   107/107 clean, `pii_scan_status = "complete"` (verified in `okf_pii_scan_runs`,
   `okf_concepts_meta`, `okf_repositories`).
4. Click Publish in the still-open dialog. The banner STILL reads
   "Not scanned … no completed personal-data scan covers this repository (107 page(s)
   never scanned)".

Observed on 2026-11-30 with a real publish (v1 minted + zip stored — the banner is
informational and does not block, which makes the false verdict easier to miss).

## Root cause

`PiiReviewSummary.vue` — the verdict is `computePiiReview({ repo, concepts, … })` where:

- `concepts` comes from `mapGetters('okf', ['conceptsByRepo'])`, populated only by
  `load()` → `okf/fetchConcepts`;
- `load()` is triggered solely by the `repoId` watcher (`immediate: true`).

When the scan completes, `RepoEditor.onRepoPiiRescanned` → `okf/fetchRepos` updates the
repo row (`pii_scan_status`, `pii_scanned_at`), which the summary receives as the `repo`
prop — but a prop update does not re-run the concept read, and no watcher exists for it.
The Vuex concept cache stays pre-scan indefinitely.

Server side is correct end-to-end: the scan persists per-concept `pii_state: "clean"`
(`okf_concepts_meta`), the repo marker (`pii_scan_status: "complete"`), the scan run
(`okf_pii_scan_runs`), and `GET /api/okf/repos/:id/concepts` serves the clean projection.

## Fix (applied locally)

`components/gov-chat-frontend/src/components/okf/editor/PiiReviewSummary.vue` — re-read
when the scan marker moves:

```js
watch: {
  repoId: { immediate: true, handler() { this.load(); } },
  'repo.pii_scan_status'() { this.load(); },
  'repo.pii_scanned_at'()  { this.load(); }
}
```

(`load()` is already epoch-guarded against overlapping reads; `fetchConcepts` dedupes.)

Rebuilt frontend, verified: new bundle served, container healthy; reopening the publish
dialog renders "Scanned — nothing found".

## Verification after fix

- Hard refresh → reopen publish dialog on the same repo → verdict "Scanned — nothing
  found" (107/107 clean).
- Server-side re-checked at verdict time: `GET /concepts` → 107 rows, all
  `pii_state: "clean"`.

## Notes for upstream

- Alternative fix: `onRepoPiiRescanned` (RepoEditor.vue:785) could also dispatch
  `okf/fetchConcepts` — but the watcher in the summary fixes every surface that embeds it
  (StudioDashboard publish-ask, RepoEditorShell), not just the editor route.
- Related latent nit: `onRepoPiiRescanned` refreshes only repos, not concepts — any other
  consumer of `conceptsByRepo` stays stale after a scan. A store-level invalidation on
  scan completion would cover all consumers.

## Resolution (2026-12-01, updated)

**Fixed upstream as #2227** — `4012a801 fix(frontend): the publish
verdict does not go stale when a scan completes (#2227)`, inherited from
`main`. Same watcher design as our local `46642cab` (single watcher over
a scan identity key of repo_id + status + timestamp), plus a store-level
refresh in `okf.js` and 100 lines of tests
(`pii-publish-banner.test.js`). Theirs preferred: our duplicate commit
`46642cab` was **dropped in the 2026-12-01 rebase of `release/belarus`
onto `upstream/main`** (gitflow: fixes land on main, release branches
inherit them; branch-specific work stays).
