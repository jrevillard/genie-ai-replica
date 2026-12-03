# Suite xlsx import/export + templates — design (Suites & analytics + RAGAS)

Date: 2026-12-03 · Status: DRAFT for David's review · Approaches confirmed in conversation (three multiple-choice decisions, all resolved) · Builder check folded in (8 findings)

## Intent and why

The Testing Lab has two test features with different data models — the
**Suites & analytics** tab (head-routing suites) and the **RAGAS
benchmarks** tab (benchmark suites). Only RAGAS moves suites through
xlsx today. Administrators author and curate test content in Excel;
both tabs need the same three capabilities, and the FORMAT must stay
consistent across them so one file workflow serves both:

1. **Export suite → xlsx** on the Suites & analytics tab (like RAGAS).
2. **Import xlsx → suite** on the Suites & analytics tab (like RAGAS).
3. **Download an xlsx TEMPLATE** on BOTH tabs — a workbook admins fill in
   Excel and import back.

## Goals

- ONE xlsx layout, ONE reader, ONE writer, owned by ONE module
  (the ragas-service sidecar's `xlsx_io.py` — the format owner today).
- The RAGAS layout (his `Test Dataset` sheet, David's own toolchain
  format) is the base, EXTENDED — never forked.
- Import on both tabs is symmetric: upload → validated → NEW suite.
- Template workbooks self-teach: column explanations, conventions
  (blank-line passages, N/A out-of-scope), the class vocabulary.

## Non-goals

- Results import — results stay one-way export (his rule, unchanged).
- Changing his six columns, their order, or their semantics.
- Excel-side validation tooling or macros; the template is inert data.
- Translating the Read-me sheet (EN-only; his formats are EN). UI strings
  still land in all 14 locales per the i18n contract.
- Importing into an EXISTING suite (rejected approach — see Approaches).

## Anti-goals (failure modes this design must not create)

- **Silent truncation**: an import that quietly drops rows. Over-cap
  imports are REJECTED with counts, never clipped.
- **Format drift**: a second, diverging xlsx implementation (okf-server
  already carries the `xlsx` npm package — the design deliberately does
  NOT use it for this).
- **A template that imports as data**: example rows must never survive
  an import of the un-edited template (the reader drops them — see
  Template).

## Constraints

- His layout is load-bearing for external tooling (`xlsx_to_gold.py` /
  `enrich_xlsx_v2.py`): the six columns stay positional and untouched;
  anything new appends AFTER `source`.
- Formula-injection guard on every written cell (the existing
  `_deformula` contract, !622 round 21/23).
- The reader stays LIBERAL on read (his Phase-1 semantics): sheet named
  `Test Dataset` wins, else active sheet; blank rows skipped silently;
  empty-query rows skipped AND counted; ids → the `new-N` spine.
- Abstention probes are carrier-scoped (`intended_carrier: 'out'`); an
  imported abstention row must reconstruct that marker or it would score
  as a routing negative.
- Auth mirrors the RAGAS siblings’ split: EXPORT and TEMPLATE are read-scope (a read-only user may download; the UI shows the buttons); IMPORT is admin-gated. The head-suite routes mirror their ragas-testsuite siblings exactly.

## Approaches (the three decisions, as resolved with David)

### 1. Layout — his layout + extra columns (CHOSEN)

ONE sheet `Test Dataset`, his six columns verbatim, then appended:

| col | header | content |
|-----|--------|---------|
| G | `class` | blank = positive (RAGAS semantics); else one of `forbidden`, `confusable`, `off-domain`, `meta`, `near-miss`, `abstention` — the SIX negative classes every generated suite carries (near-miss has its own per-class cap and deterministic fallbacks, so an export without it would be silent truncation) |
| H | `expected_repo` | the EXACT competing repository name (confusable rows); for `abstention` rows, the EXCLUDED repository |
| I | `reason` | free text, one sentence — carried on the suite row |

Why: his tooling maps by name and ignores unknown columns (the
results-export precedent) — the extra columns cannot break the external
toolchain. ONE reader/writer serves both tabs; a RAGAS export imports
into the Suites tab as an all-positive suite unchanged. The OTHER
direction is pinned: importing a CLASS-BEARING file on the RAGAS tab
REJECTS with guidance (400: this file carries routing classes — import
it on the Suites & analytics tab) — silently reclassifying negative
probes as positive benchmark entries is exactly the silent-loss
anti-goal, and the RAGAS import path must not spread the new reader
fields into its suite docs.

Considered and rejected: **two sheets** (positives verbatim + a
Negatives sheet — cleaner reading, two code paths, partial consistency);
**one sheet with a kind column folding suite metadata into
answer/passages** (corrupts his columns' meaning).

### 2. Import semantics — create a new suite (CHOSEN)

Symmetric with RAGAS (on the EXISTING routing-testsuite family — the Suites tab drives `/:repo_id/routing-testsuite/*` today; `head-testsuite` was a slip): `POST /okf/repos/:id/routing-testsuite/import`
creates a NEW suite doc (`generator: 'import:xlsx'`), rows deduped by
the canonical `norm` form, class-validated. Export → edit in Excel →
import yields a new suite; the original stays for history. The UI says
"Import suite (.xlsx)" and the result appears as a new saved suite.

An imported suite is necessarily UNBOUND (the xlsx carries no binding data): it lands in the pairing service’s unbound tier — runs work and are DIAGNOSTIC, never comparable; a superadmin can bind it to an OPEN context later via the existing bind route. No binding is minted at import (that would fabricate a context the file does not carry); the import response says so.

Mapping (exact row fields pinned at implementation from the generation
code — the LLM output contract at head-suite-service.js:340-344):

| xlsx row | suite payload row |
|---|---|
| `class` blank | `payload.positive`: `{query, source: 'import:xlsx'}` |
| `class`: forbidden/confusable/off-domain/meta | `payload.negative`: `{query, cls, expected_repo?, source: 'import:xlsx'}` |
| `class`: abstention | `payload.negative`: `{query, cls: 'abstention', out_repo, intended_carrier: 'out', source: 'import:xlsx'}` |
| `reason` | `reason` (kept; surfaced where rows are listed) |

Validation: an unknown `class` value REJECTS the import (400 naming the
offending row + the accepted vocabulary); An `abstention` row without a repo REJECTS (400, row numbered — an abstention probe minted from no excluded repo is a plain negative wearing a new label). A `confusable` row WITHOUT a repo is ACCEPTED: validConfusables accepts repo-less confusables today (generic negatives), so rejecting them would fail the round-trip of live pre-closed-set suites. Caps are PER-CLASS, mirroring the generation CLASS_MAX structure (positive ≤ 1000; each negative class — forbidden, confusable, off-domain, meta, near-miss, abstention — ≤ 500 of its own): a legally generated suite that maxed several classes must round-trip. Over-cap imports REJECT with the per-class counts. Blank-query rows are skipped+counted
exactly like RAGAS (the response reports `n_skipped_no_query`).

Considered and rejected: **merge into the loaded suite** (the
replace-vs-merge intent is easy to get wrong; the addQueries append path
stays for the UI's own free-text flow); **both with a toggle** (the merge
path would need full re-validation for no curator demand yet).

### 3. Template — headers + Read-me + example rows (CHOSEN)

ONE template workbook serves BOTH tabs (one layout — one template):

- Sheet `Read me` (frozen panes, locked cells are NOT used — admins
  must be able to type freely): what this workbook is; each column
  explained; the class vocabulary table; the two conventions (passages
  separated by blank lines or `@@@@@`; `N/A` first word = out-of-scope);
  which tabs it imports into (blank class = RAGAS entry; any class =
  Suites row).
- Sheet `Test Dataset`: the styled header row (as the export styles it)
  + ONE example row: `id` = `EXAMPLE` (a non-numeric id — the reader
  passes non-numeric ids through, so the template imports as a 1-row
  suite harmlessly; the Read me says to overwrite or delete the row).

Considered and rejected: **headers only** (conventions live outside the
file); **filled sample rows** (the likeliest rows to be forgotten in a
real import).

Endpoints: `POST /xlsx/template` on the sidecar, passthrough
`GET /okf/repos/:id/ragas-testsuite/template` +
`GET /okf/repos/:id/routing-testsuite/template` (byte-identical bodies;
two routes so each tab owns its URL).

## What gets built (component map)

| Component | Change |
|---|---|
| `ragas-service/xlsx_io.py` | `SUITE_HEADERS` splits: `SUITE_HEADERS_BASE` (his six, verbatim — stays on the RESULTS workbook’s Gold tab and Run-tab header: those are one-way artifacts this design does not touch) and `SUITE_HEADERS` (base + the three extra columns) on the suite + template writers; `read_suite_workbook` reads columns G-I (optional — a legacy six-column file imports exactly as today); `write_template_workbook()` (Read me + header + example row); every new written cell through `_deformula` |
| `ragas-service/app.py` | `POST /xlsx/template` |
| `okf-server/services/ragas-suite-service.js` | passthroughs: `template` (bytes) — and the export/import passthroughs gain nothing (their shapes already carry the fields once xlsx_io adds columns) |
| `okf-server/services/head-suite-service.js | `exportSuite` (rows → entry dicts with class/expected_repo/reason → sidecar) and `importSuite` (sidecar parse → validation per the table above → new suite doc, `generator: 'import:xlsx'`) — siblings of the existing RAGAS passthroughs |
| `okf-server/routes/repos-routes.js` | `/:repo_id/routing-testsuite/:suite_key/export`, `/:repo_id/routing-testsuite/import`, `/:repo_id/routing-testsuite/template`, `/:repo_id/ragas-testsuite/template` — the :suite_key-in-path shape mirrors the RAGAS sibling; the literal segments register ABOVE the `/:suite_key` route. Auth mirrors the RAGAS split: export/template read-scope, import admin |
| `gov-chat-frontend/src/services/ragasService.js` | template + suite export/import wrappers (Blob download / upload) — the head-suite wrappers land beside them in the same file or a sibling `headSuiteService.js` (builder's call, one line each either way) |
| `TestingLabDialog.vue` (Suites tab) | Export suite / Import suite / Download template controls beside Generate, admin-gated exactly like RAGAS's (import hidden readOnly; export visible; tips follow their buttons — the 2026-12-03 rule) |
| `RagasPanel.vue` | the Download template control beside Export suite |
| locales ×14 | every new control label + tip verbatim |
| tests | pytest round-trips in `ragas-service/tests` (suite+template write/read, legacy-6-column read, formula guard on new columns); okf-server unit tests (passthrough contracts + the import-mapping table + cap/unknown-class/no-repo rejections); frontend panel tests (controls gate + tips follow buttons); the OKF smoke harness gains the import→run leg |

## What's left to the builder

- The exact head-suite row field names for abstention rows (pin from the
  generation contract, not this document).
- Whether the frontend head-suite wrappers live in `ragasService.js` or
  a sibling file (one line each way).
- Read-me copy (EN; concise; the table above is the content source).
- Test placement details inside the existing suites' conventions.

## Success criteria

1. A RAGAS suite exports, opens in Excel, imports back — content-identical.
2. A head-suite (positives + negatives + one abstention row) exports,
   imports, and RUNS with the same class accounting as the original.
3. The un-edited template imports as a 1-row suite whose single row is
   the EXAMPLE row (and the Read me says to delete/overwrite it).
4. A legacy six-column RAGAS file still imports (both tabs) unchanged.
5. An over-cap or bad-class import is REJECTED with counts/vocabulary —
   never truncated, never partially created.
