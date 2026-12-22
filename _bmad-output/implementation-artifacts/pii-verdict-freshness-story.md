# #2227 — the publish verdict does not go stale when a scan completes

**Story:** the personal-data check banner in the publish dialog rendered the
verdict from a concept list read **once, at dialog-open**. A repository PII
scan that finished while the dialog was open left the banner on the pre-scan
verdict — a false UNKNOWN on a fully-scanned-clean repository. Observed on a
REAL publish (2026-11-30, repo `mfa-gov-by-full-crawl`, 107 pages).

## The defect — two halves, one cause

The verdict is computed by `computePiiReview({ repo, concepts, loaded })`
(`components/gov-chat-frontend/src/components/okf/piiReview.js`). Its two
inputs were both stale after a scan completed:

| input | where it came from | why it went stale |
|---|---|---|
| `concepts` | the store's `conceptsByRepo` cache, read once by the `repoId` watcher | the scan changed every concept's `pii_state` **server-side**; the cache still held the pre-scan states |
| `repo` | the `repo` PROP | the dashboard's publish-ask holds a **snapshot** of the row (the object as it was when the dialog opened) — a prop update never re-ran the read, and the snapshot never saw the completion |

The server was correct end-to-end (per-concept `pii_state: "clean"`, the repo
marker, the scan run, the clean projection on `GET /concepts`). The CLIENT
held a stale picture of it.

## The fix

### 1. The component reads the LIVE row and re-reads on a completion

`components/gov-chat-frontend/src/components/okf/editor/PiiReviewSummary.vue`

- a new `liveRepo` computed — the **store's** row when the store knows the
  repository, the prop otherwise. The prop can be a snapshot (the dashboard's
  publish-ask); the store's row is the live one.
- the verdict is computed from `liveRepo`.
- ONE watcher over the scan's **identity** (`repo_id | pii_scan_status |
  pii_scanned_at`) re-reads the concept list when a scan completes.

**Why ONE watcher and not one per field:** a completion changes BOTH the
status and the timestamp, so two watchers fire twice — two full concept-list
crawls, the second superseding the first (the store's generation guard
discards the first). The measured difference: the first cut read the list
**3 times** where one read is correct.

**Why the repository id rides in the key:** a repository **switch** also
changes the scan fields. The key's repository part tells the two apart — the
switch's read belongs to the `repoId` watcher; this watcher is about the scan
of the repository on screen. Without that, every repository switch cost a
second, superseded read.

### 2. The store invalidates the cached concept list on a completion

`components/gov-chat-frontend/src/store/modules/okf.js` — `upsertRepo`

A scan completion changes every concept's `pii_state` server-side, so the
rows the cache holds are the PRE-scan states. Three consumers read that
cache: the publish banner, the editor's concept list, and the flagged-pages
count (`RepoEditorShell`). The invalidation covers all of them, not just the
banner.

**The transition is the trigger, never the state:**

```js
const scanCompleted =
  !!prev && prev.pii_scan_status !== 'complete' && repo.pii_scan_status === 'complete';
```

The `!!prev` matters: a repository seen **already-scanned for the first
time** (the editor read its concepts, then the repos list arrived) is the
first sighting, not a completion — without it, that first list load would
throw away the list the editor was showing.

## The false all-clear — the direction that matters

The store invalidation EMPTIES the cache. A scanned repository with an empty
concept list computes as **CLEAN** — so the window between the invalidation
and the fresh read landing is exactly where a false "no personal data was
found" could appear. That is the dangerous direction (a steward publishing on
an all-clear that nothing backs).

Two things close it:

1. the component's `loading` flag is set **synchronously** in the watcher
   callback, and a `watch` runs **before** the component's render (Vue's
   pre-flush queue), so the render that follows the invalidation shows
   "checking", never "clean";
2. the test asserts it — the window is pinned, not reasoned about.

## The pin — RED → GREEN

`components/gov-chat-frontend/src/__tests__/components/okf/pii-publish-banner.test.js`
(new describe block) and
`components/gov-chat-frontend/src/__tests__/store/modules/okf-actions-coverage.test.js`
(new describe block).

| test | what it forbids |
|---|---|
| **re-reads the concept list when the scan completes, and renders the truth** | the stale verdict (the re-read must happen; the verdict must follow) |
| **never renders an all-clear in the window between the scan completing and the re-read landing** | a false "no personal data was found" from an empty list |
| **drops the repository's cached concepts when a scan completes** | the stale cache every consumer reads |
| **an ORDINARY row update keeps the cached concepts (the poll runs every 20 s)** | throwing the list away on every poll |
| **a repository seen already-scanned for the FIRST time keeps the cached concepts** | the editor's list blinking empty on the first list load |

**RED** (the pre-fix tree): 2 failed / 2 —

```
● re-reads the concept list when the scan completes, and renders the truth
    Expected number of calls: 2
    Received number of calls: 1          ← the re-read never happened
● never renders an all-clear in the window …
    Expected length: 0
    Received length: 1                    ← the cache was never invalidated
```

**GREEN**: 100/100 (both files, the 12 pre-existing publish-banner tests
included).

## Files

| file | change |
|---|---|
| `components/gov-chat-frontend/src/components/okf/editor/PiiReviewSummary.vue` | the live row, the scan-identity watcher |
| `components/gov-chat-frontend/src/store/modules/okf.js` | `upsertRepo` invalidates the cache on a completion |
| `components/gov-chat-frontend/src/__tests__/components/okf/pii-publish-banner.test.js` | the component's pin |
| `components/gov-chat-frontend/src/__tests__/store/modules/okf-actions-coverage.test.js` | the store's pin |
