# Suite xlsx import/export + templates — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Both Testing Lab tabs export/import suites in ONE xlsx layout (his Test Dataset sheet + class/expected_repo/reason columns) and both offer a fill-in template download.

**Architecture:** the ragas-service sidecar stays the single format owner (`xlsx_io.py`); okf-server passes bytes and maps head-suite rows both ways; the frontend adds three controls per tab behind the existing admin split. Import creates a NEW suite; imported suites are unbound (diagnostic until a superadmin binds).

**Tech Stack:** Python/openpyxl (sidecar), Node/express (okf-server), Vue 3 + DS primitives (frontend), SheetJS NOT used.

**Spec:** docs/superpowers/specs/2026-12-03-suite-xlsx-import-export-design.md

## Global Constraints

- His six columns stay positional and verbatim; new columns append AFTER `source`: `class`, `expected_repo`, `reason`.
- `class` vocabulary: blank = positive; else `forbidden` | `confusable` | `off-domain` | `meta` | `near-miss` | `abstention`.
- Caps PER-CLASS at import: positive ≤ 1000; each negative class ≤ 500 (CLASS_MAX, head-suite-service.js:84). Over-cap = 400 with per-class counts, never truncation.
- `abstention` rows REQUIRE a repo (col H → `out_repo`, `intended_carrier: 'out'`); repo-less `confusable` rows are ACCEPTED.
- Every written cell passes `_deformula` (formula-injection guard).
- The RESULTS workbook stays legacy-six (`SUITE_HEADERS_BASE`).
- Auth mirrors the RAGAS split: export/template = `requireRepoScope('repo_id', 'read')`; import = `'admin'` + `express.raw({ type: '*/*', limit: '20mb' })`.
- Import creates a NEW suite (`generator: 'import:xlsx'`, dedup by `normText`, response reports `added`/`duplicates_dropped`/`n_skipped_no_query` and says the suite is UNBOUND).
- RAGAS-tab import of a class-bearing file: 400 with guidance to the Suites tab.
- Pinned prettier 3.9.6 binaries for all JS gates; coverage never decreases; CHANGELOG updated; locales ×14 verbatim (\u2019 for apostrophes); tips carry their button's v-if; verbose structured logging on every new server path.

## Review Focus

1. Garbage string in column G (e.g. "positives") → 400 naming the row + the accepted vocabulary, never a crash or a silently-positive row. (Task 4; the RAGAS-tab twin — a class-bearing file offered to the RAGAS import — is rejected with guidance in Task 3.)
2. The un-edited template uploaded → imports as a 1-entry suite whose entry is the EXAMPLE row. (Tasks 2+5)
3. A legacy six-column file imports on BOTH tabs exactly as today. (Tasks 1+5)
4. A query/reference/class cell starting `=` → the exported workbook opens without executing. (Task 1)
5. A suite with several negative classes maxed at 500 each → round-trips. (Task 5)

---

### Task 1: xlsx_io — extended suite columns + legacy compatibility

**Files:**
- Modify: `components/ragas-service/xlsx_io.py`
- Test: `components/ragas-service/tests/test_xlsx_io.py` (EXISTS — extend; it carries the round-21/23 formula-guard pins)

**Interfaces:**
- Produces: `SUITE_HEADERS_BASE` (his six, list), `SUITE_HEADERS` (base + `["class", "expected_repo", "reason"]`); `suite_rows(entries, extended=True)` emits 9 columns reading `entry["cls"]`, `entry["expected_repo"]`, `entry["reason"]` (blank for RAGAS entries), `extended=False` emits his six (the RESULTS Gold tab calls it that way; the Run tab keeps its inline 6-col body); `write_results_workbook` now uses `SUITE_HEADERS_BASE` in BOTH its SUITE_HEADERS uses (Gold append :374, Run header concat :387); `read_suite_workbook(data)` entries additionally carry `cls`/`expected_repo`/`reason` (str, '' when blank or the sheet is six-wide — the `[None]*6` padding already covers reading [:9] on legacy sheets); `write_suite_workbook(name, entries)` unchanged signature.

