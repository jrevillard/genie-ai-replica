# [gov-chat-backend] Service-tree translation writes are replace-all: any partial `translations` payload silently deletes the missing languages

## Summary

`PUT /api/service-categories/:categoryId` and
`PUT /api/service-categories/services/:serviceId` treat the optional
`translations` array as a **full replacement**: rows the payload does not
carry are garbage-collected (deleted). A client that renames a node while
sending only some languages therefore **silently deletes every other
language** on that node — no error, no warning, no audit trail.

Two real data-loss events on the Belarus demo deployment (2026-11-30):

1. A scripted localization sweep (12 locales: ar bn de es fr id man pt st
   sw th zh) replaced the arrays and dropped the pre-existing RU rows.
2. A node rename through the admin UI — the form round-trips whatever
   rows exist; because the sweep had already left the array partial, the
   rename re-saved only `en + ru` and GC'd the other 12 languages again.
   Post-rename audit: node `6385` (Belarus Tourism) held **exactly
   `[en, ru]`**; the same pattern held across the tree.

Net effect: the knowledge hierarchy silently fell back to English for
10–12 of the 14 supported UI languages, twice, with no error surfaced to
either writer.

## Environment

- Branch: `main` (as of 2026-11-30 checkout)
- Service: `gov-chat-backend`, ArangoDB collections
  `serviceCategoryTranslations` / `serviceTranslations`
- Frontend admin: `AdminDashboard.vue` hierarchy editor
- Not environment-specific: the semantics are in the service layer.

## Affected code

`components/gov-chat-backend/services/service-category-service.js`

1. **GC pass (the destructive step)** —
   `updateServiceWithTranslations()` (≈ L237) and
   `updateCategoryWithTranslations()` call:

   ```js
   // 3. Upsert the English translation beside the payload's rows in one
   // round trip, removing the rows the payload no longer carries.
   await this._upsertTranslations(this.serviceTranslations, 'serviceId', serviceKey, payload.translations, nameEN);
   ```

   `_upsertTranslations` upserts the payload rows **and deletes any
   stored row whose language is absent from the payload** (the
   "removing the rows the payload no longer carries" contract). Because
   `translations` is *optional* on the payload, a writer that simply
   doesn't know about a language deletes that language.

2. **Validation guards shape, not coverage** — `_validateTranslationsPayload()`
   (≈ L97) rejects malformed entries and duplicate `languageCode`s (both
   good), but nothing rejects — or even warns about — an array smaller
   than the currently stored one.

3. **Frontend is faithful but complicit** — the admin editor loads ALL
   stored rows (`loadHierarchyTranslations()` →
   `serviceTreeService.getCategoryTranslations()`,
   `AdminDashboard.vue` ≈ L3532) and submits exactly what it loaded
   (`saveHierarchyItem()` ≈ L3640 → `serviceTreeService.updateCategory()`
   → `toWritePayload()`, `serviceTreeService.js` L29). So the UI is safe
   *only while the stored array is complete* — once any writer leaves a
   partial array, the next UI save cements the loss.

## Reproduction

1. Node with 14 stored translations (en + ar bn de es fr id man pt ru st
   sw th zh).
2. `PUT /service-categories/services/<id>` with
   `{"nameEN": "Renamed", "translations": [{"languageCode": "RU", "translation": "Переименовано"}]}`.
3. `GET /service-categories/services/<id>/translations` →
   `[{"lang":"en",...},{"lang":"ru",...}]` — **12 languages deleted**,
   HTTP 200. Same via the UI: open the hierarchy editor, rename, save.

(Scripted variant: run a bulk-locale sweep that omits a pre-existing
locale — same deletion.)

## Impact

- Silent destruction of operator-entered localization data; recovery
  requires knowing what was lost.
- Public-facing symptom: the chat UI's knowledge tree falls back to
  English for affected locales mid-demo — it looked like "translations
  are missing" rather than "a write deleted them", which cost real
  debugging time.
- Any integration (script, migration tool, third-party client) that
  follows the API contract ("translations optional") is a latent wipe.

## Recommended fix

Make deletion explicit; make shrinking loud. Pick at least one:

1. **Merge semantics by default (preferred).** Upsert payload rows;
   GC only when the payload carries an explicit
   `replaceTranslations: true` flag (or a `deleteLanguages: [...]`
   array). Optional-field writes then can never destroy data.
2. **Server-side shrink guard.** If the payload's language set is a
   strict subset of the stored set, reject with 409 (or accept only
   with the explicit replace flag from #1).
3. **UI guard (defense in depth).** In `saveHierarchyItem()`, warn when
   the submitted language set drops languages that were loaded —
   require confirmation. (The UI already guards failed loads, #1400;
   extend the same idea to shrinking saves.)

## Remediation applied on the demo deployment (2026-11-30)

- Full 13-language translation matrix re-written on all 11 hierarchy
  nodes (2 categories + 9 services), en owned by `nameEN`.
- Verified by reading back every node's `/translations` endpoint:
  **14/14 languages on all 11 nodes** (`ar bn de en es fr id man pt ru
  st sw th zh`).
- Known residual risk: any new UI rename is safe (form round-trips the
  now-complete rows), but any *other* partial-array writer will re-trigger
  the loss until the backend fix lands.

## Follow-ups

- Audit sibling services for the same upsert-then-GC pattern over
  optional arrays (OKF labels? document metadata?) — same drift risk.
- Add a regression test: partial-array PUT must not reduce stored
  language coverage (or must require the explicit replace flag).
- Consider a `updatedAt/updatedBy` on translation rows for forensic value.

## Resolution (2026-12-01, updated)

**Fixed upstream as #2226** — `fa2d4b55 fix(admin): the hierarchy
translations write merges by default (#2226)`, merged into
`release/belarus` in `9738ba87`. The root cause is closed: writes merge
by default; `replaceTranslations: true` is now the only way to remove a
language, it must name the full replacement array, the create path
strips the flag entirely, and the admin UI + serviceTreeService send
merges. Our incident fix (manual restore of the 14-language matrix,
see below) stands as the repaired data; no code of ours to drop. The
14-language trees verified complete in all categories/services today.
