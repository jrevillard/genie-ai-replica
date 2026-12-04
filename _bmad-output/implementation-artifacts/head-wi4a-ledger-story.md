# Story — #2335 (WI-4a): Head-tuning ledger — every applied frontmatter edit recorded, TSV export, surfaced in the Lab

**Dispatch decision (David, 2026-12-04):** proceeds NOW scoped — TSV contract owner: David FORDEN;
apply-path set for this wave = the EXISTING GUI paths; WI-2 (#2333) / WI-6 (#2336) retro-instrument
their own new paths (notes posted on both issues). Jerome's triage premise-correction CONFIRMED:
the rollback UI already ships (`GET /frontmatter/history` + `POST /frontmatter/revert` + the
Lab's Revert-tags panel) — this wave's UI delta is surfacing LEDGER rows, not building rollback.

## The seam (verified on main 73d2be370)

- Frontend: every GUI frontmatter edit funnels into `okf/saveFrontmatter` (store action,
  `okf.js:1396` — Lab call sites :3063, :3167, :3188, :3332; the editor panel rides the same
  action) or `okf/applyForbiddenToRepo` (`okf.js:1482`, which itself dispatches saveFrontmatter
  at :1502). The teach-loop chip apply is `onTeachRivalTag` → `applyForbiddenToRepo`
  (TestingLabDialog.vue:3205/3210).
- The store action merges frontmatter into `index.md` (the head concept) and saves the concept.
- Server: the concept/frontmatter write lands in `repository-service.update()` — the SAME
  function that dedups tag arrays, restamps `frontmatter.updated_at`, and appends the
  `frontmatter_history` snapshot (`repository-service.js:1006-1017`, capped at 10).
  **The ledger hook goes right beside that append**: `existing.frontmatter` vs
  `setFields.frontmatter` gives per-field was/now; `actor` is already in scope.

## Deliverable

1. **Ledger write** — `update()` appends to a NEW collection `okf_head_tuning_ledger`
   (append-only; never updated, only INSERT + read) one row PER FIELD CHANGE:
   `{repo_id, field, was, now, action, evidence: {run_key?, query?}, applied_by, applied_at, rationale}`.
   - fields: `topic|entity|keyword|scope|forbidden|summary` (diff on those six only)
   - action: `add` (value gained) | `remove` (value lost) | `reword` (scalar changed or array both gained+lost)
   - evidence + rationale arrive as an OPTIONAL patch envelope (e.g. `patch._ledger = {run_key, query, rationale}`)
     that update() consumes and STRIPS before persisting; callers that know pass it
     (chip apply / teach / advisor → run_key), plain editor saves omit → rationale `'editor-save'`.
   - a save with NO diff → no rows. Import/serve paths never call update() with frontmatter? VERIFY:
     if they do, gate the ledger to the HTTP GUI write route (controller) — the boundary the GUI owns.
2. **Export (the CONTRACT — David owns it; drift tests pin it)**:
   - `GET /:repo_id/head-tuning-ledger` (read scope) — JSON rows (default) or `?format=tsv`.
   - `GET /head-tuning-ledger?since=` (bulk, cross-repo — gate: the bulk surface crosses repos,
     so it requires the wildcard/superadmin posture, matching the #2102 authority — verify the
     existing bulk-export gate pattern and reuse it) — TSV always.
   - TSV columns (STABLE, header row, this exact order): `repo, field, action, was, now, run_key, rationale`
     — `repo` = the repo's display NAME; arrays comma-space-joined; tab/newline in any cell → space
     (TSV safety); null/missing → empty cell. Drift test pins the header + a golden row byte-exactly.
3. **Frontend delta** — the Lab's existing history drawer grows the ledger view: rows
   (applied_at, who, field, was→now, action, run_key, rationale) beside the snapshot history;
   one-click rollback STAYS the existing revert. New tab or section in TestingLabDialog —
   DS primitives, i18n ×14, data-test-id handles.

## Tests (RED-first, synthetic fixtures)

- Apply → export → replay reproduces frontmatter exactly (rows carry was/now per field).
- Rollback (existing revert) produces its OWN ledger rows (a revert is an apply too — was/now swap).
- Ledger rows immutable (no update path exists; second save APPENDS).
- TSV column contract: header byte-exact; golden row with a 0.001-margin fixture and a
  "Cancer screening" 0.91-cosine fixture (the issue's regression targets).
- No-diff save → zero rows. Evidence envelope stripped from the persisted repo doc.
- Bulk `since=` filter; bulk gate refuses non-superadmin.

## Bookkeeping

- Claim + decision note on #2335; retro-instrumentation duties posted on #2333 + #2336.
- Story rides the MR; `Closes #2335` in the MR body.

## Review round (/code-review high, 2026-12-04)

Three merge-blocking regressions found and fixed RED-first (5 backend + 2 dialog tests
watched failing first):

1. **The serving read-only gate ate the envelope** — `ledger_meta` tripped the
   INGESTED-repo PATCH guard (409) on EVERY Lab save and revert. The gate now allows
   the envelope through (`k !== 'frontmatter' && k !== 'ledger_meta'`): it is
   maintenance metadata consumed by `update()`, never a content mutation.
2. **The collection was not bootstrapped** — `okf_head_tuning_ledger` had no
   COLLECTIONS/INDEXES entry, so a fresh deployment never created it; the fail-soft
   write would swallow the missing-collection error forever and reads would 500.
   Bootstrapped with the ledger's two read shapes (persistent `repo_id`,
   persistent `applied_at`).
3. **Ledger rows appended BEFORE the doc write** — a failed update left phantom
   audit rows in an append-only collection (no correction path). The ledger block
   moved AFTER the doc-write try/catch; the failed-write test pins row count
   unchanged across a thrown update.

Also fixed: the bulk `since` param is ISO-validated (400 VALIDATION_ERROR — an
unvalidated value was both a silently wrong export window and a header-riding
500); the bulk gate is the ledger's OWN `requireSuperadminLedger` (same authority,
message names the ledger instead of eval-contexts); the Lab toggles `ledgerLoading`,
surfaces a failed ledger read in the error strip, renders the empty line ONLY after
a successful read (a failed read shows neither table nor fabricated empty), and
reloads the ledger after each knowing save — the advisor's reload rides the leg END
(a mid-leg dispatch would interleave with the leg's own calls).

## Documented exclusions (contract notes for the TSV owner)

- **Publish-path write-through produces NO ledger rows, by design.** The lifecycle
  publish's LLM auto-suggest lands via `frontmatter-service
  .writeFrontmatterToRepoDoc`, which bypasses `repository-service.update()`. The
  ledger records APPLIED GUI EDITS (human decisions with rationale); the exported
  TSV therefore reproduces the GUI-edit history, not wholesale auto-suggested sets.
  If WI-2/WI-6 later instrument lifecycle writes, the TSV contract owner decides
  whether lifecycle rows join the export.
- **Read volume is unbounded by design.** The replay contract forbids capping
  exports: the per-repo read returns every row, the bulk export every row since the
  cursor. Rows are one-per-field-change (small), append-only, and the deployment's
  own indexes bound the two read shapes. Revisit only with the contract owner.

## /simplify round (2026-12-04, four agents: reuse / simplification / efficiency / altitude)

Applied (deduped): the ledger block now runs ONLY on a real frontmatter write — a bare
`ledger_meta` PATCH reached the diff with the new shape undefined and minted phantom
full-wipe remove rows (two agents flagged it independently; the regression test watched
RED first). One row builder in ledgerRowsFor. The per-repo ledger read projects the one
scalar in the query (#2191 house rule — the ~162 KB head payload rode every drawer open
and teach save); the bulk names query KEEPs two fields (~16 MB → ~5 KB per export on
100 repos); the Lab overlaps its two independent reads. ONE sendAttachment transport
(sendXlsx delegates); the bulk `since` cursor validates at the house Joi seam. ONE
shared mockLedgerQuery (the duplicate's DESC sort had already drifted inert) and ONE
hoisted flushes; the ledger describe steps the clock 50 ms/read (same-ms ties made the
mock sort order-ambiguous); the revert test picks its snapshot by content (entries
carry `shape`); fakeRes stores headers case-insensitively. suites.ledger.loadError in
all 14 locales — the ledger failure no longer blames the save history.

Skipped with cause: a superadmin-gate FACTORY (four copies of the authority rule exist
across two transports, but two of them are inline throws inside pre-existing #2061
flows — outside this diff; follow-up candidate); the store's arity-honest ternary
(kept honest by six pre-existing payload-shape pins).

Altitude verdicts on the wave's four design questions: the one-seam ledger hook in
update() is the right depth (every GUI write lands on it, including the editor's
store-bypassing save); the TSV serializer's home beside the row schema matches the
bundle-export precedent; the per-caller post-save reloads are the right depth (a
store-action reload would tax saves whose UI never renders the ledger).

## Live validation (local build, 2026-12-04)

- Deployed the wave images (okf-server + frontend, marker-gated) to the local build; the smoke
  harness ran `__smoke2335` against the live stack: PASS. Covered: the ledger_meta envelope on a
  PUBLISHED (ingested) repo does NOT trip the serving read-only gate (the 409 regression); the
  envelope mints its row (rationale + run_key visible); the per-repo and bulk TSV exports match
  the pinned byte contract (header + 7 columns); `since=banana` answers 400; an unknown repo
  answers 404; the Lab renders the ledger section; the smoke restores the taught state.
- **The live venue caught a defect the mocked suites cannot**: the /simplify projected name read
  used a bare FIRST(...) expression — valid ArangoDB AQL, rejected by ArcadeDB (the venue's DB)
  at 1:1. Fixed to the classic FOR .. LIMIT 1 RETURN KEEP form (dddc30198). The unit mocks
  program db.query per test and never parse the statement — the venue is the instrument that
  executes it.
- Venue observation filed as #2341: crawled repos' stored frontmatter carries keys the schema
  no longer knows (this venue's docs carry `version`) — a verbatim frontmatter PATCH 400s while
  the Lab works (its shape is projected). Not this wave's defect; operator to choose the remedy.
- Security review (post-implementation): no high-confidence findings across AQL binding, header
  injection, both authz chains, the restricted-repo fence, envelope smuggling, XSS, data
  exposure, logging, route registration.