Existing-test updates (same task): `test_results_workbook_headers_are_his_verbatim` and `test_results_extended_metrics_append_after_his_22` switch `xlsx_io.SUITE_HEADERS` → `xlsx_io.SUITE_HEADERS_BASE` (values identical today; the pins then hold the results workbook at base-six forever).

- [ ] **Step 1: Write the failing tests** — round-trip: entries with cls/expected_repo/reason survive `write_suite_workbook` → `read_suite_workbook` byte-identical in all 9 columns; legacy: a workbook written with ONLY the base 6 columns (build via `write_results_workbook`'s Gold path or a 6-header hand-roll) reads with `cls == ''` and no crash; formula guard: a class value `'=cmd|'/c calc'` reads back as a string, and the saved cell's `data_type != 'f'`.
- [ ] **Step 2: Run** — `cd components/ragas-service && uv run pytest tests/test_xlsx_io.py -x -q` → FAIL (names undefined).
- [ ] **Step 3: Implement** — split the constant, extend `suite_rows` + the reader's `vals[:9]` (guard: only read G-I when `ws.max_column >= 7`), keep `_deformula` on every appended cell.
- [ ] **Step 4: Run** → PASS; then the WHOLE sidecar suite `uv run pytest tests/ -q` → no regressions (`test_app.py` exercises the export endpoints through the old shape).
- [ ] **Step 5: Commit** — `feat(ragas-service): the suite xlsx gains class/expected_repo/reason columns`

### Task 2: xlsx_io — the template workbook

**Files:**
- Modify: `components/ragas-service/xlsx_io.py`
- Test: `components/ragas-service/tests/test_xlsx_io.py`

**Interfaces:**
- Produces: `write_template_workbook() -> bytes` — sheet `Read me` (frozen top row; one row per column explanation + the class vocabulary table + the N/A and blank-line conventions + which tab consumes which class) and sheet `Test Dataset` (styled header + ONE example row: id `'EXAMPLE'`, difficulty `'example'`, a one-sentence query, blank answer/passages/source, blank class).

- [ ] **Step 1: Write the failing test** — the template parses; sheetnames == `['Read me', 'Test Dataset']`; the Test Dataset row 2 id == 'EXAMPLE'; `read_suite_workbook(template_bytes)` returns exactly 1 entry with id 'EXAMPLE' (non-numeric ids pass through).
- [ ] **Step 2: Run** → FAIL (function missing).
- [ ] **Step 3: Implement** `write_template_workbook()`; the Read me content is a list-of-(column, explanation) pairs pinned in the module.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** — `feat(ragas-service): the suite xlsx template workbook`

### Task 3: sidecar endpoint + okf-server passthrough

**Files:**
- Modify: `components/ragas-service/app.py`, `components/okf-server/services/ragas-suite-service.js`
- Test: `components/ragas-service/tests/test_app.py`, `components/okf-server/__tests__/ragas-suite-service.test.js`

**Interfaces:**
- Consumes: `write_template_workbook()` (Task 2).
- Produces: sidecar `POST /xlsx/template` → `{content: bytes, content_type: application/vnd..., filename}`; okf-server `exportSuiteTemplate()` in ragas-suite-service.js returning the same byte-passthrough shape as `exportSuiteXlsx` (sidecar() helper, ~line 5301 pattern); the RAGAS-tab import guard — `importSuiteXlsx` in ragas-suite-service.js rejects (400, `SUITE_HAS_CLASSES`) when ANY parsed entry carries a non-empty `cls`, with the guidance message (import it on the Suites & analytics tab); RAGAS suite docs never carry the new reader fields.

- [ ] **Step 1: Failing pytest** — POST /xlsx/template returns 200, bytes parse as the template (openpyxl re-read), Content-Disposition carries `suite-template.xlsx`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** the endpoint (mirror export-suite's response block, ~line 421).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Failing jest** — `exportSuiteTemplate` posts to `/xlsx/template` and passes the bytes through (the mocked-sidecar pattern used by the export-suite passthrough test).
- [ ] **Step 6: Implement** the passthrough (sibling of exportSuiteXlsx at ~5318).
- [ ] **Step 7: Failing jest (2nd)** — importing a class-bearing entries payload through `importSuiteXlsx` (ragas-suite-service) throws 400 `SUITE_HAS_CLASSES` with the guidance text; an all-blank-class payload imports unchanged.
- [ ] **Step 8: Implement** the guard ahead of the existing suite-doc mapping.
- [ ] **Step 9: Run** both suites → PASS.
- [ ] **Step 10: Commit** — `feat(okf): the suite template passthrough + the RAGAS class-bearing guard (sidecar + okf-server)`

### Task 4: head-suite export + import service (the mapping core)

**Files:**
- Modify: `components/okf-server/services/head-suite-service.js`
- Test: `components/okf-server/__tests__/head-suite-service.test.js`

**Interfaces:**
- Consumes: `sidecar(path, ...)` (same module pattern as ragas-suite-service — head-suite-service gains its own tiny helper or imports it; one definition, builder's pick), `normText`, `CLASS_MAX`, the suite doc save pattern (~line 908).
- Produces:
  - `exportSuiteXlsx(repoId, suiteKey, opts)` → loads the suite doc, maps rows: positive → `{query, cls: '', expected_repo: '', reason: ''}`; negative → `{query, cls: q.cls, expected_repo: q.expected_repo || (q.out_repo || ''), reason: q.reason}` → sidecar `/xlsx/export-suite` → `{filename: 'suite-<key>.xlsx', bytes}`.
  - `importSuiteXlsx(repoId, bodyBytes, opts)` → sidecar `/xlsx/import-suite` → validation → NEW suite doc. Validation: unknown cls → 400 `{code: 'VALIDATION_ERROR', details: {row, accepted}}`; abstention without repo → 400 (row numbered); per-class caps → 400 with per-class counts; dedup by `normText` (dropped counted); saved doc `generator: 'import:xlsx'`, NO `context` block (unbound), response `{suite_key, added, duplicates_dropped, n_skipped_no_query, unbound: true}`.
  - Mapping table (from the generation contract, lines 825-854): cls blank → `payload.positive` `{query, source: 'import:xlsx'}`; forbidden/confusable/off-domain/meta/near-miss → `payload.negative` `{query, cls, expected_repo, source: 'import:xlsx'}`; abstention → `payload.negative` `{query, cls: 'abstention', expected_repo: null, intended_carrier: 'out', out_repo, source: 'import:xlsx'}`.

- [ ] **Step 1: Write the failing tests** — the mapping table (each row shape asserted against the saved doc captured from the mocked db); unknown-class 400; abstention-no-repo 400; confusable-no-repo SAVES; per-class cap 400 (501 meta rows → meta count in the error); dedup counts; unbound flag; export mapping (a suite with all five negative classes exports entries carrying the right cls/repo incl. out_repo→expected_repo col H).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** both functions + the sidecar helper.
- [ ] **Step 4: Run** the full okf-server suite → PASS, coverage ≥ baseline.
- [ ] **Step 5: Commit** — `feat(okf-server): the Suites-tab xlsx export/import (per-class validation, unbound import)`

### Task 5: routes + controllers (both tabs)

**Files:**
- Modify: `components/okf-server/routes/repos-routes.js`, `components/okf-server/controllers/repository-controller.js` (houses `exportRagasSuiteXlsx`/`importRagasSuiteXlsx`)
- Test: `components/okf-server/__tests__/repository-controller-surface.test.js`

**Interfaces:**
- Consumes: `exportSuiteTemplate` (Task 3), `exportSuiteXlsx`/`importSuiteXlsx` (Task 4).
- Produces: `GET /:repo_id/routing-testsuite/:suite_key/export` (read), `POST /:repo_id/routing-testsuite/import` (admin + express.raw 20mb), `GET /:repo_id/routing-testsuite/template` (read — literal ABOVE `/:suite_key`, same ordering rule as `runs`), `GET /:repo_id/ragas-testsuite/template` (read). Controllers mirror `exportRagasSuiteXlsx` byte-for-byte (res.set headers, send the Buffer).

- [ ] **Step 1: Failing controller tests** — each route: status, headers, the service function called with the right args; template routes reachable (not swallowed by /:suite_key).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** routes + controllers.
- [ ] **Step 4: Run** the full okf-server suite → PASS.
- [ ] **Step 5: Commit** — `feat(okf-server): the xlsx routes for both Testing Lab tabs`

### Task 6: frontend — wrappers + both panels + locales

**Files:**
- Modify: `components/gov-chat-frontend/src/services/ragasService.js`, `components/gov-chat-frontend/src/services/headTestService.js`, `components/gov-chat-frontend/src/components/okf/editor/RagasPanel.vue`, `components/gov-chat-frontend/src/components/okf/editor/TestingLabDialog.vue`, `src/i18n/locales/*.js` (14)
- Test: `src/__tests__/components/okf/ragas-panel.test.js`, `testing-lab-dialog.test.js`, the services' tests if they exist

**Interfaces:**
- Consumes: the routes (Task 5).
- Produces: `ragasService.downloadSuiteTemplate()` + `headTestService.exportSuiteXlsx(repoId, suiteKey)` / `importSuiteXlsx(repoId, file)` / `downloadSuiteTemplate()` (Blob download / multipart or raw-body upload, mirroring the existing ragas wrappers at ragasService.js:165-186). Panels: RAGAS gets `Download template` beside Export suite; the Suites tab gets `Export suite` / `Import suite (.xlsx)` / `Download template` beside Generate. Visibility: import `v-if="!readOnly"`; export + template unconditional (read-scope). Every control's tip carries the control's v-if (2026-12-03 rule). Labels/tips in 14 locales (`okf.ragas.template.download`, `okf.testingLab.suites.exportSuite`, `importSuite`, `downloadTemplate` + tips).

- [ ] **Step 1: Failing panel tests** — RAGAS: the template control renders + its tip, dispatches the wrapper; Suites: the three controls, the readOnly gates (import hidden, export/template visible), tips follow buttons (absent when the control is absent).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** wrappers + controls (DsInfoTip beside each; the file-input label pattern from RagasPanel.vue:295-300 reused verbatim) + the 14-locale batch (the established generator-script pattern, \u2019 apostrophes, parse check per file).
- [ ] **Step 4: Run** both panel suites + the locale-presence contract (extend the outcomes test keys) → PASS.
- [ ] **Step 5: Pinned gates** — `node <lab>/node_modules/prettier/bin/prettier.cjs --check` + eslint on every touched file.
- [ ] **Step 6: Commit** — `feat(okf): the Suites & analytics xlsx controls + template downloads, 14 locales`

### Task 7: CHANGELOG + coverage + local build + smoke

**Files:**
- Modify: `CHANGELOG.md` (Added entries, user/deployer perspective)
- Test: the OKF smoke harness (extend + run live)

- [ ] **Step 1:** CHANGELOG under `[Unreleased]` / Added: the two template downloads, the Suites-tab export/import, the extended layout note (his tooling unaffected — maps by name).
- [ ] **Step 2:** Full suites + coverage: okf-server jest --coverage ≥ baseline on all four metrics; ragas pytest; frontend full jest (only the known #2259 eventBusAlias flake may fail).
- [ ] **Step 3:** Local build integration deploy (main + the feature branch; marker gates: template route present, class columns in the sidecar, the panel controls in dist) + healthy.
- [ ] **Step 4:** Smoke harness: extend with template-download + suites export→import→run round-trip against the local build; run it; fix until green.
- [ ] **Step 5: Commit** — `chore(changelog): the suite xlsx wave` + the smoke spec.

### Task 8: the review loop (workflow-mandated)

- [ ] `/security-review` on the full diff (baseline was taken BEFORE Task 1; the findings reconciliation goes FIXED / FALSE-POSITIVE (justified) / RISK-ACCEPTED (David only)).
- [ ] `/code-review` (high) → fix Important findings, repeat until clean.
- [ ] `/simplify` → apply cleanups.
- [ ] superpowers:verification-before-completion → every claim re-proven (suites, coverage, smoke).
- [ ] MR to main (squash-ready, rebase on current main, Closes the work item), deploy to the local build BEFORE merge readiness, advise David.
