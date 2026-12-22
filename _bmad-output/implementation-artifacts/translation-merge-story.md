# Story: #2226 — the translations write merges by default

**Date:** 2026-12-01 · **Branch:** `fix/okf-2226-translation-merge` · **Issue:** un/itu/genie-ai#2226

## The defect

The admin hierarchy write path treated the optional `translations` array as
a **full replacement**: after upserting the payload's rows, a GC pass
removed every stored row the payload did not carry. A writer that did not
know about a language destroyed it, silently — no error anywhere.

Two real losses on 2026-11-30:

1. A scripted localization sweep wrote each language's rows individually —
   each write carried one language and GC'd the other thirteen.
2. A rename through the admin UI re-saved the two languages the form had
   loaded — the form fetch returns only the rows it shows, so the write
   GC'd every language the form did not render.

The knowledge hierarchy dropped from 14 languages to 2 on every node.

## The contract (backend)

`_upsertTranslations` gains a `replace` parameter (default `false`), and
the destructive GC pass runs ONLY on it:

| Payload                                      | Behaviour                                                          |
| -------------------------------------------- | ------------------------------------------------------------------ |
| `translations` omitted / null                | the EN row is upserted (carries `nameEN`); nothing else is touched |
| `translations` present, no flag              | **merge** — payload rows upserted, unmentioned rows LEFT ALONE     |
| `translations` + `replaceTranslations: true` | the old replace-all; unmentioned rows REMOVED                      |
| `[]` + `replaceTranslations: true`           | the explicit clear-all                                             |
| `replaceTranslations` without an array       | 400 — a replace needs the set it replaces with                     |
| non-boolean flag                             | 400                                                                |

Both create paths delegate to the update paths with the flag **stripped**:
a create has nothing to replace, so creation can never destroy a row no
matter what the caller sends. Validated on all four write surfaces
(create/update × service/category).

## The frontend (defense in depth)

The form records the language codes its load returned
(`hierarchyLoadedLangCodes`). `saveHierarchyItem` compares the submitted
codes against them: a loaded language missing from the submission is a row
the curator deleted — and ONLY then does the write carry
`replaceTranslations: true`. Every other save merges, so a UI save can
never delete a language the payload simply did not mention. The comparison
is case-insensitive on both sides; the failed-load state sends no flag
(nothing was loaded, so nothing can have been dropped — and the
failed-load gate blocks the save anyway).

## The proof

TDD, RED first — the new tests fail on the pre-fix code for the right
reasons (measured: backend 10 failed / 85 passed, frontend 2 failed / 224
passed on the pristine source):

- **The mandated regression:** a partial-array PUT must not reduce stored
  language coverage — one upsert round trip, NO query carries a REMOVE
  (backend, service + category paths).
- Empty array without the flag = merge, not clear-all; with the flag =
  clear-all.
- `replaceTranslations: true` fires the GC with exactly the payload's keys.
- Validator wiring on all four write surfaces.
- Frontend: keep-every-loaded-language → no flag; drop one → flag; both
  edit modes; case-insensitivity; loaded-nothing → no flag.

Full suites green on the branch tree (backend 2459 tests: 2448 passed + 8
skipped + 3 host-locale artifacts in `analytics-service`/`path-sanitizer`
that fail on any Windows run of main — CI, on Linux, is green and touches
none of this MR's files).

## Files

- `components/gov-chat-backend/services/service-category-service.js` — the
  contract
- `components/gov-chat-frontend/src/components/AdminDashboard.vue` — the
  delete-intent detection
- `components/gov-chat-frontend/src/services/serviceTreeService.js` — the
  write-contract doc
- Tests: `__tests__/services/service-category-service.test.js` (backend),
  `src/__tests__/components/AdminDashboard.test.js` (frontend)

## Recovery note for the lost languages

This MR stops the LOSS; it does not restore the lost rows. The languages
are recoverable from any pre-2026-11-30 backup or by re-running the
localization sweep against the fixed service — the sweep's per-language
writes now accumulate instead of clobbering.
